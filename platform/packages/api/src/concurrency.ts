import { consumeStream } from './worker-upload.ts';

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
 * `signal` aborts, no new item starts. It settles only once every call it started
 * has, so the caller never moves on while one still runs, then rejects with the
 * first failure or the signal's reason.
 */
export async function uploadPool<T, Result>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T, index: number) => Promise<Result>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let nextIndex = 0;
  let failure: { error: unknown } | undefined;
  async function worker() {
    while (!failure && nextIndex < items.length) {
      if (signal?.aborted) {
        failure = { error: signal.reason };
        return;
      }
      const index = nextIndex++;
      try {
        await fn(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  if (failure) {
    throw failure.error;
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

/**
 * The bytes of the R2 object at `key`, or null when it is missing. R2 calls
 * take no signal, so once `signal` aborts the read stops here: a body being
 * read is cancelled, and one that arrives later is cancelled unread.
 */
export async function readR2Bytes(
  bucket: Pick<R2Bucket, 'get'>,
  key: string,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  const pending = bucket.get(key);
  let object: R2ObjectBody | null;
  try {
    object = await abortable(pending, signal);
  } catch (error) {
    pending.then((late) => late?.body.cancel()).catch(() => {});
    throw error;
  }
  if (!object) {
    return null;
  }
  const bytes = new Uint8Array(object.size);
  let offset = 0;
  await consumeStream(object.body as ReadableStream<Uint8Array>, signal, (chunk) => {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return bytes;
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
