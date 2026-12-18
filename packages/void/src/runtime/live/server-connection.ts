import { eventStream } from '../sse/index.ts';
import type { SseStream } from '../sse/index.ts';
import type {
  LiveControlErrorCode,
  LiveControlOperationResult,
  LiveControlResponse,
  LiveLimits,
  LiveReadyEvent,
} from './index.ts';
import { internalUrl, topicDigest } from './names.ts';
import {
  callerStub,
  encodedLiveEventSize,
  liveEvent,
  payloadTooLargeResponse,
  topicStub,
} from './server-protocol.ts';
import type {
  AppConnectionSlot,
  AppConnectionSlotRequest,
  AppSlotRelease,
  AppSlotRequest,
  ConnectRequest,
  ControlRequest,
  DeliveryRequest,
  DeliveryResponse,
  LiveAppCallTerms,
  LiveDurableObjectEnv,
  MissedNotice,
  RegisterRequest,
  RegisterResponse,
  RevokedNotice,
  StaleCheckRequest,
  StaleCheckResponse,
  SubscriberRow,
} from './server-protocol.ts';

type ActiveSubscription = {
  id: string;
  topic: string;
  topicKey: string;
  /** The topic part holding this subscription's row. */
  part: number;
  generation: number;
  revision: number;
  active: boolean;
};

type ActiveConnection = {
  stream: SseStream;
  abort: AbortController;
  owner: string | null;
  /** Set when the connection is a call from another app. */
  appCall: LiveAppCallTerms | undefined;
  generation: number;
  subscriptions: Map<string, ActiveSubscription>;
  writeChain: Promise<void>;
  queued: number;
  /**
   * The last subscription revision this connection issued. It never restarts, so a topic row
   * left by an earlier subscription with the same id can't match a newer one.
   */
  revision: number;
  /**
   * Subscribe revisions whose topic registration hasn't answered yet, their subscription id, and
   * whether a revoke reached them meanwhile. The topic may already deliver to them, so they aren't
   * stale, and their id holds a slot under the connection's subscription limit.
   */
  registering: Map<number, { id: string; revoked: boolean }>;
  limits: LiveLimits;
};

const GENERATION_KEY = 'connection:generation';

/**
 * One browser connection: its event stream, its subscriptions, and the control requests that
 * change them. Topics deliver to it and ask it which of their rows are stale.
 */
export class LiveConnection {
  private connection: ActiveConnection | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: LiveDurableObjectEnv,
  ) {}

  async connect(message: ConnectRequest): Promise<Response> {
    const previous = this.connection;
    if (previous) {
      const active = [...previous.subscriptions.values()].filter((sub) => sub.active);
      for (const subscription of previous.subscriptions.values()) {
        subscription.active = false;
      }
      previous.abort.abort();
      await this.unregisterTopics(message.streamId, message.connectionId, active, previous.appCall);
    }

    const generation = ((await this.state.storage.get<number>(GENERATION_KEY)) ?? 0) + 1;
    await this.state.storage.put(GENERATION_KEY, generation);
    const slot: AppConnectionSlot = {
      streamId: message.streamId,
      connectionId: message.connectionId,
      generation,
    };
    if (message.appCall) {
      const refusal = await this.takeConnectionSlot(message.appCall, slot);
      if (refusal) {
        return refusal;
      }
    }
    const abort = new AbortController();

    return eventStream(
      async (stream) => {
        const subscriptions =
          previous?.owner === message.owner
            ? previous.subscriptions
            : new Map<string, ActiveSubscription>();
        for (const subscription of subscriptions.values()) {
          subscription.active = false;
        }
        this.connection = {
          stream,
          abort,
          owner: message.owner,
          appCall: message.appCall,
          generation,
          subscriptions,
          writeChain: Promise.resolve(),
          queued: 0,
          revision: 0,
          registering: new Map(),
          limits: message.limits,
        };
        // Another app's connection ends on time, so its reconnect is checked against `callers`
        // and `allowApps` again. A clean end lets the caller resume without an error.
        const lifetime = message.appCall
          ? setTimeout(() => void stream.close(), message.appCall.lifetimeMs)
          : undefined;
        try {
          await stream.comment('connected');
          // Clients size their control requests by this.
          await stream.send({
            event: 'ready',
            data: {
              maxOperationsPerControlRequest: message.limits.maxOperationsPerControlRequest,
              generation,
            } satisfies LiveReadyEvent,
          });
          await stream.closed;
        } finally {
          clearTimeout(lifetime);
          const active = [...subscriptions.values()].filter(
            (sub) => sub.active && sub.generation === generation,
          );
          for (const sub of active) {
            sub.active = false;
          }
          if (this.connection?.generation === generation) {
            this.connection = null;
          }
          await Promise.all([
            this.unregisterTopics(message.streamId, message.connectionId, active, message.appCall),
            message.appCall && this.releaseConnectionSlot(message.appCall, slot),
          ]);
        }
      },
      { signal: abort.signal, keepAlive: { intervalMs: 15_000, comment: 'keep-alive' } },
    );
  }

  async control(message: ControlRequest): Promise<Response> {
    const connection = this.connection;
    if (!connection) {
      return controlBatchError('CONNECTION_NOT_FOUND', 'live: connection is not open.', 404);
    }
    if (connection.owner !== message.owner) {
      return controlBatchError('OWNER_MISMATCH', 'live: connection owner mismatch.', 403);
    }
    // A request can reach this object after the stream it was sent for closed, or still be running
    // when the stream reconnects. The new stream shares the subscriptions map, so a request for an
    // older stream must not change it: the client already sends its operations again.
    const open = () => this.connection === connection && !connection.abort.signal.aborted;
    if (message.generation !== undefined && message.generation !== connection.generation) {
      return streamClosedError();
    }

    const results: Array<LiveControlOperationResult> = [];
    for (const operation of message.operations) {
      if (operation.kind === 'unsubscribe') {
        const existing = connection.subscriptions.get(operation.id);
        if (existing) {
          existing.active = false;
          await this.unregisterTopics(
            message.streamId,
            message.connectionId,
            [existing],
            connection.appCall,
          );
          if (!open()) {
            return streamClosedError();
          }
          connection.subscriptions.delete(operation.id);
        }
        results.push({ ok: true, kind: 'unsubscribe', id: operation.id });
        continue;
      }

      const topicKey = await topicDigest(message.streamId, operation.topic);
      if (!open()) {
        return streamClosedError();
      }
      // Check the limit and reserve the slot below with no await between them, so a control
      // request running alongside this one can't take the same slot.
      const slots = subscriptionSlots(connection);
      if (!slots.has(operation.id) && slots.size >= message.limits.maxSubscriptionsPerConnection) {
        results.push({
          ok: false,
          kind: 'subscribe',
          id: operation.id,
          error: { code: 'SUBSCRIPTION_LIMIT', message: 'live: subscription limit reached.' },
        });
        continue;
      }

      const existing = connection.subscriptions.get(operation.id);
      const revision = ++connection.revision;
      const row: SubscriberRow = {
        streamId: message.streamId,
        topic: operation.topic,
        topicKey,
        connectionId: message.connectionId,
        subscriptionId: operation.id,
        generation: connection.generation,
        revision,
        lastSeenAt: Date.now(),
        owner: connection.owner,
      };
      const registration = { id: operation.id, revoked: false };
      // The topic may deliver to the row or revoke it as soon as it's stored, so it counts as
      // live until the subscription below is active.
      connection.registering.set(revision, registration);
      try {
        if (connection.appCall) {
          const refusal = await this.takeAppSlot(connection.appCall, row);
          if (!open()) {
            return streamClosedError();
          }
          if (refusal) {
            results.push({ ok: false, kind: 'subscribe', id: operation.id, error: refusal });
            continue;
          }
        }
        const response = await topicStub(this.env, message.streamId, topicKey).fetch(
          internalUrl('/register'),
          {
            method: 'POST',
            body: JSON.stringify({
              ...row,
              limits: message.limits,
              authorizedAt: message.authorizedAt,
              resume: operation.resume,
              ...(existing?.topicKey === topicKey && { replacingPart: existing.part }),
              ...(message.relays?.[operation.topic] && { relay: message.relays[operation.topic] }),
            } satisfies RegisterRequest),
          },
        );
        const registered = response.ok ? await response.json<RegisterResponse>() : undefined;
        if (!open()) {
          return streamClosedError();
        }
        if (!registration.revoked && !registered) {
          await this.releaseAppSlots(message.streamId, message.connectionId, connection.appCall, [
            row,
          ]);
          results.push({
            ok: false,
            kind: 'subscribe',
            id: operation.id,
            error:
              response.status === 409
                ? { code: 'TOPIC_FULL', message: 'live: topic subscription limit reached.' }
                : response.status === 403
                  ? revokedError()
                  : { code: 'INTERNAL_ERROR', message: await response.text() },
          });
          continue;
        }
        if (existing && !registration.revoked) {
          existing.active = false;
          await this.unregisterTopics(
            message.streamId,
            message.connectionId,
            [existing],
            connection.appCall,
          );
          if (!open()) {
            return streamClosedError();
          }
        }
        // A revoke that reached the row while it was placed, or while the old one was removed, wins.
        if (registration.revoked || !registered) {
          if (existing && !existing.active) {
            connection.subscriptions.delete(operation.id);
          }
          await this.releaseAppSlots(message.streamId, message.connectionId, connection.appCall, [
            row,
          ]);
          results.push({ ok: false, kind: 'subscribe', id: operation.id, error: revokedError() });
          continue;
        }
        connection.subscriptions.set(operation.id, {
          id: operation.id,
          topic: operation.topic,
          topicKey,
          part: registered.part,
          generation: connection.generation,
          revision,
          active: true,
        });
        results.push({
          ok: true,
          kind: 'subscribe',
          id: operation.id,
          topic: operation.topic,
          ...(registered.cursor !== undefined && { cursor: registered.cursor }),
          ...(registered.missed !== undefined && { missed: registered.missed }),
        });
      } finally {
        connection.registering.delete(revision);
      }
    }

    return Response.json({
      accepted: true,
      connectionId: message.connectionId,
      results,
    } satisfies LiveControlResponse);
  }

  deliver(message: DeliveryRequest): Response {
    const connection = this.connection;
    if (!connection) {
      return new Response('connection missing', { status: 410 });
    }

    let delivered = 0;
    const stale: Array<number> = [];
    for (const [index, row] of message.subscriptions.entries()) {
      if (isStaleSubscriber(row, connection)) {
        stale.push(index);
        continue;
      }
      if (connection.queued >= connection.limits.maxQueuedEventsPerConnection) {
        connection.abort.abort();
        if (this.connection === connection) {
          this.connection = null;
        }
        return new Response('connection queue full', { status: 410 });
      }
      const event = liveEvent(row.subscriptionId, message);
      if (encodedLiveEventSize(event) > connection.limits.maxEncodedEventSize) {
        return payloadTooLargeResponse(connection.limits.maxEncodedEventSize);
      }
      this.write(connection, 'message', event);
      delivered++;
    }
    return Response.json({ delivered, stale } satisfies DeliveryResponse);
  }

  /** A topic removed these subscriptions with `live.revoke()`. Tell the client and forget them. */
  revoked(message: RevokedNotice): Response {
    const connection = this.connection;
    if (!connection) {
      return new Response('connection missing', { status: 410 });
    }
    for (const row of message.subscriptions) {
      const registration =
        row.generation === connection.generation
          ? connection.registering.get(row.revision)
          : undefined;
      if (registration) {
        // Its subscribe answers REVOKED instead of a revoked event.
        registration.revoked = true;
        continue;
      }
      if (isStaleSubscriber(row, connection)) {
        continue;
      }
      const subscription = connection.subscriptions.get(row.subscriptionId);
      if (subscription) {
        subscription.active = false;
        connection.subscriptions.delete(row.subscriptionId);
      }
      this.write(connection, 'revoked', {
        subscriptionId: row.subscriptionId,
        topic: row.topic,
        code: 'REVOKED' satisfies LiveControlErrorCode,
      });
    }
    return Response.json({ ok: true });
  }

  /** A relayed topic can't tell what these subscriptions missed. Tell their clients. */
  missed(message: MissedNotice): Response {
    const connection = this.connection;
    if (!connection) {
      return new Response('connection missing', { status: 410 });
    }
    for (const row of message.subscriptions) {
      if (!isStaleSubscriber(row, connection)) {
        this.write(connection, 'missed', { subscriptionId: row.subscriptionId, topic: row.topic });
      }
    }
    return Response.json({ ok: true });
  }

  private write(connection: ActiveConnection, event: string, data: unknown): void {
    connection.queued++;
    connection.writeChain = connection.writeChain
      .catch(() => {})
      .then(() => connection.stream.send({ event, data }))
      .catch(() => {
        if (this.connection === connection) {
          this.connection = null;
        }
        connection.abort.abort();
      })
      .finally(() => {
        connection.queued--;
      });
  }

  check(message: StaleCheckRequest): Response {
    const connection = this.connection;
    if (!connection) {
      return new Response('connection missing', { status: 410 });
    }

    const stale: Array<number> = [];
    for (const [index, row] of message.subscriptions.entries()) {
      if (isStaleSubscriber(row, connection)) {
        stale.push(index);
      }
    }
    return Response.json({ stale } satisfies StaleCheckResponse);
  }

  /**
   * Remove the topic rows of subscriptions that are already inactive. This is cleanup only:
   * a row a topic keeps is stale, so its next publish or prune drops it instead of
   * delivering. One topic failing must not stop the others, or the caller.
   */
  private async unregisterTopics(
    streamId: string,
    connectionId: string,
    subscriptions: Array<ActiveSubscription>,
    appCall: LiveAppCallTerms | undefined,
  ): Promise<void> {
    await Promise.allSettled([
      this.releaseAppSlots(
        streamId,
        connectionId,
        appCall,
        subscriptions.map((subscription) => ({ ...subscription, subscriptionId: subscription.id })),
      ),
      ...subscriptions.map((subscription) =>
        topicStub(this.env, streamId, subscription.topicKey, subscription.part).fetch(
          internalUrl('/unregister'),
          {
            method: 'POST',
            body: JSON.stringify({
              streamId,
              topic: subscription.topic,
              topicKey: subscription.topicKey,
              connectionId,
              subscriptionId: subscription.id,
              revision: subscription.revision,
              generation: subscription.generation,
            }),
          },
        ),
      ),
    ]);
  }

  /** Takes a slot under the calling app's connection limit, or returns the refusal to answer. */
  private async takeConnectionSlot(
    appCall: LiveAppCallTerms,
    slot: AppConnectionSlot,
  ): Promise<Response | null> {
    const response = await callerStub(this.env, slot.streamId, appCall.caller).fetch(
      internalUrl('/app-connection'),
      {
        method: 'POST',
        body: JSON.stringify({
          slot,
          caller: appCall.caller,
          maxConnections: appCall.maxConnections,
        } satisfies AppConnectionSlotRequest),
      },
    );
    if (response.ok) {
      await response.body?.cancel();
      return null;
    }
    if (response.status === 409) {
      const { message } = await response.json<{ message: string }>();
      return controlBatchError('SUBSCRIPTION_LIMIT', message, 409);
    }
    return controlBatchError('INTERNAL_ERROR', await response.text(), 500);
  }

  /** Gives back the connection's slot. A slot that stays is found stale at the limit. */
  private async releaseConnectionSlot(
    appCall: LiveAppCallTerms,
    slot: AppConnectionSlot,
  ): Promise<void> {
    await callerStub(this.env, slot.streamId, appCall.caller)
      .fetch(internalUrl('/app-connection-release'), {
        method: 'POST',
        body: JSON.stringify(slot satisfies AppConnectionSlot),
      })
      .then((response) => response.body?.cancel())
      .catch(() => {});
  }

  /** Takes a slot under the calling app's limit for `row`, or returns why there is none. */
  private async takeAppSlot(
    appCall: LiveAppCallTerms,
    row: SubscriberRow,
  ): Promise<{ code: LiveControlErrorCode; message: string } | null> {
    const response = await callerStub(this.env, row.streamId, appCall.caller).fetch(
      internalUrl('/app-slot'),
      {
        method: 'POST',
        body: JSON.stringify({
          row,
          caller: appCall.caller,
          maxSubscriptions: appCall.maxSubscriptions,
        } satisfies AppSlotRequest),
      },
    );
    if (response.ok) {
      await response.body?.cancel();
      return null;
    }
    if (response.status === 409) {
      const { message } = await response.json<{ message: string }>();
      return { code: 'SUBSCRIPTION_LIMIT', message };
    }
    return { code: 'INTERNAL_ERROR', message: await response.text() };
  }

  /** Gives back the calling app's slots. Like unregistering, this is cleanup only. */
  private async releaseAppSlots(
    streamId: string,
    connectionId: string,
    appCall: LiveAppCallTerms | undefined,
    subscriptions: AppSlotRelease['subscriptions'],
  ): Promise<void> {
    if (!appCall || subscriptions.length === 0) {
      return;
    }
    await callerStub(this.env, streamId, appCall.caller)
      .fetch(internalUrl('/app-slot-release'), {
        method: 'POST',
        body: JSON.stringify({
          streamId,
          connectionId,
          subscriptions: subscriptions.map(({ subscriptionId, generation, revision }) => ({
            subscriptionId,
            generation,
            revision,
          })),
        } satisfies AppSlotRelease),
      })
      .then((response) => response.body?.cancel())
      .catch(() => {});
  }
}

function revokedError() {
  return {
    code: 'REVOKED',
    message: 'live: access to this topic was revoked.',
  } satisfies { code: LiveControlErrorCode; message: string };
}

function streamClosedError(): Response {
  return controlBatchError(
    'CONNECTION_CLOSED',
    'live: the stream this request was sent for has closed.',
    409,
  );
}

function controlBatchError(code: LiveControlErrorCode, message: string, status: number): Response {
  return Response.json({ accepted: false, error: { code, message } }, { status });
}

/**
 * The subscription ids that count against the connection's limit: active ones, and ones whose
 * subscribe is still registering. An inactive entry, such as one carried over from the previous
 * stream, holds no slot until it subscribes again.
 */
function subscriptionSlots(connection: ActiveConnection): Set<string> {
  const slots = new Set<string>();
  for (const subscription of connection.subscriptions.values()) {
    if (subscription.active) {
      slots.add(subscription.id);
    }
  }
  for (const registration of connection.registering.values()) {
    slots.add(registration.id);
  }
  return slots;
}

function isStaleSubscriber(row: SubscriberRow, connection: ActiveConnection): boolean {
  if (row.generation !== connection.generation) {
    return true;
  }
  if (connection.registering.has(row.revision)) {
    return false;
  }
  const subscription = connection.subscriptions.get(row.subscriptionId);
  return !subscription || !subscription.active || subscription.revision !== row.revision;
}
