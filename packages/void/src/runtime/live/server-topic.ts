import { LIVE_TOPIC_MAX_PARTS, LIVE_TOPIC_PART_SIZE, internalUrl } from './names.ts';
import {
  encodedIdBytes,
  encodedLiveEventSize,
  fanOutToConnections,
  liveEvent,
  payloadTooLargeResponse,
  subscriberKey,
  subscriberPrefix,
  topicStub,
} from './server-protocol.ts';
import type {
  DeliveryRequest,
  DeliveryResponse,
  LiveDurableObjectEnv,
  PublishRequest,
  RegisterRequest,
  RegisterResponse,
  RevokeRequest,
  RevokedNotice,
  StaleCheckRequest,
  StaleCheckResponse,
  SubscriberRow,
} from './server-protocol.ts';
import { RevokeMemory } from './server-revokes.ts';

type PartPublishResponse = {
  ok: true;
  count: number;
};

/** What the root knows about one of its parts. Only in memory: a restarted root asks again. */
type PartState = {
  /** The part refused a subscription or reported it holds its capacity. */
  full: boolean;
  /** The part reported no subscribers, and the root has placed none there since it asked. */
  empty: boolean;
  /** When the part last accepted a subscription, as a root tick. */
  lastAdded: number;
};

const TOPIC_PRUNE_ALARM_DELAY_MS = 60_000;

/**
 * One topic. Its root (part 0) holds the first 256 subscriptions, which is all a small topic
 * has, so a small topic works as it did before parts. A larger topic adds parts of 256 under the
 * same name: the root places each subscriber in the lowest part with room and forwards every
 * publish to its parts.
 */
export class LiveTopic {
  private publishChain: Promise<void> = Promise.resolve();
  /** The root's position: a random epoch per instance and a sequence bumped on each publish. */
  private readonly cursor = { epoch: crypto.randomUUID().slice(0, 8), seq: 0 };
  /** The last event a part delivered, so a late request can't deliver out of order. */
  private lastDelivered: { epoch: string; seq: number } | null = null;
  /** Parts in the root's directory (the root included), and the longest id sent to one. */
  private parts: { count: number; idBytes: number } | null = null;
  private readonly partStates = new Map<number, PartState>();
  private readonly revokes: RevokeMemory;
  private tick = 0;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: LiveDurableObjectEnv,
  ) {
    this.revokes = new RevokeMemory(state.storage);
  }

  /** Publishes and revokes for a topic run one at a time, in arrival order. */
  enqueue(task: () => Promise<Response>): Promise<Response> {
    const run = this.publishChain.catch(() => {}).then(task);
    this.publishChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * The root keeps the first subscriptions itself and places the rest in the lowest part with
   * room, opening a part when every part is full. A replacement goes first to the part holding
   * the row it replaces, which frees that row's place. When nothing has room, the root looks for
   * stale rows among its own subscriptions, as a topic without parts always has.
   */
  async register(request: RegisterRequest): Promise<Response> {
    const max = request.limits.maxSubscriptionsPerTopic;
    if (request.part !== undefined) {
      const result = await this.store(request, partCapacity(max, request.part), false);
      return typeof result === 'number'
        ? Response.json({ ok: true, part: request.part, count: result } satisfies RegisterResponse)
        : registerRefusal(result);
    }

    const parts = await this.loadParts(request.streamId, request.topicKey);
    const partLimit = Math.min(LIVE_TOPIC_MAX_PARTS, Math.ceil(max / LIVE_TOPIC_PART_SIZE));
    const { replacingPart } = request;
    if (replacingPart !== undefined && replacingPart > 0 && replacingPart < parts.count) {
      const response = await this.tryPart(request, replacingPart);
      if (response) {
        return response;
      }
    }
    // A topic without parts looks for stale rows as soon as the root is full, as it always has,
    // so a part opens only past 256 live subscribers.
    let result = await this.store(request, partCapacity(max, 0), parts.count === 1);
    if (typeof result === 'number') {
      return this.accepted(request, 0, result);
    }
    if (result === 'revoked' || partLimit === 1) {
      return registerRefusal(result);
    }
    const markedFull: Array<number> = [];
    for (let part = 1; part < parts.count; part++) {
      if (this.partState(part).full) {
        markedFull.push(part);
        continue;
      }
      const response = await this.tryPart(request, part);
      if (response) {
        return response;
      }
    }
    if (parts.count < partLimit) {
      const part = parts.count++;
      await this.state.storage.put(partsKey(request.streamId, request.topicKey), parts.count);
      const response = await this.tryPart(request, part);
      if (response) {
        return response;
      }
    }
    // A part marked full may have room since: an unsubscribe there doesn't reach the root, and
    // the part replaces this connection's own older row.
    for (const part of markedFull) {
      const response = await this.tryPart(request, part);
      if (response) {
        return response;
      }
    }
    result = await this.store(request, partCapacity(max, 0), true);
    return typeof result === 'number' ? this.accepted(request, 0, result) : registerRefusal(result);
  }

  async unregister(row: Partial<SubscriberRow>): Promise<Response> {
    if (
      row.streamId &&
      row.topicKey &&
      row.connectionId &&
      row.subscriptionId &&
      typeof row.generation === 'number' &&
      typeof row.revision === 'number'
    ) {
      await this.state.storage.delete(subscriberKey(row as SubscriberRow));
    }
    return Response.json({ ok: true });
  }

  /**
   * The root numbers the event, delivers it to its own subscribers and forwards it to every part
   * at once. It answers after all of them, so the next publish can't overtake this one.
   */
  async publish(message: PublishRequest): Promise<Response> {
    const rows = await this.state.storage.list<SubscriberRow>({
      prefix: subscriberPrefix(message.streamId, message.topicKey),
    });
    if (message.part !== undefined) {
      return this.publishPart(message, rows);
    }
    const parts = await this.loadParts(message.streamId, message.topicKey);
    // Every subscriber gets the event or none does: check it against the longest subscription id
    // in the topic before delivering anywhere.
    let idBytes = parts.count > 1 ? parts.idBytes : 0;
    for (const row of rows.values()) {
      idBytes = Math.max(idBytes, encodedIdBytes(row.subscriptionId));
    }
    const max = message.limits.maxEncodedEventSize;
    const next = `${this.cursor.epoch}:${this.cursor.seq + 1}`;
    if (encodedLiveEventSize(liveEvent('', { ...message, cursor: next })) + idBytes > max) {
      return payloadTooLargeResponse(max);
    }
    this.cursor.seq++;
    const event = { ...message, cursor: next };
    const targets: Array<number> = [];
    for (let part = 1; part < parts.count; part++) {
      if (!this.partState(part).empty) {
        targets.push(part);
      }
    }
    const [local, ...forwarded] = await Promise.all([
      this.deliver(rows, event),
      ...targets.map((part) => this.forwardPublish(event, part)),
    ]);
    for (const response of [local.response, ...forwarded]) {
      if (response?.status === 413) {
        return response;
      }
    }
    return Response.json({ ok: true });
  }

  /**
   * Removes the owner's rows here and, from the root, in every part, and tells their
   * connections. The rows are gone when this answers; telling a connection is best effort.
   */
  async revoke(request: RevokeRequest): Promise<Response> {
    await this.revokes.record(request.owner, request.revokedAt);
    await this.schedulePruneAlarm();

    const rows = await this.state.storage.list<SubscriberRow>({
      prefix: subscriberPrefix(request.streamId, request.topicKey),
    });
    const revoked = [...rows].filter(([, row]) => row.owner === request.owner);
    if (revoked.length > 0) {
      await this.state.storage.delete(revoked.map(([key]) => key));
    }
    const notify = (): Promise<void> =>
      fanOutToConnections(
        this.env,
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
        topicStub(this.env, request.streamId, request.topicKey, index + 1).fetch(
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

  /**
   * Drops rows whose connection is gone and revokes older than five minutes. The root also
   * forgets which parts were full, so it asks them again after rows left without a publish.
   */
  async alarm(): Promise<void> {
    const rows = await this.state.storage.list<SubscriberRow>({ prefix: 'sub:' });
    const staleKeys = await this.findStaleSubscriberKeys([...rows], 1500);
    if (staleKeys.length > 0) {
      await this.state.storage.delete(staleKeys);
    }
    for (const state of this.partStates.values()) {
      state.full = false;
    }
    const revokes = await this.revokes.expire();
    if (rows.size > staleKeys.length || revokes > 0) {
      await this.schedulePruneAlarm();
    }
  }

  private accepted(request: RegisterRequest, part: number, count: number): Response {
    // The cursor is read once the row is in place, so an event published before then counts as
    // missed rather than being lost silently.
    const cursor = `${this.cursor.epoch}:${this.cursor.seq}`;
    return Response.json({
      ok: true,
      part,
      count,
      cursor,
      ...(request.resume !== undefined && { missed: request.resume !== cursor }),
    } satisfies RegisterResponse);
  }

  private async tryPart(request: RegisterRequest, part: number): Promise<Response | null> {
    // A revoke that finished while this request waited must still hold.
    if (await this.revokes.refuses(request.owner, request.authorizedAt)) {
      return registerRefusal('revoked');
    }
    const parts = await this.loadParts(request.streamId, request.topicKey);
    const idBytes = encodedIdBytes(request.subscriptionId);
    if (idBytes > parts.idBytes) {
      parts.idBytes = idBytes;
      await this.state.storage.put(partIdBytesKey(request.streamId, request.topicKey), idBytes);
    }
    const state = this.partState(part);
    state.empty = false;
    const { resume: _resume, replacingPart: _replacing, ...forwarded } = request;
    const response = await topicStub(this.env, request.streamId, request.topicKey, part).fetch(
      internalUrl('/register'),
      { method: 'POST', body: JSON.stringify({ ...forwarded, part }) },
    );
    if (response.status === 409) {
      state.full = true;
      return null;
    }
    if (!response.ok) {
      return response;
    }
    const registered = await response.json<RegisterResponse>();
    state.empty = false;
    state.lastAdded = ++this.tick;
    // A part this fills is skipped by the next subscriber without asking.
    state.full = registered.count >= partCapacity(request.limits.maxSubscriptionsPerTopic, part);
    return this.accepted(request, part, registered.count);
  }

  /**
   * Stores the row unless this object already holds `capacity` live rows, looking for stale rows
   * to make room when `reclaim` is set. Returns the new count.
   */
  private async store(
    row: RegisterRequest,
    capacity: number,
    reclaim: boolean,
  ): Promise<number | 'full' | 'revoked'> {
    const prefix = subscriberPrefix(row.streamId, row.topicKey);
    const current = await this.state.storage.list<SubscriberRow>({ prefix });
    const deletedKeys = new Set<string>();
    for (const [key, value] of current) {
      if (
        value.connectionId === row.connectionId &&
        (value.generation < row.generation || value.subscriptionId === row.subscriptionId)
      ) {
        deletedKeys.add(key);
      }
    }

    let activeRows = [...current].filter(([key]) => !deletedKeys.has(key));
    if (reclaim && activeRows.length >= capacity) {
      for (const key of await this.findStaleSubscriberKeys(
        activeRows,
        row.limits.deliveryAttemptTimeoutMs,
      )) {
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
    if (await this.revokes.refuses(row.owner, row.authorizedAt)) {
      return 'revoked';
    }
    await this.state.storage.put(subscriberKey(row), storedRow(row));
    await this.schedulePruneAlarm();
    return activeRows.length + 1;
  }

  private async publishPart(
    message: PublishRequest,
    rows: Map<string, SubscriberRow>,
  ): Promise<Response> {
    const position = parseCursor(message.cursor);
    const last = this.lastDelivered;
    if (position && last && position.epoch === last.epoch && position.seq <= last.seq) {
      // Delivery is at most once: drop an event that arrives after a newer one.
      return Response.json({ ok: true, count: rows.size } satisfies PartPublishResponse);
    }
    this.lastDelivered = position;
    const { response, count } = await this.deliver(rows, message);
    return response.status === 413
      ? response
      : Response.json({ ok: true, count } satisfies PartPublishResponse);
  }

  private async forwardPublish(message: PublishRequest, part: number): Promise<Response | null> {
    const state = this.partState(part);
    const sentAt = ++this.tick;
    let response: Response;
    try {
      response = await topicStub(this.env, message.streamId, message.topicKey, part).fetch(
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
        // A subscriber placed after this publish was sent may not have been counted.
        state.empty = result.count === 0 && sentAt > state.lastAdded;
      }
    }
    return response;
  }

  /** Sends the event to each connection holding `rows` and drops the rows that are gone. */
  private async deliver(
    rows: Map<string, SubscriberRow>,
    message: PublishRequest,
  ): Promise<{ response: Response; count: number }> {
    let refused: Response | null = null;
    const removed: Array<string> = [];
    await fanOutToConnections(
      this.env,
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
    }
    return { response: refused ?? Response.json({ ok: true }), count: rows.size - removed.length };
  }

  private async findStaleSubscriberKeys(
    entries: Array<[string, SubscriberRow]>,
    timeoutMs: number,
  ): Promise<Array<string>> {
    const staleKeys: Array<string> = [];
    await fanOutToConnections(
      this.env,
      entries,
      '/check',
      (subscriptions) => ({ subscriptions }) satisfies StaleCheckRequest,
      timeoutMs,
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

  private async loadParts(
    streamId: string,
    topicKey: string,
  ): Promise<{ count: number; idBytes: number }> {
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
      state = { full: false, empty: false, lastAdded: 0 };
      this.partStates.set(part, state);
    }
    return state;
  }

  private async schedulePruneAlarm(): Promise<void> {
    await this.state.storage.setAlarm?.(Date.now() + TOPIC_PRUNE_ALARM_DELAY_MS);
  }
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

function partsKey(streamId: string, topicKey: string): string {
  return `parts:${streamId}:${topicKey}`;
}

function partIdBytesKey(streamId: string, topicKey: string): string {
  return `partids:${streamId}:${topicKey}`;
}

function parseCursor(cursor: string | undefined): { epoch: string; seq: number } | null {
  const match = cursor ? /^([^:]+):(\d+)$/.exec(cursor) : null;
  return match ? { epoch: match[1], seq: Number(match[2]) } : null;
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
