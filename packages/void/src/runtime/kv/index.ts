export type PutOptions = {
  ttl?: number | undefined;
  expiration?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type ListOptions = {
  prefix?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
};

export type ListKey<M = unknown> = {
  name: string;
  expiration?: number;
  metadata?: M;
};

export type ListResult<M = unknown> = {
  keys: Array<ListKey<M>>;
  list_complete: boolean;
  cursor?: string;
};

export type KVMap<T> = {
  get(key: string): Promise<T | null>;
  /** Read many keys at once. Missing keys map to `null`. */
  get(keys: ReadonlyArray<string>): Promise<Map<string, T | null>>;
  put(key: string, value: T, options?: PutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list<M = unknown>(options?: Omit<ListOptions, 'prefix'>): Promise<ListResult<M>>;
  getWithMetadata<M = unknown>(key: string): Promise<{ value: T | null; metadata: M | null }>;
};

export type KVClient = {
  get<T = string>(key: string): Promise<T | null>;
  /** Read many keys at once. Missing keys map to `null`. */
  get<T = string>(keys: ReadonlyArray<string>): Promise<Map<string, T | null>>;
  put(key: string, value: unknown, options?: PutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list<M = unknown>(options?: ListOptions): Promise<ListResult<M>>;
  getWithMetadata<T = string, M = unknown>(
    key: string,
  ): Promise<{ value: T | null; metadata: M | null }>;
  map<T = unknown>(prefix: string): KVMap<T>;
};

function parseValue<T>(raw: string | null): T | null {
  if (raw === null) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return raw as T;
  }
}

function serializeValue(value: unknown): string {
  return JSON.stringify(value);
}

function toPutOptions(options: PutOptions | undefined): KVNamespacePutOptions {
  const opts: KVNamespacePutOptions = {};
  if (options?.ttl) {
    opts.expirationTtl = options.ttl;
  }
  if (options?.expiration) {
    opts.expiration = options.expiration;
  }
  if (options?.metadata) {
    opts.metadata = options.metadata;
  }
  return opts;
}

/** Cloudflare KV reads at most 100 keys in one `get` call. */
const KEYS_PER_KV_GET = 100;

/**
 * Read one key, or many keys in 100-key `get` calls. `storedKey` maps a caller's key to
 * the key in the namespace, and results are keyed by the caller's key.
 */
function createGet(getNS: () => KVNamespace, storedKey: (key: string) => string): KVClient['get'] {
  async function get<T>(key: string): Promise<T | null>;
  async function get<T>(keys: ReadonlyArray<string>): Promise<Map<string, T | null>>;
  async function get<T>(
    keyOrKeys: string | ReadonlyArray<string>,
  ): Promise<T | null | Map<string, T | null>> {
    if (typeof keyOrKeys === 'string') {
      return parseValue<T>(await getNS().get(storedKey(keyOrKeys)));
    }
    const keys = [...new Set(keyOrKeys)];
    const batches: Array<Promise<Map<string, string | null>>> = [];
    for (let i = 0; i < keys.length; i += KEYS_PER_KV_GET) {
      batches.push(getNS().get(keys.slice(i, i + KEYS_PER_KV_GET).map(storedKey), 'text'));
    }
    const stored = new Map<string, string | null>();
    const results = await Promise.all(batches);
    for (const result of results) {
      for (const [key, raw] of result) {
        stored.set(key, raw);
      }
    }
    const values = new Map<string, T | null>();
    for (const key of keys) {
      values.set(key, parseValue<T>(stored.get(storedKey(key)) ?? null));
    }
    return values;
  }
  return get;
}

function getListCursor<M>(
  result: KVNamespaceListResult<M> & Partial<{ cursor: string }>,
): string | undefined {
  return typeof result.cursor === 'string' ? result.cursor : undefined;
}

function createKVMap<T>(getNS: () => KVNamespace, prefix: string): KVMap<T> {
  const prefixed = (key: string) => `${prefix}:${key}`;

  return {
    get: createGet(getNS, prefixed),

    async put(key, value, options) {
      await getNS().put(prefixed(key), serializeValue(value), toPutOptions(options));
    },

    async delete(key) {
      await getNS().delete(prefixed(key));
    },

    async list<M = unknown>(options?: Omit<ListOptions, 'prefix'>): Promise<ListResult<M>> {
      const result = await getNS().list({
        prefix: `${prefix}:`,
        limit: options?.limit,
        cursor: options?.cursor,
      });
      const stripLen = prefix.length + 1;
      return {
        keys: result.keys.map((k) => ({
          ...k,
          name: k.name.slice(stripLen),
        })) as Array<ListKey<M>>,
        list_complete: result.list_complete,
        cursor: getListCursor(result),
      };
    },

    async getWithMetadata<M = unknown>(key: string) {
      const result = await getNS().getWithMetadata(prefixed(key));
      const metadata = result.metadata as M | null;
      return {
        value: parseValue<T>(result.value),
        metadata,
      };
    },
  };
}

function createKVClient(getNS: () => KVNamespace): KVClient {
  return {
    get: createGet(getNS, (key) => key),

    async put(key, value, options) {
      await getNS().put(key, serializeValue(value), toPutOptions(options));
    },

    async delete(key) {
      await getNS().delete(key);
    },

    async list<M = unknown>(options?: ListOptions): Promise<ListResult<M>> {
      const result = await getNS().list({
        prefix: options?.prefix,
        limit: options?.limit,
        cursor: options?.cursor,
      });
      return {
        keys: result.keys as Array<ListKey<M>>,
        list_complete: result.list_complete,
        cursor: getListCursor(result),
      };
    },

    async getWithMetadata<T = unknown, M = unknown>(key: string) {
      const result = await getNS().getWithMetadata(key);
      return {
        value: parseValue<T>(result.value),
        metadata: result.metadata as M | null,
      };
    },

    map<T = unknown>(prefix: string) {
      return createKVMap<T>(getNS, prefix);
    },
  };
}

/** Create a KV client for a specific KVNamespace instance. */
export function createKV(namespace: KVNamespace): KVClient {
  return createKVClient(() => namespace);
}

import { requireRuntimeBinding } from '../env/runtime.ts';

/** Default KV client — resolves `KV` from the active runtime environment. */
export const kv: KVClient = createKVClient(() => requireRuntimeBinding<KVNamespace>('KV'));
