/**
 * When a realtime client reopens its connection. `void/ws`'s `connect()` and `void/live`'s client
 * share this, so both back off the same way after a drop and come back as soon as they can.
 */

const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * Full jitter: anywhere from 0 to `delay` doubled for each failure in a row, up to 30 seconds.
 * Spreading the whole range keeps clients that dropped together, such as every viewer of a
 * deployed app, from reconnecting together.
 */
export function reconnectDelay(delay: number, attempt: number): number {
  return Math.random() * Math.min(MAX_RECONNECT_DELAY_MS, Math.max(delay, 1) * 2 ** attempt);
}

/**
 * - `closed`: nothing needs the connection, or it gave up.
 * - `connecting`: a connection is opening.
 * - `open`: the connection is up.
 * - `retrying`: the connection dropped, and `retry` says when it reopens.
 * - `paused`: the tab is hidden, and the connection waits for it to be visible.
 */
export type ReconnectState = 'closed' | 'connecting' | 'open' | 'retrying' | 'paused';

export type ReconnectPolicyOptions = {
  /** The most a first retry waits, in milliseconds. */
  delay: number;
  /** Retries in a row before giving up. Default unlimited. */
  maxAttempts?: number;
  /**
   * Milliseconds the tab stays hidden before the connection is released, or `false` to keep it.
   * With a number, a connection that drops while the tab is hidden also waits for it.
   * `Infinity` waits for the tab without releasing an open connection.
   */
  releaseHiddenAfter: number | false;
  /** Opens a new connection, which reports back with `opened()` and `lost()`. */
  open: () => void;
  /** Closes the open connection because the tab stayed hidden. It must not report `lost()`. */
  release?: () => void;
  /** Called after every change to the state, the retry or the tab's visibility. */
  onChange?: () => void;
  /**
   * The browser came back online or the tab became visible while the connection is open. After
   * a laptop sleeps, that connection may be half-open, so a client can check it.
   */
  onWake?: () => void;
};

/**
 * One connection's reconnect loop: one backoff timer, the hidden-tab pause and release, and an
 * immediate retry when the browser comes back online or the tab becomes visible. It owns no
 * connection: the client opens and closes its own, and reports when it opens and drops.
 */
export class ReconnectPolicy {
  state: ReconnectState = 'closed';
  /** While `retrying`: when the connection reopens, and why it dropped. */
  retry: { at: number; error: Error } | null = null;
  /** The tab is hidden. */
  hidden = false;

  private wanted = false;
  /** The tab stayed hidden for `releaseHiddenAfter`, so the connection waits for it. */
  private released = false;
  /** Failures in a row, for the backoff. */
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: ReconnectPolicyOptions) {}

  /** Whether a hidden tab holds back retries. */
  get pausesWhenHidden(): boolean {
    return this.options.releaseHiddenAfter !== false;
  }

  /**
   * Whether the tab staying hidden closes the connection. Not when the policy may never reopen it,
   * such as `reconnect: false`: releasing would leave the app with a closed connection, and
   * reopening it on visible would be a reconnect the app turned off.
   */
  private get releasesWhenHidden(): boolean {
    const after = this.options.releaseHiddenAfter;
    return after !== false && after !== Infinity && this.options.maxAttempts !== 0;
  }

  /** Opens the connection and keeps it open until `stop()`. */
  start(): void {
    if (this.wanted) {
      return;
    }
    this.wanted = true;
    this.connect();
    // A listener can close the connection as soon as it hears 'connecting'.
    if (this.wanted) {
      this.watch(true);
    }
  }

  /** Stops reconnecting. The client closes its own connection. */
  stop(): void {
    if (!this.wanted && this.state === 'closed') {
      return;
    }
    this.wanted = false;
    this.watch(false);
    this.clearTimer();
    this.attempt = 0;
    this.set('closed');
  }

  /** The connection is up. */
  opened(): void {
    if (this.state !== 'open') {
      this.set('open');
    }
  }

  /** The connection is proving itself, so the next failure backs off from the start. */
  healthy(): void {
    this.attempt = 0;
  }

  /** The connection dropped or failed to open: reopen after the backoff, or once the tab is visible. */
  lost(error: Error): void {
    if (!this.wanted || this.attempt >= (this.options.maxAttempts ?? Infinity)) {
      this.stop();
      return;
    }

    const attempt = this.attempt;
    this.attempt += 1;
    if (this.hidden && this.pausesWhenHidden) {
      this.set('paused');
    } else {
      const delay = reconnectDelay(this.options.delay, attempt);
      this.retry = { at: Date.now() + delay, error };
      this.timer = setTimeout(() => this.connect(), delay);
      this.set('retrying');
    }
  }

  private connect(): void {
    this.clearTimer();
    if (this.released) {
      this.set('paused');
      return;
    }
    this.set('connecting');
    // A listener that heard `connecting` may have stopped the policy.
    if (this.state === 'connecting') {
      this.options.open();
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.retry = null;
  }

  private set(state: ReconnectState): void {
    this.state = state;
    this.options.onChange?.();
  }

  /** Listens to the tab and the network only while the connection is wanted. */
  private watch(watch: boolean): void {
    const page = (globalThis as { document?: Document }).document;
    const window = globalThis as Partial<Pick<Window, 'addEventListener' | 'removeEventListener'>>;
    this.clearHiddenTimer();
    this.released = false;
    if (watch) {
      window.addEventListener?.('online', this.onOnline);
      if (page) {
        page.addEventListener('visibilitychange', this.onVisibilityChange);
        this.hidden = page.visibilityState === 'hidden';
        if (this.hidden) {
          this.startHiddenTimer();
        }
      }
    } else {
      window.removeEventListener?.('online', this.onOnline);
      page?.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.hidden = false;
    }
  }

  private startHiddenTimer(): void {
    const after = this.options.releaseHiddenAfter;
    if (after === false || !this.releasesWhenHidden) {
      return;
    }
    this.hiddenTimer = setTimeout(() => {
      this.hiddenTimer = null;
      this.released = true;
      if (this.state === 'connecting' || this.state === 'open') {
        this.options.release?.();
      }
      if (this.state !== 'closed') {
        this.clearTimer();
        this.set('paused');
      }
    }, after);
  }

  private clearHiddenTimer(): void {
    if (this.hiddenTimer !== null) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
  }

  /**
   * The network is back: a retry that's waiting goes now. It still counts toward `maxAttempts`,
   * so flaky Wi-Fi that fires `online` again and again can't retry forever; an open that proves
   * itself resets the count through `healthy()`.
   */
  private readonly onOnline = (): void => {
    if (this.state === 'retrying') {
      this.connect();
    } else if (this.state === 'open') {
      this.options.onWake?.();
    }
  };

  private readonly onVisibilityChange = (): void => {
    const hidden = (globalThis as { document?: Document }).document?.visibilityState === 'hidden';
    if (hidden === this.hidden) {
      return;
    }
    this.hidden = hidden;
    if (hidden) {
      this.startHiddenTimer();
      if (this.state === 'retrying' && this.pausesWhenHidden) {
        // A reconnect waits for the tab to be visible.
        this.clearTimer();
        this.set('paused');
        return;
      }
    } else {
      this.clearHiddenTimer();
      this.released = false;
      if (this.state === 'paused' || this.state === 'retrying') {
        this.connect();
        return;
      }
    }
    this.options.onChange?.();
    if (!hidden && this.state === 'open') {
      this.options.onWake?.();
    }
  };
}
