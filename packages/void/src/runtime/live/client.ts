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
 * whether a request for it is out, and its promise. Only the functions that take it change it.
 */
type Subscription = {
  readonly id: string;
  readonly topic: string;
  lastEventId?: string;
  readonly onEvent?: (event: LiveClientEvent) => void;
  readonly onStatus?: (status: LiveSubscriptionStatus) => void;
  status: LiveSubscriptionStatus;
  /** The last topic cursor this subscription saw, sent as `resume` when it subscribes again. */
  cursor?: string;
  /** The server accepted it at least once, so a later subscribe is a resume. */
  wasLive: boolean;
  /** The server holds it now, as far as this client knows. */
  held: boolean;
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
  resolve: (result: AcceptedResult) => void;
  reject: (error: unknown) => void;
};

type LiveRevokedEvent = { subscriptionId: string; topic: string; code: LiveControlErrorCode };

const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_RELEASE_HIDDEN_AFTER_MS = 60_000;
/** The server's default `maxOperationsPerControlRequest`. Larger batches are split. */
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
    timer: null as ReturnType<typeof setTimeout> | null,
    retryAt: 0,
    /** Failed opens since the last successful one. */
    attempt: 0,
    /** A reconnect is waiting for the tab to be visible. */
    waitingForVisible: false,
    /** The server lost this connection's subscriptions: the next request restores them. */
    resubscribe: false,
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

  // Subscriptions

  function isCurrent(subscription: Subscription): boolean {
    return !closed && subscriptions.get(subscription.id) === subscription;
  }

  function setStatus(subscription: Subscription, status: LiveSubscriptionStatus): void {
    if (sameStatus(subscription.status, status)) {
      return;
    }
    subscription.status = status;
    emitStatus(subscription);
  }

  function emitStatus(subscription: Subscription): void {
    try {
      subscription.onStatus?.(subscription.status);
    } catch (error) {
      reportError(error);
    }
  }

  function clearRetry(subscription: Subscription): void {
    if (subscription.timer !== null) {
      clearTimeout(subscription.timer);
      subscription.timer = null;
    }
    subscription.retryWhenVisible = false;
  }

  function subscribeEntry(subscription: Subscription): PendingOperation {
    clearRetry(subscription);
    subscription.sending = true;
    return {
      operation: subscribeOperation(subscription),
      resolve: (result) => accepted(subscription, result),
      reject: (error) => failed(subscription, error),
    };
  }

  function sendSubscribe(subscription: Subscription): void {
    queue(subscribeEntry(subscription));
  }

  function accepted(subscription: Subscription, result: AcceptedResult): void {
    subscription.sending = false;
    subscription.held = true;
    if (subscription.ended || !isCurrent(subscription)) {
      // Replaced, aborted or closed while the request was out. Whatever replaced or ended it
      // takes over from here.
      settle(subscription, closed ? closedError() : null);
      return;
    }
    const resumed = subscription.wasLive;
    subscription.wasLive = true;
    subscription.attempt = 0;
    subscription.previous = undefined;
    if (result.cursor !== undefined) {
      subscription.cursor = laterCursor(subscription.cursor, result.cursor);
    }
    setStatus(
      subscription,
      released
        ? { state: 'paused' }
        : { state: 'live', missed: resumed && result.missed !== false },
    );
    settle(subscription, null);
  }

  function failed(subscription: Subscription, cause: unknown): void {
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
    if (!stream.source || stream.timer !== null || stream.waitingForVisible) {
      // The stream itself is down. Reopening it restores every subscription.
      stream.resubscribe = true;
      setStatus(
        subscription,
        stream.waitingForVisible
          ? { state: 'paused' }
          : { state: 'retrying', error, retryAt: stream.retryAt },
      );
      return;
    }
    scheduleRetry(subscription, error);
  }

  function scheduleRetry(subscription: Subscription, error: LiveSubscriptionError): void {
    clearRetry(subscription);
    if (hidden) {
      subscription.retryWhenVisible = true;
      setStatus(subscription, { state: 'paused' });
      return;
    }
    const delay = backoff(subscription.attempt++);
    setStatus(subscription, { state: 'retrying', error, retryAt: Date.now() + delay });
    subscription.timer = setTimeout(() => {
      subscription.timer = null;
      if (isCurrent(subscription) && !subscription.ended && !subscription.removing) {
        sendSubscribe(subscription);
      }
    }, delay);
  }

  /** A permanent refusal: forget the subscription and say why. */
  function refuse(subscription: Subscription, error: LiveSubscriptionError): void {
    clearRetry(subscription);
    subscription.held = false;
    subscription.ended = true;
    if (isCurrent(subscription)) {
      const { previous } = subscription;
      if (previous && previous.held && !previous.ended && !subscription.wasLive) {
        // The server keeps the old subscription when it refuses its replacement.
        subscriptions.set(previous.id, previous);
      } else {
        subscriptions.delete(subscription.id);
      }
    }
    setStatus(subscription, { state: 'refused', error });
    settle(subscription, error);
    queueMicrotask(closeIfIdle);
  }

  /** Drops a subscription for good, rejecting its promise with `reason` if that is still pending. */
  function end(subscription: Subscription, reason: unknown): void {
    clearRetry(subscription);
    subscription.ended = true;
    subscription.held = false;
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
      stream.attempt = 0;
      if (opened) {
        // The browser reconnected this EventSource on its own.
        stream.resubscribe = subscriptions.size > 0;
      } else {
        opened = true;
        stream.rejectOpening = null;
        resolveOpening();
      }
      if (stream.resubscribe) {
        scheduleFlush();
      }
    }
    function onError(event: Event): void {
      reportError(event);
      if (stream.source !== current) {
        return;
      }
      detach();
      stream.source = null;
      stream.opening = null;
      stream.rejectOpening = null;
      if (subscriptions.size > 0) {
        stream.resubscribe = true;
      }
      if (opened) {
        // The server forgets this connection's subscriptions with the stream.
        for (const subscription of subscriptions.values()) {
          subscription.held = false;
          clearRetry(subscription);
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

  function scheduleReconnect(): void {
    if (closed || released || stream.timer !== null) {
      return;
    }
    if (!options.keepOpen && subscriptions.size === 0) {
      return;
    }
    if (hidden) {
      stream.waitingForVisible = true;
      for (const subscription of subscriptions.values()) {
        setStatus(subscription, { state: 'paused' });
      }
      return;
    }
    const delay = backoff(stream.attempt++);
    stream.retryAt = Date.now() + delay;
    const error = new LiveSubscriptionError('CONNECTION_CLOSED', 'live: connection lost.');
    for (const subscription of subscriptions.values()) {
      setStatus(subscription, { state: 'retrying', error, retryAt: stream.retryAt });
    }
    stream.timer = setTimeout(() => {
      stream.timer = null;
      reconnect();
    }, delay);
  }

  function reconnect(): void {
    if (closed || released || (!options.keepOpen && subscriptions.size === 0)) {
      return;
    }
    if (hidden) {
      scheduleReconnect();
      return;
    }
    void openStream().catch(() => {});
  }

  function clearReconnect(): void {
    if (stream.timer !== null) {
      clearTimeout(stream.timer);
      stream.timer = null;
    }
    stream.waitingForVisible = false;
  }

  function closeStream(): void {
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
      if (pendingOperations.length > 0 || (stream.resubscribe && stream.source !== null)) {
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
    try {
      await ensureOpen();
      if (stream.resubscribe) {
        stream.resubscribe = false;
        // Built from the subscriptions that exist now, so an unsubscribe the server acknowledged
        // while the connection reopened isn't undone.
        const queued = new Set(batch.map((entry) => entry.operation.id));
        const restore = [...subscriptions.values()].filter(
          (subscription) => !queued.has(subscription.id) && !subscription.ended,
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
          entry.resolve(item);
        } else {
          entry.reject(new LiveSubscriptionError(item.error.code, item.error.message));
        }
      }
    } catch (error) {
      for (const entry of batch) {
        entry.reject(error);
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
      clearRetry(subscription);
      subscription.held = false;
      setStatus(subscription, { state: 'paused' });
    }
  }

  function onHidden(): void {
    hidden = true;
    hiddenTimer = setTimeout(release, releaseHiddenAfter as number);
    // Retries wait until the tab is visible.
    if (stream.timer !== null) {
      clearTimeout(stream.timer);
      stream.timer = null;
      scheduleReconnect();
    }
    for (const subscription of subscriptions.values()) {
      if (subscription.timer !== null) {
        clearRetry(subscription);
        subscription.retryWhenVisible = true;
        setStatus(subscription, { state: 'paused' });
      }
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
      stream.waitingForVisible = false;
      for (const subscription of subscriptions.values()) {
        setStatus(subscription, { state: 'connecting' });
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
        wasLive: false,
        held: false,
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
        clearRetry(previous);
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
        if (!subscription.held && !subscription.sending) {
          // The server doesn't have it: it's retrying, paused or released.
          end(subscription, null);
          closeIfIdle();
          return;
        }
        subscription.removing = true;
        clearRetry(subscription);
        try {
          await enqueue({ kind: 'unsubscribe', id: subscription.id });
        } catch (error) {
          subscription.removing = false;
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
          const tell = isCurrent(subscription) && (subscription.held || subscription.sending);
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

      emitStatus(subscription);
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
        clearRetry(subscription);
        subscription.ended = true;
        settle(subscription, error);
        // A replaced subscription still waiting for its answer won't get one now.
        if (subscription.previous) {
          settle(subscription.previous, error);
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
