import { eventStream } from '../sse/index.ts';
import type { SseStream } from '../sse/index.ts';
import { __getLiveBindingName } from './index.ts';
import type {
  LiveClientEvent,
  LiveControlErrorCode,
  LiveControlOperation,
  LiveControlOperationResult,
  LiveControlResponse,
  LiveLimits,
} from './index.ts';
import {
  LIVE_TOPIC_MAX_PARTS,
  LIVE_TOPIC_PART_SIZE,
  connectionInstanceName,
  internalUrl,
  topicDigest,
  topicInstanceName,
} from './names.ts';

type LiveDurableObjectEnv = Record<string, unknown>;

type ConnectRequest = {
  streamId: string;
  connectionId: string;
  owner: string | null;
  limits: LiveLimits;
};

type ControlRequest = ConnectRequest & {
  operations: Array<LiveControlOperation>;
  /** When the Worker started checking these operations, before any onSubscribe. */
  authorizedAt?: number;
};

type PublishRequest = {
  streamId: string;
  topic: string;
  topicKey: string;
  data: unknown;
  type?: string;
  eventId?: string;
  limits: LiveLimits;
  /** Set by the root when it forwards the event to one of its parts. */
  part?: number;
  cursor?: string;
};

type DeliveryRequest = {
  streamId: string;
  topic: string;
  data: unknown;
  type?: string;
  eventId?: string;
  cursor?: string;
  subscriptions: Array<SubscriberRow>;
};

type DeliveryResponse = {
  delivered: number;
  stale: Array<number>;
};

type StaleCheckRequest = {
  subscriptions: Array<SubscriberRow>;
};

type StaleCheckResponse = {
  stale: Array<number>;
};

type SubscriberRow = {
  streamId: string;
  topic: string;
  topicKey: string;
  connectionId: string;
  subscriptionId: string;
  generation: number;
  revision: number;
  lastSeenAt: number;
  /** The connection's owner, so a revoke can find its rows. Missing on rows from before revoke. */
  owner?: string | null;
};

type RegisterRequest = SubscriberRow & {
  limits: LiveLimits;
  authorizedAt?: number;
  resume?: string;
  /** Set by the root when it forwards the subscription to one of its parts. */
  part?: number;
  /**
   * The part holding the row this subscribe replaces on the same topic. That part takes the
   * replacement first: it frees the old row's place, so it never needs another.
   */
  replacingPart?: number;
};

type RegisterResponse = {
  ok: true;
  part: number;
  count: number;
  cursor?: string;
  missed?: boolean;
};

type RevokeRequest = {
  streamId: string;
  topicKey: string;
  owner: string;
  revokedAt: number;
  part?: number;
};

type PartPublishResponse = {
  ok: true;
  count: number;
};

/** What the root knows about one of its parts. Only in memory: a restarted root asks again. */
type PartState = {
  /** The part refused a subscription, or reported it holds its capacity. */
  full: boolean;
  /** The part reported no subscribers, and the root has sent it none since it asked. */
  empty: boolean;
  /** Subscriptions forwarded to the part and not answered yet. */
  inflight: number;
  /** When the part last accepted a subscription, as a root tick. */
  lastAdded: number;
};

type PartRoomNotice = { part: number };

/** A topic part's place in its topic, and whether it last refused or filled up. */
type PartSlot = {
  streamId: string;
  topicKey: string;
  part: number;
  capacity: number;
  full: boolean;
};

/** A topic removed these subscriptions with `live.revoke()`. */
type RevokedNotice = { subscriptions: Array<SubscriberRow> };

type TopicParts = {
  /**
   * Parts in the directory, the root included. Parts never move subscribers, so this only grows
   * or drops empty parts at the end.
   */
  count: number;
  /**
   * The longest JSON-encoded subscription id the root has sent to a part, in bytes. The root
   * checks an event's size against it so a part never refuses an event others received.
   */
  idBytes: number;
};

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
   * Subscribe revisions whose topic registration hasn't answered yet, and whether a revoke reached
   * them meanwhile. The topic may already deliver to them, so they aren't stale.
   */
  registering: Map<number, { revoked: boolean }>;
  limits: LiveLimits;
};

export type LiveDurableObjectInstance = {
  fetch(request: Request): Promise<Response>;
  alarm?(): Promise<void>;
};

export type LiveDurableObjectClass = {
  new (state: DurableObjectState, env: LiveDurableObjectEnv): LiveDurableObjectInstance;
};

const GENERATION_KEY = 'connection:generation';
const REVOKE_PREFIX = 'revoke:';
const TOPIC_PRUNE_ALARM_DELAY_MS = 60_000;
const RECLAIM_INTERVAL_MS = 60_000;
const PART_SLOT_KEY = 'partslot';
/** How long a topic refuses subscriptions an owner had authorized before it was revoked. */
const REVOKE_MEMORY_MS = 5 * 60_000;
const LIVE_FANOUT_CONCURRENCY = 6;
const textEncoder = new TextEncoder();

export function createLiveDurableObject(): LiveDurableObjectClass {
  class VoidLiveStreamDurableObject implements LiveDurableObjectInstance {
    private connection: ActiveConnection | null = null;
    private publishChain: Promise<void> = Promise.resolve();
    /** The root's position: a random epoch per instance and a sequence bumped on each publish. */
    private readonly cursor = { epoch: crypto.randomUUID().slice(0, 8), seq: 0 };
    /** The last event a part delivered, so a late request can't deliver out of order. */
    private lastDelivered: { epoch: string; seq: number } | null = null;
    private parts: TopicParts | null = null;
    private readonly partStates = new Map<number, PartState>();
    private revokes: Map<string, number> | null = null;
    private tick = 0;
    /** When the root last looked for stale rows while placing a subscriber. */
    private lastReclaimAt = 0;
    /**
     * In a part: where it sits and whether it last refused or filled up. `null` once storage says
     * this object isn't a part, `undefined` before it has looked.
     */
    private partSlot: PartSlot | null | undefined;

    constructor(
      public readonly state: DurableObjectState,
      public readonly env: LiveDurableObjectEnv,
    ) {}

    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      if (pathname === '/connect') {
        return this.connect(await request.json<ConnectRequest>());
      }
      if (pathname === '/control') {
        return this.control(await request.json<ControlRequest>());
      }
      if (pathname === '/deliver') {
        return this.deliver(await request.json<DeliveryRequest>());
      }
      if (pathname === '/check') {
        return this.check(await request.json<StaleCheckRequest>());
      }
      if (pathname === '/revoked') {
        return this.revoked(await request.json<RevokedNotice>());
      }
      if (pathname === '/part-room') {
        const { part } = await request.json<PartRoomNotice>();
        this.partState(part).full = false;
        return Response.json({ ok: true });
      }
      if (pathname === '/register') {
        return this.register(await request.json<RegisterRequest>());
      }
      if (pathname === '/unregister') {
        return this.unregister(await request.json<Partial<SubscriberRow>>());
      }
      if (pathname === '/publish') {
        return this.enqueue(async () => this.publish(await request.json<PublishRequest>()));
      }
      if (pathname === '/revoke') {
        return this.enqueue(async () => this.revoke(await request.json<RevokeRequest>()));
      }
      return new Response('Not Found', { status: 404 });
    }

    async alarm(): Promise<void> {
      await this.pruneAllSubscribers();
    }

    /** Publishes and revokes for a topic run one at a time, in arrival order. */
    private enqueue(task: () => Promise<Response>): Promise<Response> {
      const run = this.publishChain.catch(() => {}).then(task);
      this.publishChain = run.then(
        () => {},
        () => {},
      );
      return run;
    }

    private async connect(message: ConnectRequest): Promise<Response> {
      const previous = this.connection;
      if (previous) {
        const active = [...previous.subscriptions.values()].filter((sub) => sub.active);
        for (const subscription of previous.subscriptions.values()) {
          subscription.active = false;
        }
        previous.abort.abort();
        await this.unregisterTopics(message.streamId, message.connectionId, active);
      }

      const generation = ((await this.state.storage.get<number>(GENERATION_KEY)) ?? 0) + 1;
      await this.state.storage.put(GENERATION_KEY, generation);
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
            generation,
            subscriptions,
            writeChain: Promise.resolve(),
            queued: 0,
            revision: 0,
            registering: new Map(),
            limits: message.limits,
          };
          try {
            await stream.comment('connected');
            await stream.closed;
          } finally {
            const active = [...subscriptions.values()].filter(
              (sub) => sub.active && sub.generation === generation,
            );
            for (const sub of active) {
              sub.active = false;
            }
            if (this.connection?.generation === generation) {
              this.connection = null;
            }
            await this.unregisterTopics(message.streamId, message.connectionId, active);
          }
        },
        { signal: abort.signal, keepAlive: { intervalMs: 15_000, comment: 'keep-alive' } },
      );
    }

    private async control(message: ControlRequest): Promise<Response> {
      const connection = this.connection;
      if (!connection) {
        return controlBatchError('CONNECTION_NOT_FOUND', 'live: connection is not open.', 404);
      }
      if (connection.owner !== message.owner) {
        return controlBatchError('OWNER_MISMATCH', 'live: connection owner mismatch.', 403);
      }

      const results: Array<LiveControlOperationResult> = [];
      for (const operation of message.operations) {
        if (operation.kind === 'unsubscribe') {
          const existing = connection.subscriptions.get(operation.id);
          if (existing) {
            existing.active = false;
            await this.unregisterTopics(message.streamId, message.connectionId, [existing]);
            connection.subscriptions.delete(operation.id);
          }
          results.push({ ok: true, kind: 'unsubscribe', id: operation.id });
          continue;
        }

        if (
          !connection.subscriptions.has(operation.id) &&
          activeSubscriptionCount(connection) >= message.limits.maxSubscriptionsPerConnection
        ) {
          results.push({
            ok: false,
            kind: 'subscribe',
            id: operation.id,
            error: { code: 'SUBSCRIPTION_LIMIT', message: 'live: subscription limit reached.' },
          });
          continue;
        }

        const topicKey = await topicDigest(message.streamId, operation.topic);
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
        const registration = { revoked: false };
        // The topic may deliver to the row or revoke it as soon as it's stored, so it counts as
        // live until the subscription below is active.
        connection.registering.set(revision, registration);
        try {
          const response = await this.topicStub(message.streamId, topicKey).fetch(
            internalUrl('/register'),
            {
              method: 'POST',
              body: JSON.stringify({
                ...row,
                limits: message.limits,
                authorizedAt: message.authorizedAt,
                resume: operation.resume,
                ...(existing?.topicKey === topicKey && { replacingPart: existing.part }),
              } satisfies RegisterRequest),
            },
          );
          if (!response.ok && !registration.revoked) {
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
          const registered = registration.revoked ? null : await response.json<RegisterResponse>();
          if (existing && registered) {
            existing.active = false;
            await this.unregisterTopics(message.streamId, message.connectionId, [existing]);
          }
          if (!registered || registration.revoked) {
            if (existing && registered) {
              // The old subscription was unregistered above, so it's gone too.
              connection.subscriptions.delete(operation.id);
            }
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

    private deliver(message: DeliveryRequest): Response {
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
    private revoked(message: RevokedNotice): Response {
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

    private check(message: StaleCheckRequest): Response {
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
     * The root keeps the first subscriptions itself (part 0, the only part a small topic has) and
     * places the rest in the lowest part with room, opening a new part when every part is full.
     * Each part's own count decides. The root remembers which parts were full, and a part tells it
     * when it has room again, so a refusal asks no part twice. Looking for stale rows costs a
     * request per connection, so only the root does it while placing, at most once a minute;
     * parts lose stale rows when a publish or their prune alarm finds them.
     */
    private async register(request: RegisterRequest): Promise<Response> {
      const max = request.limits.maxSubscriptionsPerTopic;
      if (request.part !== undefined) {
        const capacity = partCapacity(max, request.part);
        const result = await this.registerLocal(request, capacity, false);
        await this.savePartSlot({
          streamId: request.streamId,
          topicKey: request.topicKey,
          part: request.part,
          capacity,
          full: result === 'full' || (typeof result === 'number' && result >= capacity),
        });
        return typeof result === 'number'
          ? Response.json({
              ok: true,
              part: request.part,
              count: result,
            } satisfies RegisterResponse)
          : registerRefusal(result);
      }

      // The cursor is read once the row is in place, so an event published before then counts as
      // missed rather than being lost silently.
      const accepted = (part: number, count: number): Response => {
        const cursor = this.currentCursor();
        return Response.json({
          ok: true,
          part,
          count,
          cursor,
          ...(request.resume !== undefined && { missed: request.resume !== cursor }),
        } satisfies RegisterResponse);
      };

      const parts = await this.loadParts(request.streamId, request.topicKey);
      const partLimit = Math.min(LIVE_TOPIC_MAX_PARTS, Math.ceil(max / LIVE_TOPIC_PART_SIZE));
      const tryPart = async (part: number): Promise<Response | null> => {
        // A revoke that finished while this request waited must still hold.
        if (await this.isRevoked(request)) {
          return registerRefusal('revoked');
        }
        const response = await this.forwardRegister(request, part);
        if (response.status === 409) {
          return null;
        }
        if (!response.ok) {
          return response;
        }
        const registered = await response.json<RegisterResponse>();
        // A part this fills is skipped by the next subscriber without asking.
        this.partState(part).full = registered.count >= partCapacity(max, part);
        return accepted(part, registered.count);
      };
      const { replacingPart } = request;
      if (replacingPart !== undefined && replacingPart > 0 && replacingPart < parts.count) {
        // Even a full part has room for a replacement of a row it holds.
        const response = await tryPart(replacingPart);
        if (response) {
          return response;
        }
      }
      let result = await this.registerLocal(request, partCapacity(max, 0), false);
      if (typeof result === 'number') {
        return accepted(0, result);
      }
      if (result === 'revoked') {
        return registerRefusal(result);
      }

      for (let part = 1; part < Math.min(parts.count, partLimit); part++) {
        if (!this.partState(part).full) {
          const response = await tryPart(part);
          if (response) {
            return response;
          }
        }
      }
      if (parts.count < partLimit) {
        const part = parts.count++;
        await this.state.storage.put(partsKey(request.streamId, request.topicKey), parts.count);
        const response = await tryPart(part);
        if (response) {
          return response;
        }
      }
      if (Date.now() - this.lastReclaimAt >= RECLAIM_INTERVAL_MS) {
        this.lastReclaimAt = Date.now();
        result = await this.registerLocal(request, partCapacity(max, 0), true);
        if (typeof result === 'number') {
          return accepted(0, result);
        }
      }
      return registerRefusal(result);
    }

    /** Reads the part slot once per instance, remembering a root or small topic has none. */
    private async loadPartSlot(): Promise<PartSlot | null> {
      if (this.partSlot === undefined) {
        this.partSlot = (await this.state.storage.get<PartSlot>(PART_SLOT_KEY)) ?? null;
      }
      return this.partSlot;
    }

    /** Stored, so a part that restarts still tells the root when it has room again. */
    private async savePartSlot(slot: PartSlot): Promise<void> {
      const previous = await this.loadPartSlot();
      this.partSlot = slot;
      if (previous?.full !== slot.full || previous.capacity !== slot.capacity) {
        await this.state.storage.put(PART_SLOT_KEY, slot);
      }
    }

    /** Called after this part removes rows. Tells the root once when a full part has room again. */
    private async notePartRoom(): Promise<void> {
      const slot = await this.loadPartSlot();
      if (!slot?.full) {
        return;
      }
      const rows = await this.state.storage.list({
        prefix: subscriberPrefix(slot.streamId, slot.topicKey),
      });
      if (rows.size >= slot.capacity) {
        return;
      }
      await this.savePartSlot({ ...slot, full: false });
      await this.topicStub(slot.streamId, slot.topicKey)
        .fetch(internalUrl('/part-room'), {
          method: 'POST',
          body: JSON.stringify({ part: slot.part } satisfies PartRoomNotice),
        })
        .catch(() => {});
    }

    private async forwardRegister(request: RegisterRequest, part: number): Promise<Response> {
      const parts = await this.loadParts(request.streamId, request.topicKey);
      const idBytes = encodedIdBytes(request.subscriptionId);
      if (idBytes > parts.idBytes) {
        parts.idBytes = idBytes;
        await this.state.storage.put(partIdBytesKey(request.streamId, request.topicKey), idBytes);
      }
      const state = this.partState(part);
      state.inflight++;
      state.empty = false;
      try {
        const { resume: _resume, ...forwarded } = request;
        const response = await this.topicStub(request.streamId, request.topicKey, part).fetch(
          internalUrl('/register'),
          { method: 'POST', body: JSON.stringify({ ...forwarded, part }) },
        );
        if (response.ok) {
          state.lastAdded = ++this.tick;
        }
        state.full = response.status === 409;
        return response;
      } finally {
        state.inflight--;
      }
    }

    /**
     * Stores the row unless this object already holds `capacity` live rows, looking for stale rows
     * to make room when `reclaim` is set. Returns the new count.
     */
    private async registerLocal(
      row: RegisterRequest,
      capacity: number,
      reclaim: boolean,
    ): Promise<number | 'full' | 'revoked'> {
      const prefix = subscriberPrefix(row.streamId, row.topicKey);
      const current = await this.state.storage.list<SubscriberRow>({ prefix });
      const deletedKeys = new Set<string>();
      for (const [key, value] of current) {
        if (value.connectionId === row.connectionId && value.generation < row.generation) {
          deletedKeys.add(key);
          continue;
        }
        if (
          value.connectionId === row.connectionId &&
          value.subscriptionId === row.subscriptionId
        ) {
          deletedKeys.add(key);
        }
      }

      let activeRows = [...current].filter(([key]) => !deletedKeys.has(key));
      if (reclaim && capacity > 0 && activeRows.length >= capacity) {
        for (const key of await this.findStaleSubscriberKeys(activeRows, row.limits)) {
          deletedKeys.add(key);
        }
        activeRows = activeRows.filter(([key]) => !deletedKeys.has(key));
      }

      if (deletedKeys.size > 0) {
        await this.state.storage.delete([...deletedKeys]);
      }
      if (activeRows.length >= capacity) {
        return 'full';
      }
      // Checked after every await above: a revoke that finished meanwhile must still hold.
      if (await this.isRevoked(row)) {
        return 'revoked';
      }
      await this.state.storage.put(subscriberKey(row), storedRow(row));
      await this.schedulePruneAlarm();
      return activeRows.length + 1;
    }

    private async unregister(row: Partial<SubscriberRow>): Promise<Response> {
      if (!row.streamId || !row.topicKey) {
        return Response.json({ ok: true });
      }
      const key =
        row.connectionId &&
        row.subscriptionId &&
        row.generation !== null &&
        row.generation !== undefined &&
        row.revision !== null &&
        row.revision !== undefined
          ? subscriberKey(row as SubscriberRow)
          : undefined;
      if (key) {
        await this.state.storage.delete(key);
        await this.notePartRoom();
      }
      return Response.json({ ok: true });
    }

    /**
     * The root numbers the event, delivers it to its own subscribers and forwards it to every part
     * at once. It answers after all of them, so the next publish can't overtake this one.
     */
    private async publish(message: PublishRequest): Promise<Response> {
      if (message.part !== undefined) {
        return this.publishPart(message);
      }
      const parts = await this.loadParts(message.streamId, message.topicKey);
      // Every subscriber gets the event or none does: check it against the longest subscription id
      // in the topic before delivering anywhere.
      const rows = await this.state.storage.list<SubscriberRow>({
        prefix: subscriberPrefix(message.streamId, message.topicKey),
      });
      let idBytes = parts.count > 1 ? parts.idBytes : 0;
      for (const row of rows.values()) {
        idBytes = Math.max(idBytes, encodedIdBytes(row.subscriptionId));
      }
      const max = message.limits.maxEncodedEventSize;
      const next = `${this.cursor.epoch}:${this.cursor.seq + 1}`;
      if (encodedLiveEventSize(liveEvent('', { ...message, cursor: next })) + idBytes > max) {
        return payloadTooLargeResponse(max);
      }
      const event = { ...message, cursor: this.nextCursor() };
      const targets: Array<number> = [];
      for (let part = 1; part < parts.count; part++) {
        if (!this.partState(part).empty) {
          targets.push(part);
        }
      }
      const [local, ...forwarded] = await Promise.all([
        this.deliverLocal(event),
        ...targets.map((part) => this.forwardPublish(event, part)),
      ]);
      await this.dropEmptyParts(message.streamId, message.topicKey);
      for (const response of [local.response, ...forwarded]) {
        if (response?.status === 413) {
          return response;
        }
      }
      return Response.json({ ok: true });
    }

    private async publishPart(message: PublishRequest): Promise<Response> {
      const position = parseCursor(message.cursor);
      const last = this.lastDelivered;
      if (position && last && position.epoch === last.epoch && position.seq <= last.seq) {
        // Delivery is at most once: drop an event that arrives after a newer one.
        const rows = await this.state.storage.list({
          prefix: subscriberPrefix(message.streamId, message.topicKey),
        });
        return Response.json({ ok: true, count: rows.size } satisfies PartPublishResponse);
      }
      this.lastDelivered = position;
      const { response, count } = await this.deliverLocal(message);
      return response.status === 413
        ? response
        : Response.json({ ok: true, count } satisfies PartPublishResponse);
    }

    private async forwardPublish(message: PublishRequest, part: number): Promise<Response | null> {
      const state = this.partState(part);
      const sentAt = ++this.tick;
      let response: Response;
      try {
        response = await this.topicStub(message.streamId, message.topicKey, part).fetch(
          internalUrl('/publish'),
          { method: 'POST', body: JSON.stringify({ ...message, part }) },
        );
      } catch {
        return null;
      }
      if (response.ok) {
        const result = (await response.json().catch(() => null)) as PartPublishResponse | null;
        if (result) {
          state.full = result.count >= partCapacity(message.limits.maxSubscriptionsPerTopic, part);
          state.empty = result.count === 0 && state.inflight === 0 && sentAt > state.lastAdded;
        }
      }
      return response;
    }

    /**
     * Parts at the end of the directory that hold nothing are dropped; publishes skip them. A part
     * a register is opening is never dropped: its state is new (not empty) or has a forward in
     * flight, and this runs without awaiting between reading and shrinking the directory.
     */
    private async dropEmptyParts(streamId: string, topicKey: string): Promise<void> {
      const parts = await this.loadParts(streamId, topicKey);
      const before = parts.count;
      while (parts.count > 1) {
        const state = this.partStates.get(parts.count - 1);
        if (!state?.empty || state.inflight > 0) {
          break;
        }
        this.partStates.delete(parts.count - 1);
        parts.count--;
      }
      if (parts.count !== before) {
        await this.state.storage.put(partsKey(streamId, topicKey), parts.count);
      }
    }

    private async deliverLocal(
      message: PublishRequest,
    ): Promise<{ response: Response; count: number }> {
      const rows = await this.state.storage.list<SubscriberRow>({
        prefix: subscriberPrefix(message.streamId, message.topicKey),
      });
      let count = rows.size;
      for (const row of rows.values()) {
        const event = liveEvent(row.subscriptionId, message);
        if (encodedLiveEventSize(event) > message.limits.maxEncodedEventSize) {
          return { response: payloadTooLargeResponse(message.limits.maxEncodedEventSize), count };
        }
      }
      let refused: Response | null = null;
      const removed: Array<string> = [];
      await this.fanOutToConnections(
        rows,
        '/deliver',
        (subscriptions) =>
          ({
            streamId: message.streamId,
            topic: message.topic,
            data: message.data,
            type: message.type,
            eventId: message.eventId,
            cursor: message.cursor,
            subscriptions,
          }) satisfies DeliveryRequest,
        message.limits.deliveryAttemptTimeoutMs,
        async (response, items) => {
          // A missed delivery does not prove the still-open SSE connection is gone.
          if (!response) {
            return false;
          }
          if (response.status === 410 || response.status === 404) {
            removed.push(...items.map((item) => item.key));
            return false;
          }
          if (response.status === 413) {
            refused = response;
            return true;
          }
          if (response.ok) {
            const result = (await response.json().catch(() => null)) as DeliveryResponse | null;
            for (const staleIndex of result?.stale ?? []) {
              const key = items[staleIndex]?.key;
              if (key) {
                removed.push(key);
              }
            }
          }
          return false;
        },
      );
      if (removed.length > 0) {
        await this.state.storage.delete(removed);
        count -= removed.length;
        await this.notePartRoom();
      }
      return { response: refused ?? Response.json({ ok: true }), count };
    }

    /**
     * Removes the owner's rows here and, from the root, in every part, and tells their
     * connections. The rows are gone when this answers; telling a connection is best effort.
     */
    private async revoke(request: RevokeRequest): Promise<Response> {
      const revokes = await this.loadRevokes();
      const revokedAt = Math.max(revokes.get(request.owner) ?? 0, request.revokedAt);
      revokes.set(request.owner, revokedAt);
      await this.state.storage.put(`${REVOKE_PREFIX}${request.owner}`, revokedAt);
      await this.schedulePruneAlarm();

      const rows = await this.state.storage.list<SubscriberRow>({
        prefix: subscriberPrefix(request.streamId, request.topicKey),
      });
      const revoked = [...rows].filter(([, row]) => row.owner === request.owner);
      if (revoked.length > 0) {
        await this.state.storage.delete(revoked.map(([key]) => key));
        await this.notePartRoom();
      }
      const notify = (): Promise<void> =>
        this.fanOutToConnections(
          revoked,
          '/revoked',
          (subscriptions) => ({ subscriptions }) satisfies RevokedNotice,
          1500,
        );

      if (request.part !== undefined) {
        await notify();
        return Response.json({ ok: true });
      }
      const parts = await this.loadParts(request.streamId, request.topicKey);
      const forwarded = await Promise.all([
        notify().then(() => null),
        ...Array.from({ length: parts.count - 1 }, (_, index) =>
          this.topicStub(request.streamId, request.topicKey, index + 1).fetch(
            internalUrl('/revoke'),
            { method: 'POST', body: JSON.stringify({ ...request, part: index + 1 }) },
          ),
        ),
      ]);
      for (const response of forwarded) {
        if (response && !response.ok) {
          return new Response(`live: revoke failed in a topic part: ${await response.text()}`, {
            status: 502,
          });
        }
      }
      return Response.json({ ok: true });
    }

    private async isRevoked(row: RegisterRequest): Promise<boolean> {
      if (!row.owner) {
        return false;
      }
      const revokedAt = (await this.loadRevokes()).get(row.owner);
      // Both times come from Workers' clocks, possibly on different machines. Cloudflare keeps
      // them synchronized, so the race this closes is only as tight as that synchronization.
      return (
        revokedAt !== undefined &&
        revokedAt > Date.now() - REVOKE_MEMORY_MS &&
        (row.authorizedAt ?? 0) <= revokedAt
      );
    }

    private async loadRevokes(): Promise<Map<string, number>> {
      if (!this.revokes) {
        const stored = await this.state.storage.list<number>({ prefix: REVOKE_PREFIX });
        const revokes = new Map<string, number>();
        for (const [key, revokedAt] of stored) {
          revokes.set(key.slice(REVOKE_PREFIX.length), revokedAt);
        }
        this.revokes ??= revokes;
      }
      return this.revokes;
    }

    private async loadParts(streamId: string, topicKey: string): Promise<TopicParts> {
      if (!this.parts) {
        const count = await this.state.storage.get<number>(partsKey(streamId, topicKey));
        const idBytes = await this.state.storage.get<number>(partIdBytesKey(streamId, topicKey));
        this.parts ??= { count: count ?? 1, idBytes: idBytes ?? 0 };
      }
      return this.parts;
    }

    private partState(part: number): PartState {
      let state = this.partStates.get(part);
      if (!state) {
        state = { full: false, empty: false, inflight: 0, lastAdded: 0 };
        this.partStates.set(part, state);
      }
      return state;
    }

    private currentCursor(): string {
      return `${this.cursor.epoch}:${this.cursor.seq}`;
    }

    private nextCursor(): string {
      this.cursor.seq++;
      return this.currentCursor();
    }

    private async pruneAllSubscribers(): Promise<void> {
      const rows = await this.state.storage.list<SubscriberRow>({ prefix: 'sub:' });
      const staleKeys = await this.findStaleSubscriberKeys([...rows], {
        deliveryAttemptTimeoutMs: 1500,
      });
      if (staleKeys.length > 0) {
        await this.state.storage.delete(staleKeys);
        await this.notePartRoom();
      }
      const revokes = await this.loadRevokes();
      const expired = [...revokes].filter(
        ([, revokedAt]) => revokedAt <= Date.now() - REVOKE_MEMORY_MS,
      );
      for (const [owner] of expired) {
        revokes.delete(owner);
      }
      if (expired.length > 0) {
        await this.state.storage.delete(expired.map(([owner]) => `${REVOKE_PREFIX}${owner}`));
      }
      if (rows.size > staleKeys.length || revokes.size > 0) {
        await this.schedulePruneAlarm();
      }
    }

    private async findStaleSubscriberKeys(
      entries: Array<[string, SubscriberRow]>,
      limits: Pick<LiveLimits, 'deliveryAttemptTimeoutMs'>,
    ): Promise<Array<string>> {
      const staleKeys: Array<string> = [];
      await this.fanOutToConnections(
        entries,
        '/check',
        (subscriptions) => ({ subscriptions }) satisfies StaleCheckRequest,
        limits.deliveryAttemptTimeoutMs,
        async (response, items) => {
          if (!response) {
            return false;
          }
          if (response.status === 410 || response.status === 404) {
            staleKeys.push(...items.map((item) => item.key));
            return false;
          }
          if (response.ok) {
            const result = (await response.json().catch(() => null)) as StaleCheckResponse | null;
            for (const staleIndex of result?.stale ?? []) {
              const key = items[staleIndex]?.key;
              if (key) {
                staleKeys.push(key);
              }
            }
          }
          return false;
        },
      );
      return staleKeys;
    }

    /**
     * Sends one request to each connection holding `entries`, six connections at a time, each
     * bounded by `timeoutMs`. `handle` sees each answer in order (null when it timed out or
     * failed) and returns true to stop.
     */
    private async fanOutToConnections(
      entries: Iterable<[string, SubscriberRow]>,
      path: string,
      body: (subscriptions: Array<SubscriberRow>) => unknown,
      timeoutMs: number,
      handle?: (response: Response | null, items: ConnectionRows) => Promise<boolean>,
    ): Promise<void> {
      const groups = [...groupByConnection(entries)];
      for (let offset = 0; offset < groups.length; offset += LIVE_FANOUT_CONCURRENCY) {
        const batch = groups.slice(offset, offset + LIVE_FANOUT_CONCURRENCY);
        const responses = await Promise.all(
          batch.map(([connectionId, items]) =>
            fetchWithTimeout(
              this.connectionStub(items[0].row.streamId, connectionId),
              internalUrl(path),
              { method: 'POST', body: JSON.stringify(body(items.map((item) => item.row))) },
              timeoutMs,
            ),
          ),
        );
        if (!handle) {
          continue;
        }
        for (const [index, response] of responses.entries()) {
          if (await handle(response, batch[index][1])) {
            return;
          }
        }
      }
    }

    private async schedulePruneAlarm(): Promise<void> {
      await this.state.storage.setAlarm?.(Date.now() + TOPIC_PRUNE_ALARM_DELAY_MS);
    }

    private topicStub(streamId: string, topicKey: string, part = 0): DurableObjectStub {
      const binding = this.env[__getLiveBindingName()] as DurableObjectNamespace;
      return binding.get(binding.idFromName(topicInstanceName(streamId, topicKey, part)));
    }

    private connectionStub(streamId: string, connectionId: string): DurableObjectStub {
      const binding = this.env[__getLiveBindingName()] as DurableObjectNamespace;
      return binding.get(binding.idFromName(connectionInstanceName(streamId, connectionId)));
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
    ): Promise<void> {
      await Promise.allSettled(
        subscriptions.map((subscription) =>
          this.topicStub(streamId, subscription.topicKey, subscription.part).fetch(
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
      );
    }
  }

  return VoidLiveStreamDurableObject;
}

function revokedError() {
  return {
    code: 'REVOKED',
    message: 'live: access to this topic was revoked.',
  } satisfies { code: LiveControlErrorCode; message: string };
}

function registerRefusal(reason: 'full' | 'revoked'): Response {
  return reason === 'revoked'
    ? new Response('revoked', { status: 403 })
    : new Response('topic full', { status: 409 });
}

/** How many subscriptions part `part` may hold under the topic's limit. */
function partCapacity(maxSubscriptionsPerTopic: number, part: number): number {
  return Math.max(
    0,
    Math.min(LIVE_TOPIC_PART_SIZE, maxSubscriptionsPerTopic - part * LIVE_TOPIC_PART_SIZE),
  );
}

function partIdBytesKey(streamId: string, topicKey: string): string {
  return `partids:${streamId}:${topicKey}`;
}

/** The bytes a subscription id adds to an encoded event. */
function encodedIdBytes(subscriptionId: string): number {
  return textEncoder.encode(JSON.stringify(subscriptionId)).byteLength - 2;
}

function partsKey(streamId: string, topicKey: string): string {
  return `parts:${streamId}:${topicKey}`;
}

function parseCursor(cursor: string | undefined): { epoch: string; seq: number } | null {
  const match = cursor ? /^([^:]+):(\d+)$/.exec(cursor) : null;
  return match ? { epoch: match[1], seq: Number(match[2]) } : null;
}

function controlBatchError(code: LiveControlErrorCode, message: string, status: number): Response {
  return Response.json({ accepted: false, error: { code, message } }, { status });
}

function activeSubscriptionCount(connection: ActiveConnection): number {
  let count = 0;
  for (const subscription of connection.subscriptions.values()) {
    if (subscription.active) {
      count++;
    }
  }
  return count;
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

function liveEvent(
  subscriptionId: string,
  message: Pick<PublishRequest, 'topic' | 'data' | 'type' | 'eventId' | 'cursor'>,
): LiveClientEvent {
  return {
    subscriptionId,
    topic: message.topic,
    ...(message.type !== undefined && { type: message.type }),
    ...(message.eventId !== undefined && { eventId: message.eventId }),
    ...(message.cursor !== undefined && { cursor: message.cursor }),
    data: message.data,
  };
}

type ConnectionRows = Array<{ key: string; row: SubscriberRow }>;

function groupByConnection(
  entries: Iterable<[string, SubscriberRow]>,
): Map<string, ConnectionRows> {
  const grouped = new Map<string, ConnectionRows>();
  for (const [key, row] of entries) {
    const list = grouped.get(row.connectionId) ?? [];
    list.push({ key, row });
    grouped.set(row.connectionId, list);
  }
  return grouped;
}

function encodedLiveEventSize(event: LiveClientEvent): number {
  return textEncoder.encode(JSON.stringify(event)).byteLength;
}

function payloadTooLargeResponse(maxEncodedEventSize: number): Response {
  return Response.json(
    {
      accepted: false,
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: `live: encoded event exceeds ${maxEncodedEventSize} bytes.`,
      },
    } satisfies LiveControlResponse,
    { status: 413 },
  );
}

async function fetchWithTimeout(
  stub: DurableObjectStub,
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  const fetchPromise = stub.fetch(input, init);
  fetchPromise.catch(() => {});
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } catch {
    return null;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function storedRow(row: RegisterRequest): SubscriberRow {
  return {
    streamId: row.streamId,
    topic: row.topic,
    topicKey: row.topicKey,
    connectionId: row.connectionId,
    subscriptionId: row.subscriptionId,
    generation: row.generation,
    revision: row.revision,
    lastSeenAt: row.lastSeenAt,
    owner: row.owner ?? null,
  };
}

function subscriberPrefix(streamId: string, topicKey: string): string {
  return `sub:${streamId}:${topicKey}:`;
}

function subscriberKey(row: SubscriberRow): string {
  return `${subscriberPrefix(row.streamId, row.topicKey)}${row.connectionId}:${row.subscriptionId}:${row.generation}:${row.revision}`;
}
