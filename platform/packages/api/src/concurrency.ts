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
 * Subrequests one Worker invocation may make on Workers Paid, which Workers
 * for Platforms requires. Every R2 binding call counts, and the platform does
 * not raise the default.
 * https://developers.cloudflare.com/workers/platform/limits/#subrequests
 */
export const WORKER_SUBREQUEST_LIMIT = 10_000;

/** Raised by an {@link R2CallBudget} bucket instead of a call over its limit. */
export class R2CallBudgetExhausted extends Error {
  constructor() {
    super('This call has used its R2 subrequests.');
  }
}

/**
 * Counts the R2 calls one invocation makes, so long-running work can stop
 * before Cloudflare refuses a subrequest. Work about to start reserves what it
 * may use at most; `bucket` counts what is actually used and refuses a call
 * that would pass the limit.
 */
export class R2CallBudget {
  #used = 0;
  #reserved = 0;

  constructor(readonly limit: number = WORKER_SUBREQUEST_LIMIT) {}

  get used(): number {
    return this.#used;
  }

  /** Holds `calls` for work about to start, or returns false if they might not fit. */
  reserve(calls: number): boolean {
    if (this.#used + this.#reserved + calls > this.limit) {
      return false;
    }
    this.#reserved += calls;
    return true;
  }

  /** Returns a reservation once its work is done; `bucket` has counted what it used. */
  release(calls: number): void {
    this.#reserved -= calls;
  }

  /** Wraps `r2` so every call is counted against this budget. */
  bucket(r2: R2Bucket): R2Bucket {
    return countR2Calls(r2, () => {
      if (this.#used >= this.limit) {
        throw new R2CallBudgetExhausted();
      }
      this.#used++;
    });
  }
}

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

/**
 * Admits work by weight, in arrival order, while the weights admitted add up
 * to no more than `capacity`. A weight above `capacity` is admitted alone.
 */
export class WeightedLimiter {
  #used = 0;
  readonly #waiting: Array<{ weight: number; admit: () => void }> = [];

  constructor(readonly capacity: number) {}

  /**
   * Waits until `weight` fits, and returns the weight it holds, which
   * `release` takes back. Rejects with the signal's reason if it aborts first.
   */
  async acquire(weight: number, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const held = Math.min(Math.max(weight, 0), this.capacity);
    if (this.#waiting.length === 0 && this.#used + held <= this.capacity) {
      this.#used += held;
      return held;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        weight: held,
        admit: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
        // The waiter at the front may have been blocking smaller ones.
        this.#admit();
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(waiter);
    });
    return held;
  }

  release(held: number): void {
    this.#used -= held;
    this.#admit();
  }

  #admit(): void {
    let next = this.#waiting[0];
    while (next && this.#used + next.weight <= this.capacity) {
      this.#waiting.shift();
      this.#used += next.weight;
      next.admit();
      next = this.#waiting[0];
    }
  }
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

/** `r2` with `count` called before each get, put, head, list and delete. */
export function countR2Calls(r2: R2Bucket, count: () => void): R2Bucket {
  // Calls other than these reach the binding through the prototype.
  const counted = Object.create(r2) as R2Bucket;
  counted.get = (...args: Parameters<R2Bucket['get']>) => {
    count();
    return r2.get(...args);
  };
  counted.put = ((...args: Parameters<R2Bucket['put']>) => {
    count();
    return r2.put(...args);
  }) as R2Bucket['put'];
  counted.head = (key) => {
    count();
    return r2.head(key);
  };
  counted.list = (options) => {
    count();
    return r2.list(options);
  };
  counted.delete = (keys) => {
    count();
    return r2.delete(keys);
  };
  return counted;
}
