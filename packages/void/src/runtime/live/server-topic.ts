import { LIVE_TOPIC_MAX_PARTS, LIVE_TOPIC_PART_SIZE, internalUrl } from './names.ts';
import { missedEvents } from './server-missed.ts';
import {
  encodedIdBytes,
  encodedLiveEventSize,
  fanOutToConnections,
  liveEvent,
  payloadTooLargeResponse,
  staleKeys,
  subscriberKey,
  subscriberPrefix,
  topicStub,
} from './server-protocol.ts';
import type {
  DeliveryRequest,
  LiveDurableObjectEnv,
  LiveRelayTarget,
  MissedNotice,
  PublishRequest,
  RegisterRequest,
  RegisterResponse,
  RevokeRequest,
  RevokedNotice,
  StaleCheckRequest,
  SubscriberRow,
} from './server-protocol.ts';
import type { LiveRelay } from './server-relay.ts';
import { RevokeMemory } from './server-revokes.ts';

/** A part's subscribers, as it reports them after a publish or when asked. */
type PartSummary = {
  count: number;
  /** The bytes its longest subscription id adds to an encoded event. */
  idBytes: number;
  /** Asked with `checkLive`: a connection of one of them just answered that it's open. */
  connected?: boolean;
};

/** What the root knows about one of its parts. Only in memory: a restarted root asks again. */
type PartState = {
  /** The part refused a subscription or reported it holds its capacity. */
  full: boolean;
  /** Longest id covered by the last report, or zero for an empty part. */
  idBytes: number;
  /** Longest id placed since the root asked for that report. */
  placedIdBytes: number;
  /** Only registrations still awaiting a response need individual tracking. */
  pending: Set<{ idBytes: number }>;
};

/**
 * A relayed topic, as its root stores it so a restarted root can open the relay again. The stream's
 * definition decides what a topic relays, and it reaches the root only with a subscribe, so each one
 * replaces what is stored. A deploy ends every connection, so a restarted root that still finds a
 * live subscription got it, and this row, from the code that runs now.
 */
type RelaySource = {
  streamId: string;
  topic: string;
  topicKey: string;
  target: LiveRelayTarget;
  limits: PublishRequest['limits'];
  /**
   * When the other app last refused the relay. Stored, so a restarted root waits too, and so does a
   * tab that comes back after the last one left.
   */
  refusedAt?: number;
};

const TOPIC_PRUNE_ALARM_DELAY_MS = 60_000;
/**
 * How long a refused relay waits before a subscribe tries it again, so page loads against an app
 * that refuses don't each open one.
 */
const SUBSCRIBE_RETRY_AFTER_REFUSAL_MS = 30_000;
/**
 * How long a refused relay waits before the prune alarm tries it again for tabs that stayed. It's
 * the other app's timed close, so a refused relay costs that app no more than an open one.
 */
const ALARM_RETRY_AFTER_REFUSAL_MS = 15 * 60_000;
/**
 * The most bytes a subscription id can add to an encoded event: 256 characters that JSON escapes
 * as `\u0000`. The root assumes this for a part it hasn't heard from, until it asks.
 */
const LONGEST_ENCODED_ID_BYTES = 256 * 6;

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
  /**
   * What a subscribe with `since` is answered from. Only in memory: storing it would write a row for
   * every publish, also to a topic without subscribers.
   */
  private readonly times = { startedAt: Date.now(), publishedAt: -Infinity };
  /** Parts in the root's directory, the root included. */
  private parts: { count: number } | null = null;
  private readonly partStates = new Map<number, PartState>();
  private readonly revokes: RevokeMemory;
  /** The root's subscription to another app's topic, while this topic relays one. */
  private relay: LiveRelay | null = null;
  /** Changes to the relay run one at a time, in the order their subscriptions arrived. */
  private relayChain: Promise<unknown> = Promise.resolve();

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
    const response = await this.place(request);
    if (request.part === undefined && response.ok) {
      await this.changeRelay(async () => this.followDefinition(request));
    }
    return response;
  }

  private async place(request: RegisterRequest): Promise<Response> {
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
    let result = await this.store(
      request,
      partCapacity(max, 0),
      this.subscribedParts(parts).length === 0,
    );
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
      this.partState(part).idBytes = 0;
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

  /**
   * A part's answer to the root asking about its subscribers. With `checkLive` it drops the ones
   * whose connection is gone first.
   */
  async summary(topic: {
    streamId: string;
    topicKey: string;
    checkLive?: boolean;
  }): Promise<Response> {
    const checked = topic.checkLive ? await this.dropStaleRows() : null;
    return Response.json({
      ...summarize(await this.rows(topic)),
      ...(checked && { connected: checked.connected }),
    } satisfies PartSummary);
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
      if (this.relay) {
        const { streamId, topicKey } = row;
        await this.changeRelay(async () => this.closeUnusedRelay({ streamId, topicKey }));
      }
    }
    return Response.json({ ok: true });
  }

  /**
   * The root numbers the event, delivers it to its own subscribers and forwards it to every part
   * at once. It answers after all of them, so the next publish can't overtake this one.
   */
  async publish(message: PublishRequest): Promise<Response> {
    if (message.part !== undefined) {
      const rows = await this.rows(message);
      const { response, removed } = await this.deliver(rows, message);
      return response.status === 413
        ? response
        : Response.json(summarize(rows, removed) satisfies PartSummary);
    }
    // Numbered before the rows are read, so a subscriber stored after that starts after this
    // event. A refused publish leaves a gap, which a resume reports as missed.
    const event = { ...message, cursor: this.advance() };
    const rows = await this.rows(message);
    const parts = await this.loadParts(message.streamId, message.topicKey);
    // Every subscriber gets the event or none does: check it against the longest subscription id
    // it will carry before delivering anywhere. A part the root isn't sure of is asked first.
    const room = message.limits.maxEncodedEventSize - encodedLiveEventSize(liveEvent('', event));
    const own = summarize(rows);
    if (own.count > 0 && own.idBytes > room) {
      return payloadTooLargeResponse(message.limits.maxEncodedEventSize);
    }
    const unsure = this.subscribedParts(parts).filter((part) => this.partIdBytes(part) > room);
    await Promise.all(
      unsure.map((part) =>
        this.exchange(
          '/summary',
          { streamId: message.streamId, topicKey: message.topicKey },
          part,
          message.limits,
        ),
      ),
    );
    if (this.subscribedParts(parts).some((part) => this.partIdBytes(part) > room)) {
      return payloadTooLargeResponse(message.limits.maxEncodedEventSize);
    }
    const targets = this.subscribedParts(parts);
    // Delivery is at most once: a part that doesn't answer misses the event like a connection that
    // doesn't, and the publish still succeeds, since a retry would deliver it twice elsewhere.
    const [local, ...forwarded] = await Promise.all([
      this.deliver(rows, event),
      ...targets.map((part) => this.exchange('/publish', event, part, event.limits)),
    ]);
    for (const response of [local.response, ...forwarded.map((part) => part.response)]) {
      if (response?.status === 413) {
        return response;
      }
    }
    if (this.relay && local.removed.size > 0) {
      await this.changeRelay(async () => this.closeUnusedRelay(message));
    }
    return Response.json({ ok: true });
  }

  /**
   * The relay can't tell what this topic's subscribers missed: tell each of them, in the root and,
   * from the root, in every part. The cursor moves on for the ones away right now, whose resume
   * would otherwise match it.
   */
  async missed(topic: { streamId: string; topicKey: string; part?: number }): Promise<Response> {
    const notify = async (): Promise<void> =>
      fanOutToConnections(
        this.env,
        await this.rows(topic),
        '/missed',
        (subscriptions) => ({ subscriptions }) satisfies MissedNotice,
        1500,
      );
    if (topic.part !== undefined) {
      await notify();
      return Response.json({ ok: true });
    }
    // Before the rows are read, so a subscriber stored after that reads the new cursor.
    this.advance();
    const parts = await this.loadParts(topic.streamId, topic.topicKey);
    await Promise.all([
      notify(),
      ...this.subscribedParts(parts).map((part) =>
        this.toPart('/relay-missed', topic, part).catch(() => null),
      ),
    ]);
    return Response.json({ ok: true });
  }

  /**
   * Removes the owner's rows here and, from the root, in every part, and tells their
   * connections. The rows are gone when this answers; telling a connection is best effort.
   */
  async revoke(request: RevokeRequest): Promise<Response> {
    await this.revokes.record(request.owner, request.revokedAt);
    await this.schedulePruneAlarm();

    const revoked = [...(await this.rows(request))].filter(
      ([, row]) => row.owner === request.owner,
    );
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
        this.toPart('/revoke', request, index + 1),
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
   * forgets which parts were full, so it asks them again after rows left without a publish. It
   * keeps the alarm while it relays a topic, even with no rows of its own: an unsubscribe in a
   * part doesn't reach it, so only the alarm closes a relay whose last subscriber left from one.
   */
  async alarm(): Promise<void> {
    const { left, connected } = await this.dropStaleRows();
    for (const state of this.partStates.values()) {
      state.full = false;
    }
    const revokes = await this.revokes.expire();
    const relaying = await this.checkRelay(connected);
    if (left > 0 || revokes > 0 || relaying) {
      await this.schedulePruneAlarm();
    }
  }

  /**
   * Drops the rows whose connection is gone. Returns how many are `left`, which includes the ones
   * whose check failed, and whether any connection answered that it's still open.
   */
  private async dropStaleRows(): Promise<{ left: number; connected: boolean }> {
    const rows = await this.state.storage.list<SubscriberRow>({ prefix: 'sub:' });
    const { stale, connected } = await this.checkSubscribers([...rows], 1500);
    if (stale.length > 0) {
      await this.state.storage.delete(stale);
    }
    return { left: rows.size - stale.length, connected };
  }

  private changeRelay<T>(change: () => Promise<T>): Promise<T> {
    const changed = this.relayChain.then(change);
    this.relayChain = changed.catch(() => {});
    return changed;
  }

  /**
   * Relays what a new subscription's stream definition says: opens the relay for the topic's first
   * subscriber, and ends one whose definition is gone or names another stream of the other app. The
   * topic's own name fixes which app and topic it relays.
   */
  private async followDefinition(request: RegisterRequest): Promise<void> {
    const { streamId, topic, topicKey, relay: target, limits } = request;
    const key = relayKey(streamId, topicKey);
    let stored = await this.state.storage.get<RelaySource>(key);
    if (stored && stored.target.path !== target?.path) {
      this.closeRelay();
      await this.state.storage.delete(key);
      stored = undefined;
    }
    if (
      !target ||
      (this.relay && !this.relay.refused) ||
      refusedWithin(stored, SUBSCRIBE_RETRY_AFTER_REFUSAL_MS)
    ) {
      return;
    }
    const { LiveRelay: Relay } = await loadRelay();
    const source: RelaySource = { streamId, topic, topicKey, target, limits };
    this.relay = this.startRelay(Relay, source, stored?.refusedAt);
    if (!stored) {
      await this.state.storage.put(key, source);
    }
  }

  private closeRelay(): void {
    this.relay?.close();
    this.relay = null;
  }

  private startRelay(
    Relay: typeof LiveRelay,
    source: RelaySource,
    refusedAt: number | undefined,
  ): LiveRelay {
    const { streamId, topic, topicKey, limits } = source;
    let retrying = refusedAt !== undefined;
    if (refusedAt !== undefined) {
      console.info(
        `live: trying the relay of "${topic}" from app "${source.target.app}" again, ${Math.round((Date.now() - refusedAt) / 1000)} seconds after it was refused.`,
      );
    }
    const relay: LiveRelay = new Relay(source.target, {
      onEvent: (event) => {
        void this.enqueue(async () =>
          this.publish({
            streamId,
            topic,
            topicKey,
            data: event.data,
            type: event.type,
            eventId: event.eventId,
            limits,
          }),
        ).then(async (response) => {
          if (!response.ok) {
            console.warn(`live: relaying an event to "${topic}" failed: ${await response.text()}`);
          }
        });
      },
      onMissed: () => {
        void this.missed({ streamId, topicKey });
        // The first live answer ends the gap. Until then, joining tabs still need to refetch.
        if (retrying && this.relay === relay && !relay.refused) {
          retrying = false;
          void this.state.storage.put(relayKey(streamId, topicKey), source);
        }
      },
      onRefused: () => {
        // A relay closed since has no stored source left to mark.
        if (this.relay === relay) {
          void this.state.storage.put(relayKey(streamId, topicKey), {
            ...source,
            refusedAt: Date.now(),
          } satisfies RelaySource);
        }
      },
    });
    return relay;
  }

  /**
   * Closes the relay once the topic has no subscribers left in the root or any part. A recent
   * refusal stays stored, so a tab that comes right back doesn't try the other app again. The prune
   * alarm forgets it later.
   */
  private async closeUnusedRelay(topic: { streamId: string; topicKey: string }): Promise<void> {
    const rows = await this.rows(topic);
    const parts = await this.loadParts(topic.streamId, topic.topicKey);
    if (rows.size > 0 || this.subscribedParts(parts).length > 0) {
      return;
    }
    this.closeRelay();
    const key = relayKey(topic.streamId, topic.topicKey);
    const stored = await this.state.storage.get<RelaySource>(key);
    if (!refusedWithin(stored, SUBSCRIBE_RETRY_AFTER_REFUSAL_MS)) {
      await this.state.storage.delete(key);
    }
  }

  /**
   * On the prune alarm: asks the parts whether they still hold subscribers, so a relay whose last
   * subscriber left from a part closes, and opens again a relay that a restart lost or that was
   * refused 15 minutes ago. Only for a subscriber whose connection answers that it's open, in the
   * root (`connected`) or a part: a failed check may hide that the last tab left before a deploy
   * that removed the relay. Returns whether the topic still has one stored.
   */
  private async checkRelay(connected: boolean): Promise<boolean> {
    const [asked] = (await this.storedRelays()).values();
    if (!asked) {
      return false;
    }
    const { streamId, topicKey, limits } = asked;
    const parts = await this.loadParts(streamId, topicKey);
    const closed = !this.relay || this.relay.refused;
    const summary = { streamId, topicKey, ...(closed && { checkLive: true }) };
    const answers = await Promise.all(
      this.subscribedParts(parts).map((part) => this.exchange('/summary', summary, part, limits)),
    );
    const wanted = connected || answers.some((answer) => answer.summary?.connected);
    return await this.changeRelay(async () => {
      await this.closeUnusedRelay(asked);
      const [stored] = (await this.storedRelays()).values();
      if (!stored) {
        return false;
      }
      if (
        (this.relay && !this.relay.refused) ||
        refusedWithin(stored, ALARM_RETRY_AFTER_REFUSAL_MS) ||
        !wanted
      ) {
        return true;
      }
      const { LiveRelay: Relay } = await loadRelay();
      const { refusedAt, ...source } = stored;
      this.relay = this.startRelay(Relay, source, refusedAt);
      return true;
    });
  }

  private async storedRelays(): Promise<Map<string, RelaySource>> {
    return await this.state.storage.list<RelaySource>({ prefix: RELAY_PREFIX });
  }

  /** Moves the position on for an event, or for events a relay may have missed. */
  private advance(): string {
    this.times.publishedAt = Date.now();
    this.cursor.seq++;
    return this.position();
  }

  private position(): string {
    return `${this.cursor.epoch}:${this.cursor.seq}`;
  }

  private async accepted(request: RegisterRequest, part: number, count: number): Promise<Response> {
    const cannotTell = await this.asksWhileRefused(request);
    // The cursor is read once the row is in place, so an event published before then counts as
    // missed rather than being lost silently.
    const cursor = this.position();
    const missed = cannotTell || missedEvents(request, { cursor, ...this.times });
    return Response.json({
      ok: true,
      part,
      count,
      cursor,
      ...(missed !== undefined && { missed }),
    } satisfies RegisterResponse);
  }

  /**
   * Whether the subscribe has `since` and the other app refused the topic's relay, so nobody here
   * knows what it published. Read from storage: the relay is gone once the last tab leaves.
   */
  private async asksWhileRefused(request: RegisterRequest): Promise<boolean> {
    if (request.since === undefined || request.resume !== undefined || !request.relay) {
      return false;
    }
    const key = relayKey(request.streamId, request.topicKey);
    return (await this.state.storage.get<RelaySource>(key))?.refusedAt !== undefined;
  }

  private async tryPart(request: RegisterRequest, part: number): Promise<Response | null> {
    // A revoke that finished while this request waited must still hold.
    if (await this.revokes.refuses(request.owner, request.authorizedAt)) {
      return registerRefusal('revoked');
    }
    const state = this.partState(part);
    const placement = { idBytes: encodedIdBytes(request.subscriptionId) };
    state.pending.add(placement);
    const {
      resume: _resume,
      since: _since,
      replacingPart: _replacing,
      relay: _relay,
      ...forwarded
    } = request;
    let response: Response | undefined;
    try {
      response = await this.toPart('/register', forwarded, part);
    } finally {
      state.pending.delete(placement);
      // A lost response may still have placed the subscription.
      if (response?.status !== 409) {
        state.placedIdBytes = Math.max(state.placedIdBytes, placement.idBytes);
      }
    }
    if (response.status === 409) {
      state.full = true;
      return null;
    }
    if (!response.ok) {
      return response;
    }
    const registered = await response.json<RegisterResponse>();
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
    const current = await this.rows(row);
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
      const { stale } = await this.checkSubscribers(
        activeRows,
        row.limits.deliveryAttemptTimeoutMs,
      );
      for (const key of stale) {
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

  /**
   * Sends a part a request whose answer reports its subscribers (a publish, or a summary) and
   * learns from the answer. A report covers what was placed before it was asked for.
   */
  private async exchange(
    path: '/publish' | '/summary',
    message: { streamId: string; topicKey: string; checkLive?: boolean },
    part: number,
    limits: PublishRequest['limits'],
  ): Promise<{ response: Response | null; summary: PartSummary | null }> {
    const state = this.partState(part);
    // Reports are serialized. Keep the old bound if this request fails, and collect
    // registrations that finish while we wait separately from what the report covers.
    state.idBytes = Math.max(state.idBytes, state.placedIdBytes);
    state.placedIdBytes = 0;
    const response = await this.toPart(path, message, part).catch(() => null);
    const summary = response?.ok ? await response.json<PartSummary>().catch(() => null) : null;
    if (summary) {
      state.idBytes = summary.idBytes;
      state.full = summary.count >= partCapacity(limits.maxSubscriptionsPerTopic, part);
    }
    return { response, summary };
  }

  /** The longest id an event to this part may carry, as far as the root knows. */
  private partIdBytes(part: number): number {
    const state = this.partState(part);
    let longest = Math.max(state.idBytes, state.placedIdBytes);
    for (const placement of state.pending) {
      longest = Math.max(longest, placement.idBytes);
    }
    return longest;
  }

  /** The parts that may hold subscribers. A part that reported none doesn't count. */
  private subscribedParts(parts: { count: number }): Array<number> {
    const subscribed: Array<number> = [];
    for (let part = 1; part < parts.count; part++) {
      const state = this.partState(part);
      if (state.idBytes > 0 || state.placedIdBytes > 0 || state.pending.size > 0) {
        subscribed.push(part);
      }
    }
    return subscribed;
  }

  /** Sends the event to each connection holding `rows` and drops the rows that are gone. */
  private async deliver(
    rows: Map<string, SubscriberRow>,
    message: PublishRequest,
  ): Promise<{ response: Response; removed: Set<string> }> {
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
        if (response?.status === 413) {
          refused = response;
          return true;
        }
        removed.push(...(await staleKeys(response, items)));
        return false;
      },
    );
    if (removed.length > 0) {
      await this.state.storage.delete(removed);
    }
    return { response: refused ?? Response.json({ ok: true }), removed: new Set(removed) };
  }

  /**
   * Asks each connection about its rows: the keys of those that are `stale`, and whether any
   * connection answered that one of its rows is still subscribed. A check that fails says neither.
   */
  private async checkSubscribers(
    entries: Array<[string, SubscriberRow]>,
    timeoutMs: number,
  ): Promise<{ stale: Array<string>; connected: boolean }> {
    const stale: Array<string> = [];
    let connected = false;
    await fanOutToConnections(
      this.env,
      entries,
      '/check',
      (subscriptions) => ({ subscriptions }) satisfies StaleCheckRequest,
      timeoutMs,
      async (response, items) => {
        const gone = await staleKeys(response, items);
        stale.push(...gone);
        connected ||= response?.ok === true && gone.length < items.length;
        return false;
      },
    );
    return { stale, connected };
  }

  private async loadParts(streamId: string, topicKey: string): Promise<{ count: number }> {
    if (!this.parts) {
      const count = await this.state.storage.get<number>(partsKey(streamId, topicKey));
      this.parts ??= { count: count ?? 1 };
    }
    return this.parts;
  }

  private rows(topic: { streamId: string; topicKey: string }): Promise<Map<string, SubscriberRow>> {
    return this.state.storage.list<SubscriberRow>({
      prefix: subscriberPrefix(topic.streamId, topic.topicKey),
    });
  }

  private toPart(
    path: string,
    message: { streamId: string; topicKey: string },
    part: number,
  ): Promise<Response> {
    return topicStub(this.env, message.streamId, message.topicKey, part).fetch(internalUrl(path), {
      method: 'POST',
      body: JSON.stringify({ ...message, part }),
    });
  }

  private partState(part: number): PartState {
    let state = this.partStates.get(part);
    if (!state) {
      state = {
        full: false,
        idBytes: LONGEST_ENCODED_ID_BYTES,
        placedIdBytes: 0,
        pending: new Set(),
      };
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

/**
 * The relay, with the live client it subscribes through, loads only once a topic relays, so a
 * stream without `relay` doesn't load it, and the build splits it out of the Worker's entry.
 */
function loadRelay(): Promise<typeof import('./server-relay.ts')> {
  return import('./server-relay.ts');
}

/** Whether the other app refused the relay less than `ms` ago. */
function refusedWithin(stored: RelaySource | undefined, ms: number): boolean {
  return stored?.refusedAt !== undefined && Date.now() - stored.refusedAt < ms;
}

const RELAY_PREFIX = 'relay:';

function relayKey(streamId: string, topicKey: string): string {
  return `${RELAY_PREFIX}${streamId}:${topicKey}`;
}

function partsKey(streamId: string, topicKey: string): string {
  return `parts:${streamId}:${topicKey}`;
}

/** How many rows remain once `removed` are gone, and the longest id among them. */
function summarize(
  rows: Map<string, SubscriberRow>,
  removed: ReadonlySet<string> = new Set(),
): PartSummary {
  let count = 0;
  let idBytes = 0;
  for (const [key, row] of rows) {
    if (!removed.has(key)) {
      count++;
      idBytes = Math.max(idBytes, encodedIdBytes(row.subscriptionId));
    }
  }
  return { count, idBytes };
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
