import { bytesToBase64 } from '../../shared/base64.ts';
import type { ProxyClient } from './client.ts';
import { KV_METADATA_HEADER } from './kv-metadata.ts';

/** How many single-key reads a many-key `get` sends to the proxy at once. */
export const PROXY_KV_READS_IN_FLIGHT = 10;

/**
 * KVNamespace implementation backed by the remote proxy.
 * Used during local development when `remote: true` is set in void.config.ts.
 */
export class ProxyKVNamespace {
  constructor(
    private client: ProxyClient,
    private binding: string,
  ) {}

  async get(key: string): Promise<string | null>;
  async get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
  async get(key: string, type: 'text'): Promise<string | null>;
  async get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  async get(key: string, type: 'stream'): Promise<ReadableStream | null>;
  async get<T = unknown>(key: string, options: { type: 'json' }): Promise<T | null>;
  async get(key: string, options: { type: 'text' }): Promise<string | null>;
  async get(key: string, options: { type: 'arrayBuffer' }): Promise<ArrayBuffer | null>;
  async get(key: string, options: { type: 'stream' }): Promise<ReadableStream | null>;
  async get(
    keys: Array<string>,
    options?: 'text' | { type: 'text' },
  ): Promise<Map<string, string | null>>;
  async get<T = unknown>(
    keys: Array<string>,
    options: 'json' | { type: 'json' },
  ): Promise<Map<string, T | null>>;
  async get(
    key: string | Array<string>,
    options?: { type?: string } | string,
  ): Promise<string | ArrayBuffer | ReadableStream | unknown | null> {
    const type = typeof options === 'string' ? options : (options?.type ?? 'text');
    if (typeof key === 'string') {
      return this.readKey(key, type);
    }
    // The proxy reads one key per request, so a many-key read sends one request per key,
    // at most PROXY_KV_READS_IN_FLIGHT at a time. Results keep the caller's key order.
    const values = new Map<string, unknown>(key.map((k) => [k, null]));
    const keys = [...values.keys()];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(keys.length, PROXY_KV_READS_IN_FLIGHT) }, async () => {
        while (next < keys.length) {
          const k = keys[next++];
          values.set(k, await this.readKey(k, type));
        }
      }),
    );
    return values;
  }

  private async readKey(key: string, type: string): Promise<unknown> {
    return readValue(
      await this.client.fetch('/kv/get', {
        binding: this.binding,
        key,
        type,
      }),
      type,
    );
  }

  async getWithMetadata<T = string, M = unknown>(
    key: string,
    options?: { type?: string } | string,
  ): Promise<{ value: T | null; metadata: M | null; cacheStatus: null }> {
    const requested = typeof options === 'string' ? options : options?.type;
    const type =
      requested === 'json' || requested === 'arrayBuffer' || requested === 'stream'
        ? requested
        : 'text';
    const res = await this.client.fetch('/kv/get', {
      binding: this.binding,
      key,
      type,
      withMetadata: true,
    });
    // Older handlers and the REST fallback send no metadata.
    const metadata = res.headers.get(KV_METADATA_HEADER);
    return {
      value: (await readValue(res, type)) as T | null,
      metadata: metadata ? (JSON.parse(decodeURIComponent(metadata)) as M | null) : null,
      cacheStatus: null,
    };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ReadableStream,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    let serializedValue: unknown;
    let isBase64 = false;
    if (typeof value === 'string') {
      serializedValue = value;
    } else {
      const buffer = value instanceof ArrayBuffer ? value : await new Response(value).arrayBuffer();
      serializedValue = bytesToBase64(new Uint8Array(buffer));
      isBase64 = true;
    }

    const body: Record<'binding' | 'key', string> &
      Record<'value', unknown> &
      Partial<Record<'base64' | 'expiration' | 'expiration_ttl' | 'metadata', unknown>> = {
      binding: this.binding,
      key,
      value: serializedValue,
      ...(isBase64 && { base64: true }),
    };
    if (options?.expiration) {
      body.expiration = options.expiration;
    }
    if (options?.expirationTtl) {
      body.expiration_ttl = options.expirationTtl;
    }
    if (options?.metadata) {
      body.metadata = options.metadata;
    }
    const res = await this.client.fetch('/kv/put', body);
    if (body.metadata !== undefined) {
      // Older handlers and the REST fallback store the value and ignore the metadata.
      const { storedMetadata } = await res.json<{ storedMetadata?: boolean }>();
      if (!storedMetadata) {
        throw new Error(
          `remote: KV put() stored "${key}" without metadata. Remote KV metadata needs a project deployment with the current Void version. Deploy the project, then put the value again.`,
        );
      }
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.fetch('/kv/delete', { binding: this.binding, key });
  }

  async list<M = unknown>(
    options?: KVNamespaceListOptions,
  ): Promise<KVNamespaceListResult<M, string>> {
    const res = await this.client.fetch('/kv/list', {
      binding: this.binding,
      prefix: options?.prefix,
      limit: options?.limit,
      cursor: options?.cursor,
    });
    return await res.json<KVNamespaceListResult<M, string>>();
  }
}

function readValue(
  res: Response,
  type: string,
): Promise<unknown> | ReadableStream<Uint8Array> | null {
  // A missing key is JSON `null` for every type; binary values arrive as octet-stream.
  if (
    (type !== 'arrayBuffer' && type !== 'stream') ||
    res.headers.get('content-type')?.includes('application/json')
  ) {
    return res.json();
  }
  return type === 'arrayBuffer' ? res.arrayBuffer() : res.body;
}
