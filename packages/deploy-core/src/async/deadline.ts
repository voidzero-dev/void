/**
 * A signal that aborts `ms` from now, or as soon as `parent` aborts. It aborts
 * with `reason()` when time runs out, or with a `TimeoutError` DOMException
 * when no reason is given.
 *
 * A non-finite `ms` never times out, so a disabled limit needs no branch at
 * the call site. A zero or negative `ms` has already timed out.
 *
 * The timer is a plain `setTimeout`, so test fake timers drive it, and it is
 * unreferenced in Node so a deadline that outlives its work never keeps the
 * process alive. Workers drop pending timers with the request. Aborting the
 * parent clears it.
 */
export function deadline(
  ms: number,
  options: { parent?: AbortSignal | undefined; reason?: (() => Error) | undefined } = {},
): AbortSignal {
  const { parent, reason } = options;
  if (!Number.isFinite(ms)) {
    return parent ?? new AbortController().signal;
  }
  const timed = new AbortController();
  if (parent?.aborted) {
    timed.abort(parent.reason);
    return timed.signal;
  }
  if (ms <= 0) {
    timed.abort(reason ? reason() : timeoutError());
    return timed.signal;
  }
  const onParentAbort = () => {
    clearTimeout(timer);
    timed.abort(parent?.reason);
  };
  const timer = setTimeout(() => {
    parent?.removeEventListener('abort', onParentAbort);
    timed.abort(reason ? reason() : timeoutError());
  }, ms);
  unref(timer);
  parent?.addEventListener('abort', onParentAbort, { once: true });
  return timed.signal;
}

/** Lets Node exit while `timer` is pending. Other runtimes have no such handle. */
function unref(timer: ReturnType<typeof setTimeout>): void {
  const handle: unknown = timer;
  if (hasUnref(handle)) {
    handle.unref();
  }
}

function hasUnref(handle: unknown): handle is { unref(): void } {
  return (
    typeof handle === 'object' &&
    handle !== null &&
    'unref' in handle &&
    typeof handle.unref === 'function'
  );
}

/**
 * Runs `work` with `signal`, and settles as soon as either does. Once `signal`
 * aborts it rejects with `signal.reason`, even when `work` ignores the signal
 * (an R2 or KV binding call takes none); a late result or failure from such
 * work is observed and dropped. Every listener it adds is removed when it
 * settles.
 */
export function within<T>(
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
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
