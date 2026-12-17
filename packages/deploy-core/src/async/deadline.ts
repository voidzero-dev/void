/**
 * A signal that aborts `ms` from now, or as soon as `parent` aborts. It aborts
 * with `reason()` when time runs out, or with a `TimeoutError` DOMException
 * when no reason is given.
 *
 * A non-finite `ms` never times out, so a disabled limit needs no branch at
 * the call site. A zero or negative `ms` has already timed out.
 *
 * The timer is the runtime's own `AbortSignal.timeout`: Node does not keep the
 * process alive for it and Workers drop it with the request, so a deadline
 * that outlives its work leaves nothing to clear.
 */
export function deadline(
  ms: number,
  options: { parent?: AbortSignal | undefined; reason?: (() => Error) | undefined } = {},
): AbortSignal {
  const { parent, reason } = options;
  if (!Number.isFinite(ms)) {
    return parent ?? new AbortController().signal;
  }
  let timeout: AbortSignal;
  if (ms <= 0) {
    timeout = AbortSignal.abort(reason ? reason() : timeoutError());
  } else if (reason) {
    const timed = new AbortController();
    AbortSignal.timeout(ms).addEventListener('abort', () => timed.abort(reason()), {
      once: true,
    });
    timeout = timed.signal;
  } else {
    timeout = AbortSignal.timeout(ms);
  }
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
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
