/**
 * R2 calls one Worker invocation runs at once. Cloudflare lets an invocation
 * have six connections waiting for response headers, R2 `get`, `put`,
 * `head`, `list` and `delete` included, and queues the rest
 * (https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
 * A call stops counting once its headers arrive, so reading a body does not
 * hold a slot; a larger pool would still only queue inside the runtime.
 */
export const R2_CONCURRENCY = 6;

/**
 * Runs `fn` over `items`, `concurrency` at a time. After the first failure, or once
 * `signal` aborts, no new item starts; the calls already started finish.
 */
export async function uploadPool<T, Result>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T, index: number) => Promise<Result>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let nextIndex = 0;
  let failed = false;
  async function worker() {
    while (!failed && nextIndex < items.length) {
      signal?.throwIfAborted();
      const index = nextIndex++;
      try {
        await fn(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

/** Settles when `work` does, or rejects with the signal's reason as soon as it aborts. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
