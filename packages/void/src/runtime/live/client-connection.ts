import { ReconnectPolicy } from '../reconnect.ts';
import type { LiveReadyEvent } from './index.ts';

export type EventSourceLike = {
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
};

export type EventSourceConstructor = new (
  url: string,
  options?: { withCredentials?: boolean },
) => EventSourceLike;

/**
 * - `closed`: nothing needs the stream.
 * - `connecting`: the stream is opening, or waits for `retry` after it dropped.
 * - `open`: the stream sent `ready`, or a second passed without it, so control requests can go out.
 * - `paused`: the tab is hidden, and the stream waits for it to be visible.
 */
export type LiveConnectionState = 'closed' | 'connecting' | 'open' | 'paused';

/** The events a stream sends about its subscriptions, beside `ready`. */
export type LiveStreamEventName = 'message' | 'revoked' | 'missed';

export type LiveClientConnectionOptions = {
  streamUrl: () => string;
  eventSource: EventSourceConstructor;
  withCredentials?: boolean;
  retryDelay: number;
  releaseHiddenAfter: number | false;
  /** Called after every change to the state, the stream, the retry or the tab's visibility. */
  onChange: () => void;
  onEvent: (type: LiveStreamEventName, data: string) => void;
  onError: (error: Event | Error) => void;
};

/**
 * How long an open stream may go without a `ready` event before the client takes it for a server
 * from before `ready` existed. A current server sends `ready` as soon as the stream opens.
 */
const READY_TIMEOUT_MS = 1000;
/** The operations per control request a server from before `ready` allows by default. */
const LEGACY_MAX_OPERATIONS = 100;

/**
 * The client's one `EventSource`, reopened by the shared reconnect policy. It knows nothing about
 * subscriptions: the server forgets a connection's subscriptions with its stream, so whatever the
 * server held, and every control request still out, belongs to the stream that `signal` stood for.
 */
export class LiveClientConnection {
  private controller = new AbortController();
  /** The most operations one control request may carry: from `ready`, or 100 until it arrives. */
  maxOperations: number = LEGACY_MAX_OPERATIONS;
  /** The server's number for the open stream, from `ready`. Servers from before it send none. */
  generation: number | undefined;

  private source: EventSourceLike | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly policy: ReconnectPolicy;

  constructor(private readonly options: LiveClientConnectionOptions) {
    this.policy = new ReconnectPolicy({
      delay: options.retryDelay,
      releaseHiddenAfter: options.releaseHiddenAfter,
      open: () => this.open(),
      release: () => this.closeSource(),
      onChange: options.onChange,
    });
  }

  /** Stands for the current stream, and aborts when it closes. Each stream gets a new one. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get state(): LiveConnectionState {
    const { state } = this.policy;
    return state === 'retrying' ? 'connecting' : state;
  }

  /** While `connecting` waits to reopen: when, and why the stream dropped. */
  get retry(): { at: number; error: Error } | null {
    return this.policy.retry;
  }

  /** The tab is hidden, and that holds back retries. */
  get hidden(): boolean {
    return this.policy.hidden && this.policy.pausesWhenHidden;
  }

  /** Opens the stream while something needs it, and closes it once nothing does. */
  want(wanted: boolean): void {
    if (wanted) {
      this.policy.start();
    } else {
      this.close();
    }
  }

  /** A control request failed, so the server's view is unknown: start over on a new stream. */
  drop(error: Error): void {
    if (this.source) {
      this.closeSource();
      this.policy.lost(error);
    }
  }

  /** Control requests are getting through, so the next failure backs off from the start. */
  healthy(): void {
    this.policy.healthy();
  }

  close(): void {
    this.closeSource();
    this.policy.stop();
  }

  private open(): void {
    const source = new this.options.eventSource(this.options.streamUrl(), {
      withCredentials: this.options.withCredentials,
    });
    this.source = source;
    const current = (listener: (data: string) => void) => (event: Event) => {
      if (this.source === source) {
        listener(String((event as MessageEvent).data));
      }
    };
    const opened = (ready: Partial<LiveReadyEvent>): void => {
      this.clearReadyTimer();
      this.maxOperations = ready.maxOperationsPerControlRequest ?? LEGACY_MAX_OPERATIONS;
      this.generation = ready.generation;
      this.policy.opened();
    };
    source.addEventListener(
      'open',
      current(() => {
        this.readyTimer = setTimeout(() => opened({}), READY_TIMEOUT_MS);
      }),
    );
    source.addEventListener(
      'ready',
      current((data) => opened(JSON.parse(data) as LiveReadyEvent)),
    );
    for (const name of ['message', 'revoked', 'missed'] as const) {
      source.addEventListener(
        name,
        current((data) => this.options.onEvent(name, data)),
      );
    }
    source.addEventListener('error', (event) => {
      this.options.onError(event);
      if (this.source === source) {
        // The client reopens the stream itself, so the browser doesn't reconnect behind it.
        this.drop(new Error('live: connection lost.'));
      }
    });
  }

  private closeSource(): void {
    this.clearReadyTimer();
    if (this.source) {
      this.source.close();
      this.source = null;
      this.controller.abort(new Error('live: connection lost.'));
      this.controller = new AbortController();
    }
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }
}
