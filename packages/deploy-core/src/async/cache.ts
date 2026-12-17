/** Size and freshness bounds for an {@link isolateCache}. */
export type IsolateCacheBounds<V> = {
  /** Most entries kept; the least recently used goes first. */
  max: number;
  /** How long an entry stays fresh. Without it an entry stays until evicted. */
  ttlMs?: number | undefined;
  /**
   * A second budget, such as memory: kept entries' `of(value)` together stay
   * within `max`. A value heavier than `max` on its own is returned but not
   * kept, so `of` returning Infinity keeps a value out of the cache.
   */
  weight?: { of: (value: V) => number; max: number } | undefined;
};

/** A per-isolate cache of loaded values. */
export type IsolateCache<K, V> = {
  /** The cached value for `key`, or the result of `load`, cached once it resolves. */
  get(key: K, load: () => Promise<V>): Promise<V>;
  /** Forgets `key`, for example after the value it holds was changed. */
  delete(key: K): void;
};

/**
 * A least-recently-used cache that lives as long as the isolate (or process),
 * for values that are immutable or may be a little stale.
 *
 * Only settled values are cached; a failed load caches nothing. A pending
 * load is never shared: two requests that miss together each load. Workers
 * refuse to let one request wait on a promise another request created, and
 * awaiting it hangs until the runtime cancels the waiter
 * (https://developers.cloudflare.com/workers/observability/errors/#cannot-perform-io-on-behalf-of-a-different-request).
 * Values must not hold request-bound I/O objects such as a Response or stream.
 */
export function isolateCache<K, V>(bounds: IsolateCacheBounds<V>): IsolateCache<K, V> {
  const entries = new Map<K, { value: V; expires: number; weight: number }>();
  let held = 0;
  const forget = (key: K) => {
    held -= entries.get(key)?.weight ?? 0;
    entries.delete(key);
  };
  return {
    async get(key, load) {
      const entry = entries.get(key);
      if (entry && entry.expires > Date.now()) {
        // Reinsert to mark it the most recently used.
        entries.delete(key);
        entries.set(key, entry);
        return entry.value;
      }
      const value = await load();
      forget(key);
      const weight = bounds.weight ? bounds.weight.of(value) : 0;
      if (bounds.weight && !(weight <= bounds.weight.max)) {
        return value;
      }
      entries.set(key, {
        value,
        weight,
        expires: Date.now() + (bounds.ttlMs ?? Number.POSITIVE_INFINITY),
      });
      held += weight;
      for (const oldest of entries.keys()) {
        if (entries.size <= bounds.max && (!bounds.weight || held <= bounds.weight.max)) {
          break;
        }
        forget(oldest);
      }
      return value;
    },
    delete: forget,
  };
}

const hmacKeys = isolateCache<string, CryptoKey>({ max: 64 });

/**
 * An HMAC-SHA-256 key for `secret`, imported once per isolate. Importing costs
 * more than the signature it is used for, and a CryptoKey is safe to share
 * across requests.
 */
export function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return hmacKeys.get(`${usage}:${secret}`, () =>
    crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      [usage],
    ),
  );
}

/** The lowercase hex SHA-256 digest of `value`. */
export async function sha256Hex(value: string | BufferSource): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** Lowercase hex for `bytes`. */
export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}
