import { PLATFORM_API_SUBREQUEST_LIMIT } from '@void/platform';

/**
 * R2 calls one Worker invocation may have waiting for response headers at
 * once. Cloudflare lets an invocation have six connections waiting for
 * headers, R2 `get`, `put`, `head`, `list` and `delete` included, and
 * queues the rest
 * (https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
 * A call stops counting once its headers arrive, so reading a body does not
 * hold a slot; a larger pool would still only queue inside the runtime.
 */
export const R2_CALLS_AWAITING_HEADERS = 6;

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

  constructor(readonly limit: number = PLATFORM_API_SUBREQUEST_LIMIT) {}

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
