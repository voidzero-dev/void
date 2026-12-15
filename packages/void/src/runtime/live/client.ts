import type { RequestUrl } from '../routing/route-url.ts';
import type {
  LiveClientEvent,
  LiveControlErrorCode,
  LiveControlOperation,
  LiveControlOperationResult,
  LiveControlResponse,
} from './index.ts';

/**
 * Where a subscription stands. `live` carries `missed`: whether the topic published while this
 * subscription wasn't live, after a reconnect or a hidden tab. It's always false the first time.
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
  lastEventId?: string;
  onEvent?: (event: LiveClientEvent<Data>) => void;
  /** Called on every status change, starting with `connecting`. */
  onStatus?: (status: LiveSubscriptionStatus) => void;
  /** Aborting removes the subscription, even while it retries. */
  signal?: AbortSignal;
};

export type ConnectLiveStreamOptions = {
  withCredentials?: boolean;
  fetch?: typeof fetch;
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  eventSource?: EventSourceConstructor;
  keepOpen?: boolean;
  /**
   * The first delay, in milliseconds, before reconnecting or retrying a subscription. Each
   * failure in a row doubles it, up to 30 seconds, varied by up to 20%. Default `1000`.
   */
  retryDelay?: number;
  onError?: (error: Event | Error) => void;
  /**
   * Milliseconds a tab stays hidden before its connection is released, or `false` to keep it.
   * Subscriptions pause and resume when the tab is visible again. Default `60_000`.
   */
  releaseHiddenAfter?: number | false;
};

export type LiveClient = {
  readonly connectionId: string;
  subscribe<Data = unknown>(options: LiveSubscribeOptions<Data>): Promise<() => Promise<void>>;
  close(): void;
};

type EventSourceLike = {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
};

type EventSourceConstructor = new (
  url: string,
  options?: { withCredentials?: boolean },
) => EventSourceLike;

type AcceptedResult = Extract<LiveControlOperationResult, { ok: true }>;

/**
 * Everything the client knows about one `subscribe()` call: its status, its one retry timer,
 * whether a request for it is out, and its promise. Only the transition functions under
 * "Subscriptions" write its lifecycle fields.
 */
type Subscription = {
  readonly id: string;
  readonly topic: string;
  lastEventId?: string;
  readonly onEvent?: (event: LiveClientEvent) => void;
  readonly onStatus?: (status: LiveSubscriptionStatus) => void;
  status: LiveSubscriptionStatus;
  /**
   * The status `onStatus` last received. Only the current subscription for an id reports, so a
   * replaced one that the server accepts reports `live` only if it's restored.
   */
  reported: LiveSubscriptionStatus | null;
  /** The last topic cursor this subscription saw, sent as `resume` when it subscribes again. */
  cursor?: string;
  /** The server accepted it at least once, so a later subscribe is a resume. */
  wasLive: boolean;
  /**
   * The stream generation the server accepted it on. The server holds it only while that
   * generation is current: a drop or close starts a new one. See `isHeld()`.
   */
  heldOn: number | null;
  /** A subscribe for it is queued or awaiting its answer. */
  sending: boolean;
  /** An unsubscribe for it is queued or awaiting its answer. */
  removing: boolean;
  /** It was refused, aborted, unsubscribed or closed, and never comes back. */
  ended: boolean;
  /** Failed retries in a row, for backoff. */
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** A retry is waiting for the tab to be visible. */
  retryWhenVisible: boolean;
  /** The subscription this one replaced, restored if this one is refused while that one is held. */
  previous?: Subscription;
  settle: { resolve: () => void; reject: (error: unknown) => void } | null;
};

type PendingOperation = {
  operation: LiveControlOperation;
  /** `sentOn` is the stream's generation when the request went out. */
  resolve: (result: AcceptedResult, sentOn: number) => void;
  /** `wholeRequest` is true when the request failed as a whole, not this one operation. */
  reject: (error: unknown, wholeRequest?: boolean) => void;
};

type LiveRevokedEvent = { subscriptionId: string; topic: string; code: LiveControlErrorCode };

const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_RELEASE_HIDDEN_AFTER_MS = 60_000;
/** The lowest `maxOperationsPerControlRequest` a stream accepts. Larger batches are split. */
const MAX_OPERATIONS_PER_REQUEST = 100;

/**
 * Open one `EventSource` to a `defineLiveStream()` route and send subscribe and
 * unsubscribe requests to the same URL.
 *
 * With `routing.typedRoutes`, a string `url` must match one of the app's routes
 * or be an absolute `http://`/`https://` URL. Cast a path built at runtime with
 * `as RouteUrl`.
 */
export function connectLiveStream(
  url: RequestUrl | URL,
  options: ConnectLiveStreamOptions = {},
): LiveClient {
  const EventSourceCtor =
    options.eventSource ?? (globalThis as { EventSource?: EventSourceConstructor }).EventSource;
  if (!EventSourceCtor) {
    throw new Error('live: EventSource is not available in this runtime.');
  }
  const ResolvedEventSource = EventSourceCtor;
  const fetchImpl = options.fetch ?? fetch;
  const connectionId = crypto.randomUUID();
  const retryDelay = options.retryDelay ?? 1000;
  if (!Number.isFinite(retryDelay) || retryDelay < 0) {
    throw new Error('live: retryDelay must be a non-negative finite number.');
  }
  const releaseHiddenAfter = options.releaseHiddenAfter ?? DEFAULT_RELEASE_HIDDEN_AFTER_MS;
  if (
    releaseHiddenAfter !== false &&
    (!Number.isFinite(releaseHiddenAfter) || releaseHiddenAfter < 0)
  ) {
    throw new Error('live: releaseHiddenAfter must be a non-negative finite number or false.');
  }

  /** The current subscription for each id. */
  const subscriptions = new Map<string, Subscription>();
  let closed = false;
  let pendingOperations: Array<PendingOperation> = [];
  let pendingFlush: Promise<void> | null = null;
  let flushChain: Promise<void> = Promise.resolve();

  /** The `EventSource`, its reconnect timer and its backoff. Only the stream functions change it. */
  const stream = {
    source: null as EventSourceLike | null,
    opening: null as Promise<void> | null,
    rejectOpening: null as ((error: Error) => void) | null,
    /** One retry for the whole connection: reopening the stream or restoring its subscriptions. */
    timer: null as ReturnType<typeof setTimeout> | null,
    retryAt: 0,
    /** Why the connection is retrying, reported to subscriptions that wait for it. */
    error: connectionLostError(),
    /** Failures in a row since the last restore succeeded. */
    attempt: 0,
    /** The retry is waiting for the tab to be visible. */
    waitingForVisible: false,
    /** The server lost this connection's subscriptions: the next request restores them. */
    resubscribe: false,
    /**
     * Goes up each time the stream drops. The server forgets a connection's subscriptions with its
     * stream, so an answer to a request sent before then doesn't mean the server holds it now.
     */
    generation: 0,
  };

  const page = releaseHiddenAfter === false ? undefined : globalThis.document;
  let hidden = page?.visibilityState === 'hidden';
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  /** The tab was hidden long enough that the connection was closed. */
  let released = false;

  function backoff(attempt: number): number {
    const base = Math.min(MAX_RETRY_DELAY_MS, Math.max(retryDelay, 1) * 2 ** attempt);
    return base * (0.8 + Math.random() * 0.4);
  }

  function reportError(error: unknown): void {
    if (error instanceof Event || error instanceof Error) {
      options.onError?.(error);
    } else {
      options.onError?.(new Error(String(error)));
    }
  }

  // Subscriptions. The functions in this section are the only writers of a subscription's
  // lifecycle fields, so each change leaves the record whole.

  function isCurrent(subscription: Subscription): boolean {
    return !closed && subscriptions.get(subscription.id) === subscription;
  }

  /** The server holds it: it accepted it over the stream that's open now. */
  function isHeld(subscription: Subscription): boolean {
    return subscription.heldOn === stream.generation;
  }

  function setStatus(subscription: Subscription, status: LiveSubscriptionStatus): void {
    subscription.status = status;
    if (isCurrent(subscription)) {
      report(subscription);
    }
  }

  /** Tells `onStatus` the subscription's status, unless it already has it. */
  function report(subscription: Subscription): void {
    const { status, reported } = subscription;
    if (reported && sameStatus(reported, status)) {
      return;
    }
    subscription.reported = status;
    try {
      subscription.onStatus?.(status);
    } catch (error) {
      reportError(error);
    }
  }

  /** Replaces the subscription's retry with none, one when the tab is visible, or a timer. */
  function setRetry(subscription: Subscription, retry: number | 'visible' | null): void {
    if (subscription.timer !== null) {
      clearTimeout(subscription.timer);
      subscription.timer = null;
    }
    subscription.retryWhenVisible = retry === 'visible';
    if (typeof retry === 'number') {
      subscription.timer = setTimeout(() => {
        subscription.timer = null;
        if (isCurrent(subscription) && !subscription.ended && !subscription.removing) {
          sendSubscribe(subscription);
        }
      }, retry);
    }
  }

  function subscribeEntry(subscription: Subscription): PendingOperation {
    setRetry(subscription, null);
    subscription.sending = true;
    return {
      operation: subscribeOperation(subscription),
      resolve: (result, sentOn) => accepted(subscription, result, sentOn),
      reject: (error, wholeRequest) => failed(subscription, error, wholeRequest === true),
    };
  }

  function sendSubscribe(subscription: Subscription): void {
    queue(subscribeEntry(subscription));
  }

  function accepted(subscription: Subscription, result: AcceptedResult, sentOn: number): void {
    subscription.sending = false;
    if (subscription.ended) {
      // Aborted or closed while the request was out. Whatever ended it takes over from here.
      settle(subscription, closed ? closedError() : null);
      return;
    }
    if (sentOn !== stream.generation) {
      // Accepted by the connection that just dropped. The restore over the new one sends it again,
      // and settles it then. A replaced subscription isn't restored, so it settles now.
      if (isCurrent(subscription)) {
        stream.resubscribe = true;
        reportWaiting(subscription);
      } else {
        settle(subscription, null);
      }
      return;
    }
    const resumed = subscription.wasLive;
    subscription.heldOn = sentOn;
    subscription.wasLive = true;
    subscription.attempt = 0;
    if (result.cursor !== undefined) {
      subscription.cursor = laterCursor(subscription.cursor, result.cursor);
    }
    if (isCurrent(subscription)) {
      subscription.previous = undefined;
    }
    // A replaced subscription keeps this status quietly: it's reported if its replacement is
    // refused and it's restored.
    setStatus(
      subscription,
      released
        ? { state: 'paused' }
        : { state: 'live', missed: resumed && result.missed !== false },
    );
    settle(subscription, null);
  }

  function failed(subscription: Subscription, cause: unknown, wholeRequest: boolean): void {
    subscription.sending = false;
    const error = toSubscriptionError(cause);
    if (subscription.ended || !isCurrent(subscription)) {
      settle(subscription, closed ? closedError() : error);
      return;
    }
    if (!error.retryable) {
      refuse(subscription, error);
      return;
    }
    if (released) {
      setStatus(subscription, { state: 'paused' });
      return;
    }
    if (wholeRequest || !stream.source || stream.timer !== null || stream.waitingForVisible) {
      // The request or the stream failed, not this subscription. One retry for the connection
      // restores every subscription the server doesn't hold.
      stream.resubscribe = true;
      scheduleReconnect(error);
      return;
    }
    scheduleRetry(subscription, error);
  }

  /** Retries one refused operation, such as `TOPIC_FULL`, on the subscription's own backoff. */
  function scheduleRetry(subscription: Subscription, error: LiveSubscriptionError): void {
    if (hidden) {
      setRetry(subscription, 'visible');
      setStatus(subscription, { state: 'paused' });
      return;
    }
    const delay = backoff(subscription.attempt);
    subscription.attempt += 1;
    setRetry(subscription, delay);
    setStatus(subscription, { state: 'retrying', error, retryAt: Date.now() + delay });
  }

  /** The tab is hidden: a waiting retry waits for it to be visible instead. */
  function pauseRetry(subscription: Subscription): void {
    if (subscription.timer !== null) {
      setRetry(subscription, 'visible');
      setStatus(subscription, { state: 'paused' });
    }
  }

  /** The server dropped it with the connection. The restore replaces any retry it had. */
  function lost(subscription: Subscription): void {
    setRetry(subscription, null);
  }

  /** Reports the connection's retry to a subscription waiting for it to restore it. */
  function reportWaiting(subscription: Subscription): void {
    if (stream.waitingForVisible) {
      setStatus(subscription, { state: 'paused' });
    } else if (stream.timer !== null) {
      setStatus(subscription, { state: 'retrying', error: stream.error, retryAt: stream.retryAt });
    }
    // Otherwise the restore is about to go out, and it stays as it is.
  }

  function markRemoving(subscription: Subscription, removing: boolean): void {
    if (removing) {
      setRetry(subscription, null);
    }
    subscription.removing = removing;
  }

  /** A permanent refusal: forget the subscription and say why. */
  function refuse(subscription: Subscription, error: LiveSubscriptionError): void {
    setRetry(subscription, null);
    subscription.heldOn = null;
    subscription.ended = true;
    setStatus(subscription, { state: 'refused', error });
    if (isCurrent(subscription)) {
      const { previous } = subscription;
      if (previous && isHeld(previous) && !previous.ended && !subscription.wasLive) {
        // The server keeps the old subscription when it refuses its replacement.
        subscriptions.set(previous.id, previous);
        report(previous);
      } else {
        subscriptions.delete(subscription.id);
      }
    }
    settle(subscription, error);
    queueMicrotask(closeIfIdle);
  }

  /** Drops a subscription for good, rejecting its promise with `reason` if that is still pending. */
  function end(subscription: Subscription, reason: unknown): void {
    setRetry(subscription, null);
    subscription.ended = true;
    subscription.heldOn = null;
    if (isCurrent(subscription)) {
      subscriptions.delete(subscription.id);
    }
    settle(subscription, reason);
  }

  /** Settles the `subscribe()` promise once: resolved when `error` is null, else rejected. */
  function settle(subscription: Subscription, error: unknown): void {
    const pending = subscription.settle;
    subscription.settle = null;
    if (error === null) {
      pending?.resolve();
    } else {
      pending?.reject(error);
    }
  }

  function onMessage(raw: Event): void {
    let event: LiveClientEvent;
    try {
      event = JSON.parse(String((raw as MessageEvent).data)) as LiveClientEvent;
    } catch (error) {
      reportError(error);
      return;
    }
    const subscription = subscriptions.get(event.subscriptionId);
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

  function onRevoked(raw: Event): void {
    let event: LiveRevokedEvent;
    try {
      event = JSON.parse(String((raw as MessageEvent).data)) as LiveRevokedEvent;
    } catch (error) {
      reportError(error);
      return;
    }
    const subscription = subscriptions.get(event.subscriptionId);
    if (subscription && subscription.topic === event.topic) {
      refuse(
        subscription,
        new LiveSubscriptionError('REVOKED', 'live: access to this topic was revoked.'),
      );
    }
  }

  // The stream

  function streamUrl(): string {
    const resolved = new URL(String(url), globalThis.location?.href);
    resolved.searchParams.set('connectionId', connectionId);
    return resolved.href;
  }

  function ensureOpen(): Promise<void> {
    if (closed) {
      return Promise.reject(closedError());
    }
    if (released) {
      return Promise.reject(releasedError());
    }
    if (stream.opening) {
      return stream.opening;
    }
    // A request doesn't wait for the reconnect timer or for the tab: open now.
    clearReconnect();
    return openStream();
  }

  function openStream(): Promise<void> {
    const current = new ResolvedEventSource(streamUrl(), {
      withCredentials: options.withCredentials,
    });
    let opened = false;
    let resolveOpening!: () => void;
    let rejectOpening!: (error: Error) => void;
    const opening = new Promise<void>((resolve, reject) => {
      resolveOpening = resolve;
      rejectOpening = reject;
    });
    const detach = (): void => {
      current.removeEventListener('open', onOpen);
      current.removeEventListener('error', onError);
      current.removeEventListener('message', onMessage);
      current.removeEventListener('revoked', onRevoked);
      current.close();
    };
    function onOpen(): void {
      if (stream.source !== current) {
        return;
      }
      opened = true;
      stream.rejectOpening = null;
      resolveOpening();
      if (stream.resubscribe) {
        // The backoff resets once the restore succeeds.
        scheduleFlush();
      } else {
        stream.attempt = 0;
      }
    }
    function onError(event: Event): void {
      reportError(event);
      if (stream.source !== current) {
        return;
      }
      // The client reopens the stream itself, so the browser doesn't reconnect behind it.
      detach();
      stream.generation += 1;
      stream.source = null;
      stream.opening = null;
      stream.rejectOpening = null;
      if (subscriptions.size > 0) {
        stream.resubscribe = true;
      }
      if (opened) {
        // The server forgets this connection's subscriptions with the stream. The new generation
        // already marks every one of them, current or replaced, as not held.
        for (const subscription of subscriptions.values()) {
          lost(subscription);
        }
      } else {
        rejectOpening(
          new LiveSubscriptionError('CONNECTION_CLOSED', 'live: stream failed to open.'),
        );
      }
      scheduleReconnect();
    }
    stream.source = current;
    stream.opening = opening;
    stream.rejectOpening = rejectOpening;
    current.addEventListener('open', onOpen);
    current.addEventListener('error', onError);
    current.addEventListener('message', onMessage);
    current.addEventListener('revoked', onRevoked);
    return opening;
  }

  /**
   * Schedules the connection's one retry, unless one is waiting, and reports it to every
   * subscription the server doesn't hold. The retry reopens the stream if it's closed and
   * restores subscriptions.
   */
  function scheduleReconnect(error = connectionLostError()): void {
    if (closed || released) {
      return;
    }
    if (!options.keepOpen && subscriptions.size === 0) {
      return;
    }
    if (stream.timer === null && !stream.waitingForVisible) {
      stream.error = error;
      if (hidden) {
        stream.waitingForVisible = true;
      } else {
        const delay = backoff(stream.attempt);
        stream.attempt += 1;
        stream.retryAt = Date.now() + delay;
        stream.timer = setTimeout(() => {
          stream.timer = null;
          reconnect();
        }, delay);
      }
    }
    for (const subscription of subscriptions.values()) {
      if (!isHeld(subscription) && !subscription.sending) {
        reportWaiting(subscription);
      }
    }
  }

  function reconnect(): void {
    if (closed || released || (!options.keepOpen && subscriptions.size === 0)) {
      return;
    }
    if (hidden) {
      scheduleReconnect();
      return;
    }
    if (stream.source) {
      // Only the request failed: the stream is fine, so restore over it.
      scheduleFlush();
    } else {
      void openStream().catch(() => {});
    }
  }

  function clearReconnect(): void {
    if (stream.timer !== null) {
      clearTimeout(stream.timer);
      stream.timer = null;
    }
    stream.waitingForVisible = false;
  }

  function closeStream(): void {
    stream.generation += 1;
    clearReconnect();
    stream.resubscribe = false;
    stream.attempt = 0;
    stream.source?.close();
    stream.source = null;
    stream.opening = null;
    stream.rejectOpening = null;
  }

  function closeIfIdle(): void {
    if (!options.keepOpen && subscriptions.size === 0) {
      closeStream();
    }
  }

  /** Subscriptions need restoring and no retry is waiting to do it. */
  function restoreDue(): boolean {
    return stream.resubscribe && stream.timer === null && !stream.waitingForVisible;
  }

  // Control requests

  function queue(entry: PendingOperation): void {
    pendingOperations.push(entry);
    scheduleFlush();
  }

  function enqueue(operation: LiveControlOperation): Promise<AcceptedResult> {
    return new Promise((resolve, reject) => {
      queue({ operation, resolve, reject });
    });
  }

  function scheduleFlush(): void {
    if (pendingFlush) {
      return;
    }
    const scheduled = flushChain.then(flush);
    pendingFlush = scheduled;
    flushChain = scheduled.catch(() => {});
    void scheduled.finally(() => {
      if (pendingFlush === scheduled) {
        pendingFlush = null;
      }
      if (pendingOperations.length > 0 || (restoreDue() && stream.source !== null)) {
        scheduleFlush();
      }
    });
  }

  async function flush(): Promise<void> {
    if (subscriptions.size === 0) {
      stream.resubscribe = false;
    }
    let batch = pendingOperations;
    pendingOperations = [];
    if (batch.length === 0 && !stream.resubscribe) {
      return;
    }
    let restoring = false;
    try {
      await ensureOpen();
      if (restoreDue()) {
        stream.resubscribe = false;
        restoring = true;
        // Built from the subscriptions that exist now, so an unsubscribe the server acknowledged
        // while the connection reopened isn't undone.
        const queued = new Set(batch.map((entry) => entry.operation.id));
        const restore = [...subscriptions.values()].filter(
          (subscription) =>
            !queued.has(subscription.id) &&
            !isHeld(subscription) &&
            !subscription.ended &&
            !subscription.removing,
        );
        batch = [...restore.map(subscribeEntry), ...batch];
      }
      if (batch.length > MAX_OPERATIONS_PER_REQUEST) {
        pendingOperations = [...batch.slice(MAX_OPERATIONS_PER_REQUEST), ...pendingOperations];
        batch = batch.slice(0, MAX_OPERATIONS_PER_REQUEST);
      }
      if (batch.length === 0) {
        return;
      }
      // Read before any other await: if the stream drops while headers load, the answer must
      // count for the stream this request was meant for, not the next one.
      const sentOn = stream.generation;
      const headers = new Headers(
        typeof options.headers === 'function' ? await options.headers() : options.headers,
      );
      headers.set('content-type', 'application/json');
      const response = await fetchImpl(String(url), {
        method: 'POST',
        headers,
        credentials: options.withCredentials ? 'include' : 'same-origin',
        body: JSON.stringify({ connectionId, operations: batch.map((entry) => entry.operation) }),
      });
      const result = await response.json<LiveControlResponse>();
      if (!response.ok || !result.accepted) {
        throw result.accepted
          ? new LiveSubscriptionError('INTERNAL_ERROR', response.statusText)
          : new LiveSubscriptionError(result.error.code, result.error.message);
      }
      if (restoring) {
        stream.attempt = 0;
      }
      const remaining = [...result.results];
      for (const entry of batch) {
        const index = remaining.findIndex(
          (item) => item.id === entry.operation.id && item.kind === entry.operation.kind,
        );
        const item = index === -1 ? undefined : remaining.splice(index, 1)[0];
        if (!item) {
          entry.reject(
            new LiveSubscriptionError(
              'INTERNAL_ERROR',
              `live: missing control result for ${entry.operation.id}.`,
            ),
          );
        } else if (item.ok) {
          entry.resolve(item, sentOn);
        } else {
          entry.reject(new LiveSubscriptionError(item.error.code, item.error.message));
        }
      }
    } catch (error) {
      for (const entry of batch) {
        entry.reject(error, true);
      }
    }
  }

  // Hidden tabs

  /** The tab stayed hidden: close the connection. The server drops its subscriptions with it. */
  function release(): void {
    hiddenTimer = null;
    if (closed || released) {
      return;
    }
    released = true;
    stream.rejectOpening?.(releasedError());
    closeStream();
    for (const subscription of subscriptions.values()) {
      lost(subscription);
      setStatus(subscription, { state: 'paused' });
    }
  }

  function onHidden(): void {
    hidden = true;
    hiddenTimer = setTimeout(release, releaseHiddenAfter as number);
    // Retries wait until the tab is visible.
    if (stream.timer !== null) {
      clearReconnect();
      scheduleReconnect(stream.error);
    }
    for (const subscription of subscriptions.values()) {
      pauseRetry(subscription);
    }
  }

  function onVisible(): void {
    hidden = false;
    if (hiddenTimer !== null) {
      clearTimeout(hiddenTimer);
      hiddenTimer = null;
    }
    if (released) {
      released = false;
      if (subscriptions.size === 0 && !options.keepOpen) {
        return;
      }
      for (const subscription of subscriptions.values()) {
        setStatus(subscription, { state: 'connecting' });
      }
      stream.resubscribe = subscriptions.size > 0;
      if (stream.resubscribe) {
        scheduleFlush();
      } else {
        void ensureOpen().catch(reportError);
      }
      return;
    }
    if (stream.waitingForVisible) {
      clearReconnect();
      for (const subscription of subscriptions.values()) {
        if (!isHeld(subscription) && !subscription.sending) {
          setStatus(subscription, { state: 'connecting' });
        }
      }
      reconnect();
    }
    for (const subscription of subscriptions.values()) {
      if (subscription.retryWhenVisible) {
        setStatus(subscription, { state: 'connecting' });
        sendSubscribe(subscription);
      }
    }
  }

  function onVisibilityChange(): void {
    if (closed || !page) {
      return;
    }
    const nowHidden = page.visibilityState === 'hidden';
    if (nowHidden !== hidden) {
      if (nowHidden) {
        onHidden();
      } else {
        onVisible();
      }
    }
  }

  if (page) {
    page.addEventListener('visibilitychange', onVisibilityChange);
    if (hidden) {
      hiddenTimer = setTimeout(release, releaseHiddenAfter as number);
    }
  }

  return {
    connectionId,
    subscribe(subscribeOptions) {
      if (closed) {
        return Promise.reject(closedError());
      }
      const { signal } = subscribeOptions;
      if (signal?.aborted) {
        return Promise.reject(signal.reason);
      }
      const previous = subscriptions.get(subscribeOptions.id);
      const subscription: Subscription = {
        id: subscribeOptions.id,
        topic: subscribeOptions.topic,
        lastEventId: subscribeOptions.lastEventId,
        onEvent: subscribeOptions.onEvent as ((event: LiveClientEvent) => void) | undefined,
        onStatus: subscribeOptions.onStatus,
        status: released ? { state: 'paused' } : { state: 'connecting' },
        reported: null,
        wasLive: false,
        heldOn: null,
        sending: false,
        removing: false,
        ended: false,
        attempt: 0,
        timer: null,
        retryWhenVisible: false,
        previous,
        settle: null,
      };
      if (previous) {
        setRetry(previous, null);
        if (!previous.sending) {
          // Nothing will answer it now, so its promise settles here.
          settle(previous, new Error('live: subscription was replaced.'));
        }
      }
      subscriptions.set(subscription.id, subscription);

      // Calls share one request. The subscription stays until the server acknowledges
      // removing it, so a failed request leaves both sides subscribed and can be retried.
      let unsubscribing: Promise<void> | null = null;
      const unsubscribe = async (): Promise<void> => {
        if (!isCurrent(subscription)) {
          return;
        }
        if (!isHeld(subscription) && !subscription.sending) {
          // The server doesn't have it: it's retrying, paused or released.
          end(subscription, null);
          closeIfIdle();
          return;
        }
        markRemoving(subscription, true);
        try {
          await enqueue({ kind: 'unsubscribe', id: subscription.id });
        } catch (error) {
          markRemoving(subscription, false);
          throw error;
        }
        end(subscription, null);
        closeIfIdle();
      };
      const unsubscribeOnce = (): Promise<void> => {
        unsubscribing ??= unsubscribe().catch((error: unknown) => {
          unsubscribing = null;
          throw error;
        });
        return unsubscribing;
      };

      const promise = new Promise<() => Promise<void>>((resolve, reject) => {
        subscription.settle = { resolve: () => resolve(unsubscribeOnce), reject };
      });

      signal?.addEventListener(
        'abort',
        () => {
          if (subscription.ended) {
            return;
          }
          const tell = isCurrent(subscription) && (isHeld(subscription) || subscription.sending);
          end(subscription, signal.reason);
          if (tell) {
            // The server may hold it. Events for it are ignored from now on.
            enqueue({ kind: 'unsubscribe', id: subscription.id }).then(closeIfIdle, closeIfIdle);
          } else {
            closeIfIdle();
          }
        },
        { once: true },
      );

      report(subscription);
      if (!released) {
        sendSubscribe(subscription);
      }
      return promise;
    },
    close() {
      const error = closedError();
      closed = true;
      page?.removeEventListener('visibilitychange', onVisibilityChange);
      if (hiddenTimer !== null) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
      for (const subscription of subscriptions.values()) {
        end(subscription, error);
        // A replaced subscription still waiting for its answer won't get one now.
        if (subscription.previous) {
          end(subscription.previous, error);
        }
      }
      subscriptions.clear();
      for (const entry of pendingOperations) {
        entry.reject(error);
      }
      pendingOperations = [];
      stream.rejectOpening?.(error);
      closeStream();
    },
  };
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

function connectionLostError(): LiveSubscriptionError {
  return new LiveSubscriptionError('CONNECTION_CLOSED', 'live: connection lost.');
}

function closedError(): Error {
  return new Error('live: stream is closed.');
}

function releasedError(): LiveSubscriptionError {
  return new LiveSubscriptionError(
    'CONNECTION_CLOSED',
    'live: the connection was released while the tab is hidden.',
  );
}

function toSubscriptionError(error: unknown): LiveSubscriptionError {
  if (error instanceof LiveSubscriptionError) {
    return error;
  }
  // A network failure or a response the client couldn't read.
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

function subscribeOperation(subscription: Subscription): LiveControlOperation {
  return {
    kind: 'subscribe',
    id: subscription.id,
    topic: subscription.topic,
    ...(subscription.lastEventId !== undefined && { lastEventId: subscription.lastEventId }),
    ...(subscription.wasLive &&
      subscription.cursor !== undefined && { resume: subscription.cursor }),
  };
}
