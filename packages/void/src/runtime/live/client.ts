import type { RequestUrl } from '../routing/route-url.ts';
import { LiveClientConnection } from './client-connection.ts';
import type { EventSourceConstructor, LiveConnectionState } from './client-connection.ts';
import { LiveClientSubscriptions, LiveSubscriptionError } from './client-subscriptions.ts';
import type { LiveSubscribeOptions, SendLiveControl } from './client-subscriptions.ts';
import type { LiveControlRequest, LiveControlResponse } from './index.ts';

export {
  LiveSubscriptionError,
  type LiveSubscribeOptions,
  type LiveSubscriptionStatus,
} from './client-subscriptions.ts';

/** The shared stream can be open even while an individual subscription is retrying. */
export type LiveConnectionStatus =
  | { state: LiveConnectionState }
  | { state: 'retrying'; retryAt: number };

export type ConnectLiveStreamOptions = {
  withCredentials?: boolean | undefined;
  fetch?: typeof fetch | undefined;
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>) | undefined;
  eventSource?: EventSourceConstructor | undefined;
  keepOpen?: boolean | undefined;
  /**
   * The most the first reconnect or subscription retry waits, in milliseconds. Each retry waits a
   * random time up to that limit, which doubles for each failure in a row, up to 30 seconds. The
   * client also reconnects at once when the browser comes back online or the tab becomes visible.
   * Default `1000`.
   */
  retryDelay?: number | undefined;
  onError?: ((error: Event | Error) => void) | undefined;
  /** Called when the shared stream changes state, starting with the first subscription. */
  onStatus?: ((status: LiveConnectionStatus) => void) | undefined;
  /**
   * Milliseconds a tab stays hidden before its connection is released, or `false` to keep it.
   * Subscriptions pause and resume when the tab is visible again. Default `60_000`.
   */
  releaseHiddenAfter?: number | false | undefined;
};

export type LiveClient = {
  readonly connectionId: string;
  subscribe<Data = unknown>(options: LiveSubscribeOptions<Data>): Promise<() => Promise<void>>;
  close(): void;
};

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
  const eventSource =
    options.eventSource ?? (globalThis as { EventSource?: EventSourceConstructor }).EventSource;
  if (!eventSource) {
    throw new Error('live: EventSource is not available in this runtime.');
  }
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

  function reportError(error: unknown): void {
    options.onError?.(
      error instanceof Event || error instanceof Error ? error : new Error(String(error)),
    );
  }

  const sendControl: SendLiveControl = async (operations, stream) => {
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
        operations,
        generation: stream?.generation,
      } satisfies LiveControlRequest),
      signal: stream?.signal,
    });
    if (response.status === 413) {
      void response.body?.cancel().catch(() => {});
      throw new LiveSubscriptionError('PAYLOAD_TOO_LARGE', 'live: control request too large.');
    }
    const text = await response.text();
    const result = parseControlResponse(text);
    if (response.ok && result?.accepted) {
      return result.results;
    }
    if (result?.accepted === false) {
      throw new LiveSubscriptionError(result.error.code, result.error.message);
    }
    // Something in front of the stream route answered, such as a proxy or the app's middleware.
    const detail = text.trim() ? `: ${text.trim().slice(0, 200)}` : '';
    // Retried whatever the status: a tab recovers once its person signs in again, for example.
    throw new LiveSubscriptionError(
      'INTERNAL_ERROR',
      `live: the control request answered ${response.status}${detail}`,
    );
  };

  let reported: LiveConnectionStatus['state'] = 'closed';
  function update(): void {
    const { onStatus } = options;
    if (onStatus) {
      const { state, retry } = connection;
      const next = retry ? 'retrying' : state;
      if (reported !== next) {
        reported = next;
        try {
          onStatus(retry ? { state: 'retrying', retryAt: retry.at } : { state });
        } catch (error) {
          reportError(error);
        }
      }
    }
    subscriptions.update();
  }

  const connection = new LiveClientConnection({
    streamUrl: () => {
      const resolved = new URL(String(url), globalThis.location?.href);
      resolved.searchParams.set('connectionId', connectionId);
      return resolved.href;
    },
    eventSource,
    withCredentials: options.withCredentials,
    retryDelay,
    releaseHiddenAfter,
    onChange: update,
    onEvent: (type, data) => {
      if (type === 'message') {
        subscriptions.receive(data);
      } else if (type === 'revoked') {
        subscriptions.revoked(data);
      } else {
        subscriptions.missed(data);
      }
    },
    onError: reportError,
  });
  const subscriptions = new LiveClientSubscriptions(connection, sendControl, {
    retryDelay,
    keepOpen: options.keepOpen ?? false,
    onError: reportError,
  });

  return {
    connectionId,
    subscribe: (subscribeOptions) =>
      subscriptions.subscribe(subscribeOptions as LiveSubscribeOptions),
    close: () => subscriptions.close(),
  };
}

function parseControlResponse(text: string): LiveControlResponse | null {
  try {
    return JSON.parse(text) as LiveControlResponse;
  } catch {
    return null;
  }
}
