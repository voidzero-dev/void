import { sleep, within } from '@void/deploy-core/async';
import type { DeadlineLimit } from '@void/deploy-core/async';

/**
 * The reason a {@link dispatchDeadline} aborts with. The `label` identifies
 * which awaited operation timed out (e.g. `'static-asset'`, `'dispatch'`) for
 * logging/observability.
 */
export class DispatchTimeoutError extends Error {
  readonly label: string;

  constructor(label: string) {
    super(`Dispatch operation timed out: ${label}`);
    this.name = 'DispatchTimeoutError';
    this.label = label;
  }
}

/**
 * The limit for what is left of a `timeoutMs` budget that started at
 * `startedAt`. Its deadline aborts with a {@link DispatchTimeoutError} for
 * `label`, at once when the budget is already spent. Run work under it with
 * `within`, which clears the timer when the work settles, and hand the signal
 * to anything that takes one, so a timeout cancels the work.
 *
 * A budget that is not positive (`0`, negative, `NaN`) never expires: that is
 * the `DISPATCH_TIMEOUT_MS` escape hatch (see {@link resolveTimeoutMs}).
 */
export function dispatchDeadline(
  timeoutMs: number,
  label: string,
  startedAt = Date.now(),
): DeadlineLimit {
  const ms = timeoutMs > 0 ? timeoutMs - (Date.now() - startedAt) : Number.POSITIVE_INFINITY;
  return { ms, reason: () => new DispatchTimeoutError(label) };
}

type HedgedOutcome<T> =
  | Readonly<{ ok: true; value: T | null }>
  | Readonly<{ ok: false; error: unknown }>;

type DelayedHedgeOptions<T> = Readonly<{
  delayMs: number;
  timeoutMs: number;
  label: string;
  discard?: (value: T) => void | Promise<void>;
  onHedge?: () => void;
}>;

/**
 * Run one operation and launch at most one fresh attempt if the first remains
 * pending after `delayMs`.
 *
 * - Both attempts share one absolute `timeoutMs` deadline.
 * - A fast success or miss (`null`) preserves the one-attempt fast path.
 * - A fast rejection retries immediately.
 * - Once hedged, the first non-null success wins. A miss/rejection from one
 *   attempt waits for its peer instead of masking a usable result.
 * - `discard` cleans up every successful non-null loser, including results
 *   which arrive after the absolute timeout (for R2-backed Responses this
 *   cancels the unread body stream).
 * - Every attempt is internally settled, so late rejection cannot become
 *   unhandled after the winner or timeout returns.
 * - A non-positive/non-finite delay disables hedging. A non-positive/non-
 *   finite timeout disables the deadline.
 */
export async function withDelayedHedge<T>(
  operation: () => Promise<T | null>,
  options: DelayedHedgeOptions<T>,
): Promise<T | null> {
  type Attempt = Promise<HedgedOutcome<T>>;
  const hedged = options.delayMs > 0 && Number.isFinite(options.delayMs);
  const attempts: Array<Attempt> = [];
  let winner: Attempt | undefined;
  const settled = new AbortController();
  try {
    return await within(dispatchDeadline(options.timeoutMs, options.label), async (signal) => {
      const start = (): Attempt => {
        // Nothing starts once the deadline has passed and the caller moved on.
        signal.throwIfAborted();
        const attempt = (async (): Attempt => {
          try {
            return { ok: true, value: await operation() };
          } catch (error) {
            return { ok: false, error };
          }
        })();
        attempts.push(attempt);
        return attempt;
      };

      const first = start();
      const early = hedged
        ? await Promise.race([first, sleep(options.delayMs, settled.signal)])
        : await first;
      if (early?.ok) {
        winner = first;
        return early.value;
      }
      if (early && !hedged) {
        throw early.error;
      }
      // Either the delay passed with attempt one still pending, or attempt one
      // failed fast: binding errors are often transient, so retry at once.
      options.onHedge?.();
      let pending = early ? [start()] : [first, start()];
      let failure: { error: unknown } | undefined;
      let missed = false;
      while (pending.length > 0) {
        const next = await Promise.race(
          pending.map((attempt) => attempt.then((outcome) => ({ attempt, outcome }))),
        );
        pending = pending.filter((attempt) => attempt !== next.attempt);
        if (!next.outcome.ok) {
          failure ??= next.outcome;
        } else if (next.outcome.value === null) {
          missed = true;
        } else {
          winner = next.attempt;
          return next.outcome.value;
        }
      }
      if (missed || !failure) {
        return null;
      }
      throw failure.error;
    });
  } finally {
    settled.abort();
    for (const attempt of attempts) {
      if (attempt !== winner) {
        // The storage binding itself is not abortable. Keep a handled
        // continuation so a late body is canceled and a late rejection is
        // always observed.
        void attempt
          .then(async (outcome) => {
            if (outcome.ok && outcome.value !== null) {
              await options.discard?.(outcome.value);
            }
          })
          .catch(() => {});
      }
    }
  }
}

/** What is left of `timeoutMs` since `startedAt`; throws once nothing is. */
export function remainingTimeoutBudget(
  startedAt: number,
  timeoutMs: number,
  label = 'static-asset',
): number {
  if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
    return timeoutMs;
  }
  const remainingMs = timeoutMs - (Date.now() - startedAt);
  if (remainingMs <= 0) {
    throw new DispatchTimeoutError(label);
  }
  return remainingMs;
}

/**
 * Resolve the timeout budget (ms) from the raw `DISPATCH_TIMEOUT_MS` env value.
 *
 * - Unset (`undefined`) → the `fallback` default (10s).
 * - Any explicitly-provided value is passed through via `Number(...)` UNCHANGED —
 *   including `'0'`, negatives, empty string, and non-numeric strings (`NaN`). This
 *   preserves the escape hatch: {@link dispatchDeadline} treats any non-positive
 *   budget as "no deadline", so an operator can disable the bounded paths by setting
 *   `DISPATCH_TIMEOUT_MS='0'` WITHOUT a redeploy. A blanket `|| fallback` would defeat
 *   this by collapsing every disabling value back to the default.
 */
export function resolveTimeoutMs(raw: string | undefined, fallback = 10_000): number {
  return raw === undefined ? fallback : Number(raw);
}

/** The time one request's reads of a static asset and its index share. */
export class StaticAssetBudget {
  readonly #timeoutMs: number;
  readonly #readTimeoutMs: number;
  #startedAt = Date.now();

  /** `readTimeoutMs` also limits each read, so that one that hangs doesn't use up the time. */
  constructor(timeoutMs: number, readTimeoutMs = Number.POSITIVE_INFINITY) {
    this.#timeoutMs = timeoutMs;
    this.#readTimeoutMs = readTimeoutMs;
  }

  /**
   * The time left for the next read. Throws `DispatchTimeoutError` when there is none. Without a
   * budget, only the limit for each read counts.
   */
  remaining(): number {
    const ms = remainingTimeoutBudget(this.#startedAt, this.#timeoutMs);
    return ms > 0 ? Math.min(ms, this.#readTimeoutMs) : this.#readTimeoutMs;
  }

  /** Run work that has a deadline of its own, without charging its time here. */
  async exclude<T>(work: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      return await work();
    } finally {
      this.#startedAt += Date.now() - startedAt;
    }
  }
}
