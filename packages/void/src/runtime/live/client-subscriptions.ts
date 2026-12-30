import { reconnectDelay } from '../reconnect.ts';
import type { LiveClientConnection } from './client-connection.ts';
import type {
  LiveClientEvent,
  LiveControlErrorCode,
  LiveControlOperation,
  LiveControlOperationResult,
} from './index.ts';

/**
 * Where a subscription stands. `live` carries `missed`: whether the topic published while this
 * subscription wasn't live, after a reconnect or a hidden tab, or whether a relayed topic can't
 * tell. The first `live` of a topic of this app is `missed` only with `since`: when the topic
 * published after that time, or can't tell. A relayed topic can also be `missed` the first time
 * without `since`, because its relay opens after its first subscriber.
 */
export type LiveSubscriptionStatus =
  | { state: 'connecting' }
  | { state: 'live'; missed: boolean }
  | { state: 'paused' }
  | { state: 'retrying'; error: LiveSubscriptionError; retryAt: number }
  | { state: 'refused'; error: LiveSubscriptionError };

const RETRYABLE_CODES: ReadonlySet<LiveControlErrorCode> = new Set([
  'TOPIC_FULL',
  'INTERNAL_ERROR',
  'CONNECTION_NOT_FOUND',
  'CONNECTION_CLOSED',
]);

/** Why the server refused a subscription. `retryable` refusals are retried with backoff. */
export class LiveSubscriptionError extends Error {
  readonly code: LiveControlErrorCode;
  readonly retryable: boolean;

  constructor(code: LiveControlErrorCode, message: string) {
    super(message);
    this.name = 'LiveSubscriptionError';
    this.code = code;
    this.retryable = RETRYABLE_CODES.has(code);
  }
}

export type LiveSubscribeOptions<Data = unknown> = {
  id: string;
  topic: string;
  lastEventId?: string | undefined;
  /**
   * When the server read the data this subscription keeps up to date: `Date.now()` on the server,
   * before the first read. The first `live` then has `missed: true` when the topic published after
   * that, or can't tell.
   */
  since?: number | undefined;
  onEvent?: ((event: LiveClientEvent<Data>) => void) | undefined;
  /** Called on every status change, starting with `connecting`. */
  onStatus?: ((status: LiveSubscriptionStatus) => void) | undefined;
  /** Aborting removes the subscription, even while it retries. */
  signal?: AbortSignal | undefined;
};

/**
 * Sends one control request for the open stream and returns its results, or throws if it failed as
 * a whole. With `stream`, the server refuses the request once that stream's `generation` closes,
 * and `signal` aborts then, since the answer no longer matters.
 */
export type SendLiveControl = (
  operations: Array<LiveControlOperation>,
  stream: { generation: number; signal: AbortSignal } | undefined,
) => Promise<Array<LiveControlOperationResult>>;

type Settle = { resolve: () => void; reject: (error: unknown) => void };

/** One `subscribe()` call. */
type LiveSubscription = {
  readonly id: string;
  readonly topic: string;
  lastEventId?: string;
  /** Sent until the subscription has been live once. `resume` takes over then. */
  readonly since?: number;
  readonly onEvent?: (event: LiveClientEvent) => void;
  readonly onStatus?: (status: LiveSubscriptionStatus) => void;
  /** The last topic cursor it saw, sent as `resume` once it has been live. */
  cursor?: string;
  wasLive: boolean;
  missed: boolean;
  /** A `missed` event arrived before the answer to its subscribe. */
  missedEarly: boolean;
  /** A retryable refusal it hasn't recovered from. */
  error?: LiveSubscriptionError;
  /** The status `onStatus` last received. */
  reported: LiveSubscriptionStatus | null;
  /** The `subscribe()` promise, until it settles. */
  settle: Settle | null;
  /** Only the handle we directly replaced can cancel a retry before our first placement. */
  readonly handle: symbol;
  previousHandle?: symbol;
  detachAbort?: () => void;
  /** The `unsubscribe()` promise, while the server still holds it. */
  removal: (Settle & { promise: Promise<void> }) | null;
};

type ControlEntry = { operation: LiveControlOperation; subscription: LiveSubscription };

/** The data of a `revoked` or `missed` event. */
type LiveSubscriptionNotice = { subscriptionId: string; topic: string };

const CONNECTING: LiveSubscriptionStatus = { state: 'connecting' };
const PAUSED: LiveSubscriptionStatus = { state: 'paused' };

/**
 * The subscriptions the app wants, and the ones the server holds on the current connection.
 * Whenever the connection is open, it sends the difference, batched at the stream's limit, one
 * request at a time. A request that names its stream's generation is abandoned as soon as the
 * stream closes, since the server refuses it from then on, so a slow answer never holds back
 * restoring on the next stream. Without a generation (no `ready` yet, or an older server), the
 * server would apply a late request to the next stream, so the next stream waits for its answer.
 */
export class LiveClientSubscriptions {
  /** What the app wants, by id. Subscriptions that wait for a request get their turn in this order. */
  private readonly wanted = new Map<string, LiveSubscription>();
  /** What the server holds on the stream `heldOn` stands for, by id. */
  private readonly held = new Map<string, LiveSubscription>();
  private heldOn: AbortSignal | null = null;
  /** Refused with a retryable code: they wait for the retry timer. */
  private readonly waiting = new Set<LiveSubscription>();
  /** Subscriptions with an `unsubscribe()` waiting for the server. */
  private readonly removing = new Set<LiveSubscription>();
  /** The subscribes in the request that's out. */
  private readonly sending = new Set<LiveSubscription>();
  /** One timer for every subscription in `waiting`. */
  private retry: { at: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  private retryAttempt = 0;
  /** The last request left out retries that were due, so the next one starts with them. */
  private retriesFirst = false;
  private syncing = false;
  private updating = false;
  private dirty = false;
  private started = false;
  private closed = false;

  constructor(
    private readonly connection: LiveClientConnection,
    private readonly send: SendLiveControl,
    private readonly options: {
      retryDelay: number;
      keepOpen: boolean;
      onError: (error: unknown) => void;
    },
  ) {}

  subscribe(options: LiveSubscribeOptions): Promise<() => Promise<void>> {
    if (this.closed) {
      return Promise.reject(closedError());
    }
    const { signal } = options;
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    const previous = this.wanted.get(options.id);
    const subscription: LiveSubscription = {
      id: options.id,
      topic: options.topic,
      lastEventId: options.lastEventId,
      since: options.since,
      onEvent: options.onEvent,
      onStatus: options.onStatus,
      wasLive: false,
      missed: false,
      missedEarly: false,
      reported: null,
      settle: null,
      handle: Symbol(),
      previousHandle: previous?.removal ? undefined : previous?.handle,
      removal: null,
    };
    const unsubscribe = () => this.remove(subscription);
    const promise = new Promise<() => Promise<void>>((resolve, reject) => {
      subscription.settle = { resolve: () => resolve(unsubscribe), reject };
    });
    if (signal) {
      const onAbort = () => this.abort(subscription, signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      subscription.detachAbort = () => signal.removeEventListener('abort', onAbort);
    }

    this.wanted.set(subscription.id, subscription);
    if (previous) {
      if (previous.error || this.sending.has(previous) || this.held.get(previous.id) === previous) {
        // The previous one had its turn. Otherwise this one takes its place.
        this.moveToBack(subscription);
      }
      this.waiting.delete(previous);
      if (!this.sending.has(previous)) {
        // Nothing will answer it now. The server replaces it in place when the new one arrives.
        this.takePending(previous)?.reject(new Error('live: subscription was replaced.'));
      }
    }
    this.started = true;
    this.update();
    return promise;
  }

  receive(data: string): void {
    const event = this.parse<LiveClientEvent>(data);
    const subscription = event && this.wanted.get(event.subscriptionId);
    if (!subscription || subscription.topic !== event.topic) {
      return;
    }
    if (event.eventId) {
      subscription.lastEventId = event.eventId;
    }
    if (event.cursor) {
      subscription.cursor = event.cursor;
    }
    subscription.onEvent?.(event);
  }

  revoked(data: string): void {
    const event = this.parse<LiveSubscriptionNotice>(data);
    const subscription = event && this.wanted.get(event.subscriptionId);
    if (subscription && subscription.topic === event.topic) {
      if (this.held.get(subscription.id) === subscription) {
        this.held.delete(subscription.id);
      }
      this.refuse(
        subscription,
        new LiveSubscriptionError('REVOKED', 'live: access to this topic was revoked.'),
      );
      this.update();
    }
  }

  /**
   * A relayed topic can't tell what this subscription missed while its relay opened or
   * reconnected. It reports `live` with `missed: true` again, even if it already did, so the app
   * refetches. Before its subscribe is answered, that waits for the answer.
   */
  missed(data: string): void {
    const event = this.parse<LiveSubscriptionNotice>(data);
    const subscription = event && this.wanted.get(event.subscriptionId);
    if (!subscription || subscription.topic !== event.topic) {
      return;
    }
    if (this.held.get(subscription.id) !== subscription) {
      subscription.missedEarly = true;
      return;
    }
    subscription.missed = true;
    subscription.reported = null;
    this.update();
  }

  close(): void {
    const error = closedError();
    this.closed = true;
    for (const subscription of [...this.wanted.values(), ...this.sending]) {
      this.takePending(subscription)?.reject(error);
    }
    for (const subscription of this.removing) {
      subscription.removal?.reject(error);
      subscription.removal = null;
    }
    this.wanted.clear();
    this.held.clear();
    this.waiting.clear();
    this.removing.clear();
    this.clearRetry();
    this.connection.close();
  }

  /** Brings everything up to date after any change: what's held, timers, the stream, statuses. */
  update(): void {
    if (this.updating) {
      this.dirty = true;
      return;
    }
    this.updating = true;
    try {
      do {
        this.dirty = false;
        this.step();
      } while (this.dirty);
    } finally {
      this.updating = false;
    }
    void this.sync();
  }

  private step(): void {
    const { connection } = this;
    if (connection.signal !== this.heldOn) {
      // The server forgot this connection's subscriptions with its stream.
      this.heldOn = connection.signal;
      this.held.clear();
    }
    for (const subscription of this.removing) {
      const holder = this.held.get(subscription.id);
      // Removing a replacement also waits for the server to drop the one it replaced.
      const held =
        holder === subscription ||
        (holder !== undefined && this.wanted.get(subscription.id) === subscription);
      if (!held && !this.sending.has(subscription)) {
        this.removing.delete(subscription);
        if (this.wanted.get(subscription.id) === subscription) {
          this.wanted.delete(subscription.id);
          subscription.detachAbort?.();
        }
        subscription.removal?.resolve();
        subscription.removal = null;
      }
    }
    this.updateRetry();
    connection.want(
      !this.closed &&
        (this.wanted.size > 0 ||
          this.held.size > 0 ||
          this.sending.size > 0 ||
          (this.options.keepOpen && this.started)),
    );
    for (const subscription of this.wanted.values()) {
      this.report(subscription, this.statusOf(subscription));
    }
  }

  private statusOf(subscription: LiveSubscription): LiveSubscriptionStatus {
    const { connection } = this;
    if (connection.state === 'paused') {
      return PAUSED;
    }
    if (this.held.get(subscription.id) === subscription) {
      return { state: 'live', missed: subscription.missed };
    }
    if (subscription.error && connection.hidden) {
      return PAUSED;
    }
    if (this.waiting.has(subscription) && subscription.error && this.retry) {
      return { state: 'retrying', error: subscription.error, retryAt: this.retry.at };
    }
    if (connection.retry) {
      const error = toSubscriptionError(connection.retry.error);
      return { state: 'retrying', error, retryAt: connection.retry.at };
    }
    return CONNECTING;
  }

  private moveToBack(subscription: LiveSubscription): void {
    this.wanted.delete(subscription.id);
    this.wanted.set(subscription.id, subscription);
  }

  /**
   * What the next request changes: unsubscribes first, so they free room for subscribes. A
   * replacement on the same topic keeps the old subscription until the server places the new one.
   * One on another topic that's waiting to retry releases the old one, since holding it could keep
   * the room another replacement waits for, such as two subscriptions swapping full topics.
   *
   * A request takes as long as its slowest topic check, and only one is out at a time. New
   * subscriptions therefore go without the retries that are due, but only once in a row: the next
   * request starts with those retries, and new subscriptions take the room that's left.
   */
  private nextOperations(): Array<ControlEntry> {
    const entries: Array<ControlEntry> = [];
    for (const [id, subscription] of this.held) {
      const wanted = this.wanted.get(id);
      if (
        !wanted ||
        this.removing.has(wanted) ||
        (wanted.error !== undefined && wanted.topic !== subscription.topic)
      ) {
        entries.push({ operation: { kind: 'unsubscribe', id }, subscription });
      }
    }
    const room = this.connection.maxOperations - entries.length;
    if (room <= 0) {
      return entries.slice(0, this.connection.maxOperations);
    }
    const added: Array<LiveSubscription> = [];
    const retries: Array<LiveSubscription> = [];
    for (const subscription of this.wanted.values()) {
      if (
        this.held.get(subscription.id) !== subscription &&
        !this.waiting.has(subscription) &&
        !this.removing.has(subscription)
      ) {
        if (!subscription.error) {
          added.push(subscription);
        } else if (!this.connection.hidden) {
          // The tab can become hidden after the timer fires but before this retry gets a turn.
          retries.push(subscription);
        }
      }
    }
    const leaveOutRetries = added.length > 0 && retries.length > 0 && !this.retriesFirst;
    this.retriesFirst = leaveOutRetries;
    const next = leaveOutRetries ? added : [...retries, ...added];
    for (const subscription of next.slice(0, room)) {
      entries.push({ operation: subscribeOperation(subscription), subscription });
    }
    return entries;
  }

  private async sync(): Promise<void> {
    if (this.syncing) {
      return;
    }
    this.syncing = true;
    try {
      while (this.connection.state === 'open' && !this.closed) {
        const { generation, signal } = this.connection;
        const batch = this.nextOperations();
        if (batch.length === 0) {
          this.connection.healthy();
          return;
        }
        for (const entry of batch) {
          if (entry.operation.kind === 'subscribe') {
            this.sending.add(entry.subscription);
          }
        }
        const stream = generation === undefined ? undefined : { generation, signal };
        const answer = this.send(
          batch.map((entry) => entry.operation),
          stream,
        ).then(
          (results) => ({ results }),
          (error: unknown) => ({ error: toSubscriptionError(error) }),
        );
        const outcome = await (stream ? unlessAborted(answer, signal) : answer);
        this.sending.clear();
        if (outcome === null || signal.aborted) {
          this.abandoned(batch);
        } else if ('results' in outcome) {
          this.answered(batch, outcome.results);
        } else {
          this.failed(batch, outcome.error);
        }
        this.update();
      }
    } finally {
      this.syncing = false;
    }
  }

  private answered(batch: Array<ControlEntry>, results: Array<LiveControlOperationResult>): void {
    const remaining = [...results];
    for (const { operation, subscription } of batch) {
      const index = remaining.findIndex(
        (item) => item.id === operation.id && item.kind === operation.kind,
      );
      const result = index === -1 ? undefined : remaining.splice(index, 1)[0];
      if (operation.kind === 'unsubscribe') {
        if (result?.ok && this.held.get(operation.id) === subscription) {
          this.held.delete(operation.id);
        }
        continue;
      }
      const isWanted = this.wanted.get(subscription.id) === subscription;
      if (result?.ok) {
        this.held.set(subscription.id, subscription);
        // An older server doesn't know `since` and leaves `missed` out, so the client can't tell.
        const asked = subscription.wasLive || subscription.since !== undefined;
        subscription.missed = subscription.missedEarly || (asked && result.missed !== false);
        subscription.missedEarly = false;
        subscription.wasLive = true;
        subscription.error = undefined;
        if (result.cursor !== undefined) {
          subscription.cursor = laterCursor(subscription.cursor, result.cursor);
        }
        subscription.previousHandle = undefined;
        this.takePending(subscription)?.resolve();
        continue;
      }
      const error = result
        ? new LiveSubscriptionError(result.error.code, result.error.message)
        : new LiveSubscriptionError(
            'INTERNAL_ERROR',
            `live: missing control result for ${operation.id}.`,
          );
      if (!isWanted) {
        this.takePending(subscription)?.reject(error);
      } else if (error.retryable) {
        subscription.error = error;
        this.waiting.add(subscription);
        this.moveToBack(subscription);
      } else {
        this.refuse(subscription, error);
      }
    }
  }

  /** The request failed as a whole, so the server's view is unknown. A new stream resets it. */
  private failed(batch: Array<ControlEntry>, error: LiveSubscriptionError): void {
    // A forwarding route can have a smaller body or operation limit than the owner.
    if (error.code === 'PAYLOAD_TOO_LARGE' && batch.length > 1) {
      this.connection.maxOperations = Math.min(
        this.connection.maxOperations,
        Math.floor(batch.length / 2),
      );
    }
    // The stream's limit dropped below this request while it was out (a `ready` after the
    // fallback). The server applied none of it, so the next pass sends it again within the limit.
    const resend = batch.length > this.connection.maxOperations;
    for (const { operation, subscription } of batch) {
      if (operation.kind === 'unsubscribe') {
        if (!resend && subscription.removal && this.wanted.get(subscription.id) === subscription) {
          // It stays wanted, so the new stream restores it.
          this.removing.delete(subscription);
          subscription.removal.reject(error);
          subscription.removal = null;
        }
      } else if (this.wanted.get(subscription.id) !== subscription) {
        this.takePending(subscription)?.reject(error);
      } else if (!resend && !error.retryable) {
        this.refuse(subscription, error);
      }
    }
    if (!resend) {
      this.connection.drop(error);
    }
  }

  /**
   * The request's stream closed before its answer, and the server forgot everything it held with
   * it. Subscriptions still wanted go out again on the next stream, and unsubscribes are done.
   */
  private abandoned(batch: Array<ControlEntry>): void {
    for (const { operation, subscription } of batch) {
      if (operation.kind === 'subscribe' && this.wanted.get(subscription.id) !== subscription) {
        this.takePending(subscription)?.reject(
          new LiveSubscriptionError('CONNECTION_CLOSED', 'live: connection lost.'),
        );
      }
    }
  }

  /**
   * Removes the subscription the handle belongs to. A replacement that's waiting to retry has no
   * handle of its own yet, so the old handle removes it and whatever the server holds for the id.
   * One still on its first request is left alone: switching without a gap subscribes the
   * replacement first and then unsubscribes the old handle. Once placed, the old handle does
   * nothing.
   */
  private remove(owner: LiveSubscription): Promise<void> {
    // Share an actual removal, even if a replacement arrived while it was in flight.
    if (owner.removal) {
      return owner.removal.promise;
    }
    const subscription = this.wanted.get(owner.id);
    if (
      !subscription ||
      (subscription !== owner &&
        (subscription.previousHandle !== owner.handle || subscription.error === undefined))
    ) {
      return Promise.resolve();
    }
    if (subscription.removal) {
      return subscription.removal.promise;
    }
    this.takePending(subscription)?.reject(
      new Error('live: subscription was unsubscribed before it was placed.'),
    );
    let removal!: Settle;
    const promise = new Promise<void>((resolve, reject) => {
      removal = { resolve, reject };
    });
    subscription.removal = { ...removal, promise };
    this.removing.add(subscription);
    this.waiting.delete(subscription);
    this.update();
    return promise;
  }

  /** Removes it at once. If the server holds it, the next request unsubscribes it. */
  private abort(subscription: LiveSubscription, reason: unknown): void {
    if (this.wanted.get(subscription.id) === subscription) {
      this.wanted.delete(subscription.id);
      this.waiting.delete(subscription);
    }
    this.takePending(subscription)?.reject(reason);
    this.update();
  }

  /** A permanent refusal. If it replaced a subscription the server kept, that one is unsubscribed. */
  private refuse(subscription: LiveSubscription, error: LiveSubscriptionError): void {
    this.wanted.delete(subscription.id);
    this.waiting.delete(subscription);
    this.report(subscription, { state: 'refused', error });
    this.takePending(subscription)?.reject(error);
  }

  /** Arms the one retry timer while subscriptions wait for it, or waits for the tab. */
  private updateRetry(): void {
    if (![...this.wanted.values()].some((subscription) => subscription.error)) {
      this.retryAttempt = 0;
    }
    if (this.waiting.size === 0) {
      this.clearRetry();
    } else if (this.connection.hidden) {
      if (this.retry?.timer) {
        clearTimeout(this.retry.timer);
        this.retry.timer = null;
      }
      this.retry ??= { at: 0, timer: null };
    } else if (!this.retry?.timer) {
      if (this.retry) {
        // The timer fired, or was paused, while the tab was hidden.
        this.retryNow();
        return;
      }
      const delay = reconnectDelay(this.options.retryDelay, this.retryAttempt);
      this.retryAttempt += 1;
      this.retry = { at: Date.now() + delay, timer: setTimeout(() => this.retryNow(), delay) };
    }
  }

  private retryNow(): void {
    this.clearRetry();
    this.waiting.clear();
    this.update();
  }

  private clearRetry(): void {
    if (this.retry?.timer) {
      clearTimeout(this.retry.timer);
    }
    this.retry = null;
  }

  private report(subscription: LiveSubscription, status: LiveSubscriptionStatus): void {
    if (subscription.reported && sameStatus(subscription.reported, status)) {
      return;
    }
    subscription.reported = status;
    try {
      subscription.onStatus?.(status);
    } catch (error) {
      this.options.onError(error);
    }
  }

  /** A superseded request still needs its signal until its answer settles the promise. */
  private takePending(subscription: LiveSubscription): Settle | null {
    if (this.closed || this.wanted.get(subscription.id) !== subscription) {
      subscription.detachAbort?.();
    }
    const pending = subscription.settle;
    subscription.settle = null;
    return pending;
  }

  private parse<Parsed>(data: string): Parsed | undefined {
    try {
      return JSON.parse(data) as Parsed;
    } catch (error) {
      this.options.onError(error);
      return undefined;
    }
  }
}

function sameStatus(current: LiveSubscriptionStatus, next: LiveSubscriptionStatus): boolean {
  switch (next.state) {
    case 'connecting':
    case 'paused':
      return current.state === next.state;
    case 'live':
      return current.state === 'live' && current.missed === next.missed;
    case 'retrying':
      return (
        current.state === 'retrying' &&
        current.retryAt === next.retryAt &&
        current.error.code === next.error.code
      );
    case 'refused':
      return false;
  }
}

/** Settles with the answer, or with `null` once `signal` aborts, whichever comes first. */
function unlessAborted<Answer>(
  answer: Promise<Answer>,
  signal: AbortSignal,
): Promise<Answer | null> {
  return new Promise((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    void answer.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    });
  });
}

function closedError(): Error {
  return new Error('live: stream is closed.');
}

function toSubscriptionError(error: unknown): LiveSubscriptionError {
  if (error instanceof LiveSubscriptionError) {
    return error;
  }
  // A dropped stream, a network failure or a response the client couldn't read.
  return new LiveSubscriptionError(
    'CONNECTION_CLOSED',
    error instanceof Error ? error.message : String(error),
  );
}

/**
 * An event published right after the server placed the subscription can arrive before the answer,
 * with a newer cursor than the answer's. Keep the newer one; a new epoch always wins.
 */
function laterCursor(seen: string | undefined, answered: string): string {
  if (seen === undefined) {
    return answered;
  }
  const [seenEpoch, seenSeq] = seen.split(':');
  const [epoch, seq] = answered.split(':');
  return seenEpoch === epoch && Number(seenSeq) > Number(seq) ? seen : answered;
}

function subscribeOperation(subscription: LiveSubscription): LiveControlOperation {
  return {
    kind: 'subscribe',
    id: subscription.id,
    topic: subscription.topic,
    ...(subscription.lastEventId !== undefined && { lastEventId: subscription.lastEventId }),
    ...(subscription.wasLive
      ? subscription.cursor !== undefined && { resume: subscription.cursor }
      : subscription.since !== undefined && { since: subscription.since }),
  };
}
