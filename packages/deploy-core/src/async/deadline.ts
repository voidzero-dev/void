/** How long work may run: `ms` from now, ending early if `parent` aborts. */
export type DeadlineLimit = {
  ms: number;
  parent?: AbortSignal | undefined;
  reason?: (() => Error) | undefined;
};

/**
 * A deadline's signal. Disposing it, with `using` or `[Symbol.dispose]()`,
 * clears its timer and its listener on the parent without aborting it.
 */
export type DeadlineSignal = AbortSignal & Disposable;

/**
 * A signal that aborts `ms` from now, or as soon as `parent` aborts. It aborts
 * with `reason()` when time runs out, or with a `TimeoutError` DOMException
 * when no reason is given.
 *
 * Hold it with `using` so the timer and the parent listener go when the work
 * does, however it ends:
 *
 * ```ts
 * using signal = deadline(5000, { parent: request.signal });
 * const response = await fetch(url, { signal });
 * ```
 *
 * To bound one call, pass the limit to `within` instead, which disposes it
 * when the call settles.
 *
 * A non-finite `ms` never times out, so a disabled limit needs no branch at
 * the call site. A zero or negative `ms` has already timed out. The timer is
 * a plain `setTimeout`, so test fake timers drive it, and it is unreferenced
 * in Node so a deadline never keeps the process alive.
 */
export function deadline(ms: number, options: Omit<DeadlineLimit, 'ms'> = {}): DeadlineSignal {
  const { parent, reason } = options;
  const timed = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  };
  const onParentAbort = () => {
    release();
    timed.abort(parent?.reason);
  };
  if (parent?.aborted) {
    timed.abort(parent.reason);
  } else if (ms <= 0) {
    timed.abort(reason ? reason() : timeoutError());
  } else {
    if (Number.isFinite(ms)) {
      timer = setTimeout(() => {
        release();
        timed.abort(reason ? reason() : timeoutError());
      }, ms);
      unref(timer);
    }
    parent?.addEventListener('abort', onParentAbort, { once: true });
  }
  return Object.assign(timed.signal, { [Symbol.dispose]: release });
}

/**
 * Lets Node exit while `timer` is pending. Node returns a `Timeout` with
 * `unref`; Workers and browsers return a number, which has none.
 */
function unref(timer: number | { unref?(): void }): void {
  if (typeof timer !== 'number') {
    timer.unref?.();
  }
}

/**
 * Runs `work` with a signal, and settles as soon as either does. Once the
 * signal aborts it rejects with its reason, even when `work` ignores the
 * signal (an R2 or KV binding call takes none); a late result or failure from
 * such work is observed and dropped.
 *
 * `limit` is a signal the caller owns, or a `DeadlineLimit` whose deadline
 * `within` creates and disposes. Either way, every timer and listener it adds
 * is gone once it settles.
 */
export function within<T>(
  limit: AbortSignal | DeadlineLimit,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (limit instanceof AbortSignal) {
    return race(limit, work);
  }
  const owned = deadline(limit.ms, limit);
  return race(owned, work).finally(() => owned[Symbol.dispose]());
}

function race<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let running: Promise<T>;
    try {
      running = work(signal);
    } catch (error) {
      running = Promise.reject(error);
    }
    void running.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Resolves after `ms`, or rejects with `signal.reason` as soon as it aborts.
 * Aborting clears the timer.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function timeoutError(): DOMException {
  return new DOMException('The operation timed out.', 'TimeoutError');
}
