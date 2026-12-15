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

export type LiveClientConnectionOptions = {
  streamUrl: () => string;
  eventSource: EventSourceConstructor;
  withCredentials?: boolean;
  retryDelay: number;
  releaseHiddenAfter: number | false;
  /** Called after every change to the state, the generation, the retry or the tab's visibility. */
  onChange: () => void;
  onEvent: (type: 'message' | 'revoked', data: string) => void;
  onError: (error: Event | Error) => void;
};

const MAX_RETRY_DELAY_MS = 30_000;
/**
 * How long an open stream may go without a `ready` event before the client takes it for a server
 * from before `ready` existed. A current server sends `ready` as soon as the stream opens.
 */
const READY_TIMEOUT_MS = 1000;
/** The operations per control request a server from before `ready` allows by default. */
const LEGACY_MAX_OPERATIONS = 100;

/** `retryDelay` doubled for each failure in a row, up to 30 seconds, varied by up to 20%. */
export function backoff(retryDelay: number, attempt: number): number {
  const base = Math.min(MAX_RETRY_DELAY_MS, Math.max(retryDelay, 1) * 2 ** attempt);
  return base * (0.8 + Math.random() * 0.4);
}

/**
 * The client's one `EventSource`, with one backoff timer and the hidden-tab release. It knows
 * nothing about subscriptions: the server forgets a connection's subscriptions with its stream,
 * so `generation` goes up on every drop and whatever the server held belongs to the old one.
 */
export class LiveClientConnection {
  state: LiveConnectionState = 'closed';
  generation = 0;
  /** The most operations one control request may carry: from `ready`, or 100 until it arrives. */
  maxOperations: number = LEGACY_MAX_OPERATIONS;
  /** While `connecting` waits to reopen: when, and why the stream dropped. */
  retry: { at: number; error: Error } | null = null;
  hidden = false;

  private wanted = false;
  /** The tab stayed hidden for `releaseHiddenAfter`, so the stream stays closed until it's visible. */
  private released = false;
  private source: EventSourceLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Failures in a row, for the backoff. */
  private attempt = 0;
  private readonly page: Document | undefined;

  constructor(private readonly options: LiveClientConnectionOptions) {
    this.page = options.releaseHiddenAfter === false ? undefined : globalThis.document;
  }

  /** Opens the stream while something needs it, and closes it once nothing does. */
  want(wanted: boolean): void {
    if (wanted === this.wanted) {
      return;
    }
    this.wanted = wanted;
    this.watchVisibility(wanted);
    if (wanted) {
      this.connect();
    } else {
      this.stop('closed');
    }
  }

  /** A control request failed, so the server's view is unknown: start over on a new stream. */
  drop(error: Error): void {
    if (this.source) {
      this.lost(error);
    }
  }

  /** Control requests are getting through, so the next failure backs off from the start. */
  healthy(): void {
    this.attempt = 0;
  }

  close(): void {
    this.wanted = false;
    this.watchVisibility(false);
    this.stop('closed');
  }

  private connect(): void {
    this.clearTimer();
    if (this.released) {
      this.set('paused');
      return;
    }
    const source = new this.options.eventSource(this.options.streamUrl(), {
      withCredentials: this.options.withCredentials,
    });
    this.source = source;
    const current = (listener: (data: string) => void) => (event: Event) => {
      if (this.source === source) {
        listener(String((event as MessageEvent).data));
      }
    };
    const opened = (maxOperations: number): void => {
      this.clearReadyTimer();
      this.maxOperations = maxOperations;
      if (this.state !== 'open') {
        this.set('open');
      }
    };
    source.addEventListener(
      'open',
      current(() => {
        this.readyTimer = setTimeout(() => opened(LEGACY_MAX_OPERATIONS), READY_TIMEOUT_MS);
      }),
    );
    source.addEventListener(
      'ready',
      current((data) =>
        opened((JSON.parse(data) as LiveReadyEvent).maxOperationsPerControlRequest),
      ),
    );
    source.addEventListener(
      'message',
      current((data) => this.options.onEvent('message', data)),
    );
    source.addEventListener(
      'revoked',
      current((data) => this.options.onEvent('revoked', data)),
    );
    source.addEventListener('error', (event) => {
      this.options.onError(event);
      if (this.source === source) {
        // The client reopens the stream itself, so the browser doesn't reconnect behind it.
        this.lost(new Error('live: connection lost.'));
      }
    });
    this.set('connecting');
  }

  /** The stream dropped or failed to open: reopen after the backoff, or once the tab is visible. */
  private lost(error: Error): void {
    this.closeSource();
    if (!this.wanted) {
      this.set('closed');
    } else if (this.hidden) {
      this.set('paused');
    } else {
      const delay = backoff(this.options.retryDelay, this.attempt);
      this.attempt += 1;
      this.retry = { at: Date.now() + delay, error };
      this.timer = setTimeout(() => this.connect(), delay);
      this.set('connecting');
    }
  }

  private stop(state: 'closed' | 'paused'): void {
    this.clearTimer();
    this.closeSource();
    if (state === 'closed') {
      this.attempt = 0;
    }
    this.set(state);
  }

  private closeSource(): void {
    this.clearReadyTimer();
    if (this.source) {
      this.source.close();
      this.source = null;
      this.generation += 1;
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.retry = null;
  }

  private set(state: LiveConnectionState): void {
    this.state = state;
    this.options.onChange();
  }

  private startHiddenTimer(): void {
    this.hiddenTimer = setTimeout(() => {
      this.hiddenTimer = null;
      this.released = true;
      if (this.state !== 'closed') {
        this.stop('paused');
      }
    }, this.options.releaseHiddenAfter as number);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  /**
   * Listens for the tab's visibility only while the stream is needed, and reads it afresh each
   * time it's needed again.
   */
  private watchVisibility(watch: boolean): void {
    if (!this.page) {
      return;
    }
    this.clearHiddenTimer();
    this.released = false;
    if (watch) {
      this.page.addEventListener('visibilitychange', this.onVisibilityChange);
      this.hidden = this.page.visibilityState === 'hidden';
      if (this.hidden) {
        this.startHiddenTimer();
      }
    } else {
      this.page.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.hidden = false;
    }
  }

  private clearHiddenTimer(): void {
    if (this.hiddenTimer !== null) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
  }

  private readonly onVisibilityChange = (): void => {
    const hidden = this.page?.visibilityState === 'hidden';
    if (hidden === this.hidden) {
      return;
    }
    this.hidden = hidden;
    if (hidden) {
      this.startHiddenTimer();
      if (this.timer !== null) {
        // A reconnect waits for the tab to be visible.
        this.stop('paused');
        return;
      }
    } else {
      this.clearHiddenTimer();
      this.released = false;
      if (this.state === 'paused' && this.wanted) {
        this.connect();
        return;
      }
    }
    this.options.onChange();
  };
}
