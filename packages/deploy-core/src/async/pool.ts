import { sleep } from './deadline.ts';

/** Limits on the calls a {@link mapPool} has running at once. */
export type PoolLimits<T> = {
  /** Most calls running at once. */
  concurrency: number;
  /** Aborts the pool: no new call starts and every running call's signal aborts. */
  signal?: AbortSignal | undefined;
  /**
   * A second budget, such as bytes held in memory: running calls' `of(item)`
   * together stay within `max`. An item heavier than `max` runs on its own.
   */
  weight?: { of: (item: T) => number; max: number } | undefined;
};

/**
 * Calls `fn` over `items`, at most `concurrency` at a time, and resolves with
 * the results in item order.
 *
 * The first failure, or `signal` aborting, aborts the signal every call is
 * given, and no new item starts. The pool settles only once every call it
 * started has, so the caller never moves on while one still runs, then rejects
 * with the first failure or the signal's reason.
 */
export async function mapPool<T, R>(
  items: Iterable<T>,
  fn: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  limits: PoolLimits<T>,
): Promise<Array<R>> {
  const { signal, weight } = limits;
  signal?.throwIfAborted();
  const list: ReadonlyArray<T> = Array.isArray(items) ? items : Array.from(items);
  const results = Array.from<R>({ length: list.length });
  const failed = new AbortController();
  const stop = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
  let next = 0;
  let failure: { error: unknown } | undefined;
  let held = 0;
  const waiting: Array<() => void> = [];
  const wake = () => {
    for (const resume of waiting.splice(0)) {
      resume();
    }
  };
  stop.addEventListener('abort', wake, { once: true });

  async function worker(): Promise<void> {
    while (!stop.aborted && next < list.length) {
      const index = next++;
      const item = list[index];
      const cost = weight ? weight.of(item) : 0;
      while (weight && held > 0 && held + cost > weight.max && !stop.aborted) {
        await new Promise<void>((resume) => {
          waiting.push(resume);
        });
      }
      if (stop.aborted) {
        return;
      }
      held += cost;
      try {
        results[index] = await fn(item, index, stop);
      } catch (error) {
        failure ??= { error };
        failed.abort(error);
      } finally {
        held -= cost;
        wake();
      }
    }
  }

  const workers = Math.min(Math.max(1, limits.concurrency), list.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  stop.removeEventListener('abort', wake);
  if (failure) {
    throw failure.error;
  }
  // Without a failure, only the caller's signal leaves items unstarted.
  signal?.throwIfAborted();
  return results;
}

/** When and whether {@link retry} tries again. */
export type RetryPolicy = {
  /** The wait before each retry; one more attempt than there are delays. */
  delays: ReadonlyArray<number>;
  /** Whether a failed attempt may be retried. Other failures reject at once. */
  retryOn: (error: unknown, attempt: number) => boolean;
  /** Stops retrying: a running attempt sees it and a pending wait rejects. */
  signal?: AbortSignal | undefined;
};

/**
 * Calls `fn` until it resolves, waiting `delays[i]` after failed attempt `i`
 * when `retryOn` allows it. Rejects with the last failure once the delays run
 * out, or with the signal's reason once it aborts.
 */
export async function retry<T>(
  fn: (attempt: number, signal: AbortSignal) => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  const signal = policy.signal ?? new AbortController().signal;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await fn(attempt, signal);
    } catch (error) {
      // An attempt that honours the signal fails with a copy of its reason in workerd.
      signal.throwIfAborted();
      if (attempt >= policy.delays.length || !policy.retryOn(error, attempt)) {
        throw error;
      }
    }
    await sleep(policy.delays[attempt], signal);
  }
}
