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

type Subscription = {
  id: string;
  topic: string;
  lastEventId?: string;
  onEvent?: (event: LiveClientEvent) => void;
  onStatus?: (status: LiveSubscriptionStatus) => void;
  status: LiveSubscriptionStatus;
  /** The last topic cursor this subscription saw, sent as `resume` when it subscribes again. */
  cursor?: string;
  /** The server accepted it at least once, so a later subscribe is a resume. */
  wasLive: boolean;
  attempt: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** Retry when the tab is visible again; retries wait while it's hidden. */
  retryWhenVisible: boolean;
  /** The subscription this one replaced, restored if this one is refused before it was live. */
  previous?: Subscription;
  settle: { resolve: () => void; reject: (error: unknown) => void } | null;
};

type PendingOperation = {
  operation: LiveControlOperation;
  resolve: (result: Extract<LiveControlOperationResult, { ok: true }>) => void;
  reject: (error: unknown) => void;
};

type LiveRevokedEvent = { subscriptionId: string; topic: string; code: LiveControlErrorCode };

const MAX_RETRY_DELAY_MS = 30_000;
const MIN_RETRY_DELAY_MS = 250;
const DEFAULT_RELEASE_HIDDEN_AFTER_MS = 60_000;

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
  const subscriptions = new Map<string, Subscription>();
  const subscriptionVersions = new Map<string, number>();
  const previousVersions = new WeakMap<Subscription, number>();
  let source: EventSourceLike | null = null;
  let openPromise: Promise<void> | null = null;
  let rejectOpen: ((error: Error) => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let resubscribeOnNextOpen = false;
  let resubscribeWithNextFlush = false;
  let closed = false;
  let pendingOperations: Array<PendingOperation> = [];
  let pendingFlush: Promise<void> | null = null;
  let flushChain: Promise<void> = Promise.resolve();
  let nextSubscriptionVersion = 0;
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
  const visibility = releaseHiddenAfter === false ? undefined : globalThis.document;
  let hidden = visibility?.visibilityState === 'hidden';
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  /** The tab was hidden long enough that the connection was closed. */
  let released = false;

  function streamUrl(): string {
    const resolved = new URL(String(url), globalThis.location?.href);
    resolved.searchParams.set('connectionId', connectionId);
    return resolved.href;
  }

  function ensureOpen(): Promise<void> {
    if (closed) {
      return Promise.reject(new Error('live: stream is closed.'));
    }
    if (released) {
      return Promise.reject(releasedError());
    }
    const shouldResubscribe = resubscribeOnNextOpen;
    if (reconnectTimer !== null && reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (openPromise) {
      return openPromise;
    }
    resubscribeOnNextOpen = false;
    if (shouldResubscribe) {
      resubscribeWithNextFlush = true;
    }
    return openSource(false);
  }

  function openSource(resubscribeOnOpen: boolean): Promise<void> {
    const current = new ResolvedEventSource(streamUrl(), {
      withCredentials: options.withCredentials,
    });
    source = current;
    let opened = false;
    openPromise = new Promise<void>((resolve, reject) => {
      rejectOpen = reject;
      const onOpen = (): void => {
        if (source !== current) {
          return;
        }
        if (!opened) {
          opened = true;
          rejectOpen = null;
          resolve();
          if (resubscribeOnOpen) {
            resubscribeAll();
          }
          return;
        }
        resubscribeAll();
      };
      const onError = (event: Event): void => {
        reportError(event);
        if (source !== current) {
          return;
        }
        if (!opened) {
          current.removeEventListener('open', onOpen);
          current.removeEventListener('error', onError);
          current.removeEventListener('message', onMessage);
          current.removeEventListener('revoked', onRevoked);
          current.close();
          source = null;
          openPromise = null;
          rejectOpen = null;
          reject(new LiveSubscriptionError('CONNECTION_CLOSED', 'live: stream failed to open.'));
          if (resubscribeOnOpen) {
            scheduleReconnectTimer();
          }
          return;
        }
        scheduleReconnect(current);
      };
      current.addEventListener('open', onOpen);
      current.addEventListener('error', onError);
      current.addEventListener('message', onMessage);
      current.addEventListener('revoked', onRevoked);
    });
    return openPromise;
  }

  function scheduleReconnect(current: EventSourceLike): void {
    if (closed || (reconnectTimer !== null && reconnectTimer !== undefined)) {
      return;
    }
    current.close();
    if (source === current) {
      source = null;
      openPromise = null;
    }
    if (!options.keepOpen && subscriptions.size === 0) {
      return;
    }
    scheduleReconnectTimer();
  }

  function scheduleReconnectTimer(): void {
    if (
      closed ||
      released ||
      (reconnectTimer !== null && reconnectTimer !== undefined) ||
      (!options.keepOpen && subscriptions.size === 0)
    ) {
      return;
    }
    resubscribeOnNextOpen = true;
    const error = new LiveSubscriptionError('CONNECTION_CLOSED', 'live: connection lost.');
    for (const subscription of subscriptions.values()) {
      clearRetry(subscription);
      setStatus(subscription, { state: 'retrying', error, retryAt: Date.now() + retryDelay });
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      resubscribeOnNextOpen = false;
      if (closed || released || (!options.keepOpen && subscriptions.size === 0)) {
        return;
      }
      void openSource(true).catch((error: unknown) => {
        if (!closed) {
          reportError(error);
        }
      });
    }, retryDelay);
  }

  function reportError(error: Event | Error | unknown): void {
    if (error instanceof Event || error instanceof Error) {
      options.onError?.(error);
    } else {
      options.onError?.(new Error(String(error)));
    }
  }

  function onMessage(raw: Event): void {
    const message = raw as MessageEvent;
    let event: LiveClientEvent;
    try {
      event = JSON.parse(String(message.data)) as LiveClientEvent;
    } catch (error) {
      reportError(error);
      return;
    }
    const subscription = subscriptions.get(event.subscriptionId);
    if (!subscription) {
      return;
    }
    if (subscription.topic !== event.topic) {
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
    if (!subscription || subscription.topic !== event.topic) {
      return;
    }
    refuse(
      subscription,
      new LiveSubscriptionError('REVOKED', 'live: access to this topic was revoked.'),
    );
  }

  function setStatus(subscription: Subscription, status: LiveSubscriptionStatus): void {
    subscription.status = status;
    try {
      subscription.onStatus?.(status);
    } catch (error) {
      reportError(error);
    }
  }

  function isCurrent(subscription: Subscription): boolean {
    return !closed && subscriptions.get(subscription.id) === subscription;
  }

  function clearRetry(subscription: Subscription): void {
    if (subscription.retryTimer !== null) {
      clearTimeout(subscription.retryTimer);
      subscription.retryTimer = null;
    }
    subscription.retryWhenVisible = false;
  }

  /** Sends a subscribe for `subscription` and moves its status on the result. */
  function sendSubscribe(subscription: Subscription): void {
    clearRetry(subscription);
    enqueue(subscribeOperation(subscription)).then(
      (result) => accepted(subscription, result),
      (error: unknown) => failed(subscription, error),
    );
  }

  function accepted(
    subscription: Subscription,
    result: Extract<LiveControlOperationResult, { ok: true }>,
  ): void {
    if (!isCurrent(subscription)) {
      subscription.settle?.resolve();
      subscription.settle = null;
      return;
    }
    const resumed = subscription.wasLive;
    subscription.wasLive = true;
    subscription.attempt = 0;
    subscription.previous = undefined;
    if (result.cursor !== undefined) {
      subscription.cursor = laterCursor(subscription.cursor, result.cursor);
    }
    if (released) {
      setStatus(subscription, { state: 'paused' });
    } else {
      setStatus(subscription, { state: 'live', missed: resumed && result.missed !== false });
    }
    subscription.settle?.resolve();
    subscription.settle = null;
  }

  function failed(subscription: Subscription, cause: unknown): void {
    const error = toSubscriptionError(cause);
    if (!isCurrent(subscription)) {
      subscription.settle?.reject(closed ? cause : error);
      subscription.settle = null;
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
    const delay =
      Math.min(
        MAX_RETRY_DELAY_MS,
        Math.max(retryDelay, MIN_RETRY_DELAY_MS) * 2 ** subscription.attempt,
      ) *
      (0.8 + Math.random() * 0.4);
    subscription.attempt++;
    setStatus(subscription, { state: 'retrying', error, retryAt: Date.now() + delay });
    if (hidden) {
      subscription.retryWhenVisible = true;
      return;
    }
    subscription.retryTimer = setTimeout(() => {
      subscription.retryTimer = null;
      if (isCurrent(subscription)) {
        sendSubscribe(subscription);
      }
    }, delay);
  }

  /** A permanent refusal: forget the subscription and say why. */
  function refuse(subscription: Subscription, error: LiveSubscriptionError): void {
    clearRetry(subscription);
    const { previous } = subscription;
    if (previous && !subscription.wasLive) {
      subscriptions.set(previous.id, previous);
      subscriptionVersions.set(previous.id, previousVersions.get(previous) ?? 0);
    } else {
      subscriptions.delete(subscription.id);
      subscriptionVersions.delete(subscription.id);
    }
    setStatus(subscription, { state: 'refused', error });
    subscription.settle?.reject(error);
    subscription.settle = null;
    queueMicrotask(closeIfIdle);
  }

  function enqueue(
    operation: LiveControlOperation,
  ): Promise<Extract<LiveControlOperationResult, { ok: true }>> {
    const promise = new Promise<Extract<LiveControlOperationResult, { ok: true }>>(
      (resolve, reject) => {
        pendingOperations.push({ operation, resolve, reject });
      },
    );
    scheduleFlush();
    return promise;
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
      if (pendingOperations.length > 0 || resubscribeWithNextFlush) {
        scheduleFlush();
      }
    });
  }

  async function flush(): Promise<void> {
    let pending = pendingOperations;
    pendingOperations = [];
    if (pending.length === 0 && (!resubscribeWithNextFlush || subscriptions.size === 0)) {
      resubscribeWithNextFlush = false;
      return;
    }
    try {
      await ensureOpen();
      if (resubscribeWithNextFlush) {
        resubscribeWithNextFlush = false;
        // Built from the subscriptions that exist now, so an unsubscribe the server acknowledged
        // while the connection reopened isn't undone.
        const pendingIds = new Set(pending.map((entry) => entry.operation.id));
        pending = [
          ...[...subscriptions.values()].flatMap((subscription) =>
            !pendingIds.has(subscription.id) ? [resubscribeEntry(subscription)] : [],
          ),
          ...pending,
        ];
      }
      if (pending.length === 0) {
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
        body: JSON.stringify({
          connectionId,
          operations: pending.map((entry) => entry.operation),
        }),
      });
      const result = await response.json<LiveControlResponse>();
      if (!response.ok || !result.accepted) {
        throw result.accepted
          ? new LiveSubscriptionError('INTERNAL_ERROR', response.statusText)
          : new LiveSubscriptionError(result.error.code, result.error.message);
      }
      const remaining = [...result.results];
      for (const entry of pending) {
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
      for (const entry of pending) {
        entry.reject(error);
      }
    }
  }

  function resubscribeEntry(subscription: Subscription): PendingOperation {
    clearRetry(subscription);
    return {
      operation: subscribeOperation(subscription),
      resolve: (result) => accepted(subscription, result),
      reject: (error) => failed(subscription, error),
    };
  }

  /** Resubscribes every subscription with the next request, computed when it's sent. */
  function resubscribeAll(): void {
    if (subscriptions.size === 0) {
      return;
    }
    resubscribeWithNextFlush = true;
    scheduleFlush();
  }

  function closeIfIdle(): void {
    if (!options.keepOpen && subscriptions.size === 0) {
      if (reconnectTimer !== null && reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      resubscribeOnNextOpen = false;
      resubscribeWithNextFlush = false;
      source?.close();
      source = null;
      openPromise = null;
      rejectOpen = null;
    }
  }

  /** The tab stayed hidden: close the connection. The server drops its subscriptions with it. */
  function release(): void {
    hiddenTimer = null;
    if (closed || released) {
      return;
    }
    released = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    resubscribeOnNextOpen = false;
    resubscribeWithNextFlush = false;
    rejectOpen?.(releasedError());
    rejectOpen = null;
    source?.close();
    source = null;
    openPromise = null;
    for (const subscription of subscriptions.values()) {
      clearRetry(subscription);
      setStatus(subscription, { state: 'paused' });
    }
  }

  function onVisibilityChange(): void {
    if (closed || !visibility || releaseHiddenAfter === false) {
      return;
    }
    if (visibility.visibilityState === 'hidden') {
      hidden = true;
      hiddenTimer ??= setTimeout(release, releaseHiddenAfter);
      return;
    }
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
      resubscribeOnNextOpen = true;
      if (subscriptions.size > 0) {
        resubscribeAll();
      } else {
        void ensureOpen().catch(reportError);
      }
      return;
    }
    for (const subscription of subscriptions.values()) {
      if (subscription.retryWhenVisible) {
        sendSubscribe(subscription);
      }
    }
  }

  if (visibility && releaseHiddenAfter !== false) {
    visibility.addEventListener('visibilitychange', onVisibilityChange);
    if (hidden) {
      hiddenTimer = setTimeout(release, releaseHiddenAfter);
    }
  }

  return {
    connectionId,
    subscribe(subscribeOptions) {
      if (closed) {
        return Promise.reject(new Error('live: stream is closed.'));
      }
      const version = ++nextSubscriptionVersion;
      const previous = subscriptions.get(subscribeOptions.id);
      const subscription: Subscription = {
        id: subscribeOptions.id,
        topic: subscribeOptions.topic,
        lastEventId: subscribeOptions.lastEventId,
        onEvent: subscribeOptions.onEvent as ((event: LiveClientEvent) => void) | undefined,
        onStatus: subscribeOptions.onStatus,
        status: { state: 'connecting' },
        wasLive: false,
        attempt: 0,
        retryTimer: null,
        retryWhenVisible: false,
        previous,
        settle: null,
      };
      if (previous) {
        previousVersions.set(previous, subscriptionVersions.get(previous.id) ?? 0);
        if (previous.settle) {
          // It was still waiting to be accepted; this one replaces it.
          clearRetry(previous);
          if (previous.status.state === 'retrying') {
            previous.settle.reject(new Error('live: subscription was replaced.'));
            previous.settle = null;
          }
        }
      }
      subscriptions.set(subscription.id, subscription);
      subscriptionVersions.set(subscription.id, version);

      const unsubscribe = async (): Promise<void> => {
        if (
          subscriptionVersions.get(subscription.id) !== version ||
          subscriptions.get(subscription.id) !== subscription
        ) {
          return;
        }
        if (released) {
          // The server dropped it with the released connection.
          forget();
          closeIfIdle();
          return;
        }
        await enqueue({ kind: 'unsubscribe', id: subscription.id });
        forget();
        closeIfIdle();
      };
      function forget(): void {
        if (subscriptions.get(subscription.id) === subscription) {
          clearRetry(subscription);
          subscriptions.delete(subscription.id);
          subscriptionVersions.delete(subscription.id);
        }
      }
      // Calls share one request. The subscription stays until the server acknowledges
      // removing it, so a failed request leaves both sides subscribed and can be retried.
      let unsubscribing: Promise<void> | null = null;
      const unsubscribeOnce = (): Promise<void> => {
        unsubscribing ??= unsubscribe().catch((error: unknown) => {
          unsubscribing = null;
          throw error;
        });
        return unsubscribing;
      };

      const promise = new Promise<() => Promise<void>>((resolve, reject) => {
        subscription.settle = {
          resolve: () => {
            if (closed) {
              reject(new Error('live: stream is closed.'));
              return;
            }
            resolve(unsubscribeOnce);
          },
          reject,
        };
      });

      const { signal } = subscribeOptions;
      const abort = (): void => {
        if (!isCurrent(subscription)) {
          return;
        }
        const wasSent = !released;
        forget();
        subscription.settle?.reject(signal?.reason);
        subscription.settle = null;
        if (!wasSent) {
          closeIfIdle();
          return;
        }
        // The server may hold it already. Events for it are ignored from now on.
        enqueue({ kind: 'unsubscribe', id: subscription.id }).then(closeIfIdle, closeIfIdle);
      };
      if (signal?.aborted) {
        subscriptions.delete(subscription.id);
        subscriptionVersions.delete(subscription.id);
        if (previous) {
          subscriptions.set(previous.id, previous);
          subscriptionVersions.set(previous.id, previousVersions.get(previous) ?? 0);
        }
        return Promise.reject(signal.reason);
      }
      signal?.addEventListener('abort', abort, { once: true });

      if (released) {
        setStatus(subscription, { state: 'paused' });
      } else {
        setStatus(subscription, { state: 'connecting' });
        sendSubscribe(subscription);
      }
      return promise;
    },
    close() {
      const closeError = new Error('live: stream is closed.');
      closed = true;
      visibility?.removeEventListener('visibilitychange', onVisibilityChange);
      if (hiddenTimer !== null) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
      for (const subscription of subscriptions.values()) {
        clearRetry(subscription);
        subscription.settle?.reject(closeError);
        subscription.settle = null;
      }
      subscriptions.clear();
      subscriptionVersions.clear();
      if (reconnectTimer !== null && reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      resubscribeOnNextOpen = false;
      resubscribeWithNextFlush = false;
      for (const entry of pendingOperations) {
        entry.reject(closeError);
      }
      pendingOperations = [];
      rejectOpen?.(closeError);
      rejectOpen = null;
      source?.close();
      source = null;
      openPromise = null;
    },
  };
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
