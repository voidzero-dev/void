import { describe, it, expect, vi, afterEach } from 'vite-plus/test';

vi.mock('cloudflare:workers', () => ({ env: {} }));

import { createKV } from '../../../src/runtime/kv/index.ts';
import { createBindingHandler } from '../../../src/runtime/remote/binding-handler.ts';
import { ProxyClient } from '../../../src/runtime/remote/client.ts';
import { PROXY_KV_READS_IN_FLIGHT, ProxyKVNamespace } from '../../../src/runtime/remote/kv.ts';

function createClient() {
  return new ProxyClient('https://proxy.void.cloud', 'jwt-token', 'proj_1');
}

type StoredValue = { value: string | ArrayBuffer; metadata: unknown };

/** Send ProxyClient requests to the binding handler that a deployed worker runs. */
function connectNamespace(overrides: Partial<Record<keyof KVNamespace, unknown>> = {}) {
  const store = new Map<string, StoredValue>();
  const read = (key: string, type?: string): unknown => {
    const value = store.get(key)?.value;
    if (value === undefined) {
      return null;
    }
    if (type === 'arrayBuffer' || type === 'stream') {
      const response = new Response(value);
      return type === 'stream' ? response.body : response.arrayBuffer();
    }
    const text = typeof value === 'string' ? value : new TextDecoder().decode(value);
    return type === 'json' ? JSON.parse(text) : text;
  };
  const namespace = {
    get: async (key: string, type?: string) => read(key, type),
    getWithMetadata: async (key: string, type?: string) => ({
      value: await read(key, type),
      metadata: store.get(key)?.metadata ?? null,
      cacheStatus: null,
    }),
    put: async (key: string, value: string | ArrayBuffer, options?: KVNamespacePutOptions) => {
      store.set(key, { value, metadata: options?.metadata });
    },
    ...overrides,
  };
  const handler = createBindingHandler({ __VOID_PROXY_TOKEN: 'internal', KV: namespace });
  globalThis.fetch = vi.fn(async (input, init) =>
    handler.request(new URL(String(input)).pathname, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-void-internal': 'internal' },
    }),
  ) as typeof fetch;
  return new ProxyKVNamespace(createClient(), 'KV');
}

function mockFetch(response: unknown, contentType = 'application/json') {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(response), {
        headers: { 'content-type': contentType },
      }),
  );
  globalThis.fetch = fetchMock;
  return fetchMock;
}

describe('ProxyKVNamespace', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('get()', () => {
    it('returns string by default', async () => {
      mockFetch('hello world');

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const value = await kv.get('my-key');

      expect(value).toBe('hello world');

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.key).toBe('my-key');
      expect(body.type).toBe('text');
      expect(body.binding).toBe('KV');
      expect(call[0]).toBe('https://proxy.void.cloud/kv/get');
    });

    it('returns parsed JSON with type=json', async () => {
      mockFetch({ name: 'Alice', age: 30 });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const value = await kv.get('user:1', 'json');

      expect(value).toEqual({ name: 'Alice', age: 30 });
    });

    it('returns ArrayBuffer with type=arrayBuffer', async () => {
      // For arrayBuffer type, the proxy returns binary data
      const binaryData = new Uint8Array([1, 2, 3, 4]);
      const fetchMock = vi.fn(
        async () =>
          new Response(binaryData, {
            headers: { 'content-type': 'application/octet-stream' },
          }),
      );
      globalThis.fetch = fetchMock;

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const value = await kv.get('binary-key', 'arrayBuffer');

      expect(value).toBeInstanceOf(ArrayBuffer);
      expect(new Uint8Array(value as ArrayBuffer)).toEqual(binaryData);
    });

    it('returns null for missing key', async () => {
      mockFetch(null);

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const value = await kv.get('missing');

      expect(value).toBeNull();
    });

    it('accepts options object with type field', async () => {
      mockFetch({ data: true });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      await kv.get('key', { type: 'json' });

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.type).toBe('json');
    });

    it('reads many keys through void/kv, with missing keys as null', async () => {
      const authors = createKV(connectNamespace() as unknown as KVNamespace).map<{
        name: string;
      }>('authors');
      await authors.put('alice', { name: 'Alice' });
      await authors.put('bob', { name: 'Bob' });

      expect(await authors.get(['alice', 'missing', 'bob'])).toEqual(
        new Map([
          ['alice', { name: 'Alice' }],
          ['missing', null],
          ['bob', { name: 'Bob' }],
        ]),
      );
    });

    it('limits proxy requests in flight across every batch of a void/kv many-key read', async () => {
      let inFlight = 0;
      let mostInFlight = 0;
      globalThis.fetch = vi.fn(async (_input, init) => {
        inFlight++;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((resolve) => {
          setTimeout(resolve, 1);
        });
        inFlight--;
        const { key } = JSON.parse(String(init?.body)) as { key: string };
        return Response.json(key.endsWith('7') ? null : `value of ${key}`);
      }) as typeof fetch;
      // Three 100-key batches from the KV client, which read in parallel.
      const keys = Array.from({ length: 250 }, (_, i) => `k${i}`);
      const proxy = new ProxyKVNamespace(createClient(), 'KV');

      const values = await createKV(proxy as unknown as KVNamespace).get<string>(keys);

      expect(mostInFlight).toBe(PROXY_KV_READS_IN_FLIGHT);
      expect([...values.keys()]).toEqual(keys);
      expect(values.get('k0')).toBe('value of k0');
      expect(values.get('k17')).toBeNull();
      expect(values.get('k249')).toBe('value of k249');
    });

    it('reads a repeated key once, keeping the first position', async () => {
      const fetchMock = mockFetch('value');

      const values = await new ProxyKVNamespace(createClient(), 'KV').get(['a', 'b', 'a']);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect([...values.keys()]).toEqual(['a', 'b']);
    });

    it('reads many keys as JSON', async () => {
      const kv = connectNamespace();
      await kv.put('count', '12');

      expect(await kv.get<number>(['count', 'missing'], 'json')).toEqual(
        new Map([
          ['count', 12],
          ['missing', null],
        ]),
      );
    });
  });

  describe('getWithMetadata()', () => {
    it('returns value and null metadata', async () => {
      mockFetch('hello');

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const result = await kv.getWithMetadata('key');

      expect(result.value).toBe('hello');
      expect(result.metadata).toBeNull();
      expect(result.cacheStatus).toBeNull();
    });

    it('returns the metadata that put() stored through the binding handler', async () => {
      const kv = connectNamespace();
      const metadata = { updatedAt: '2026-12-16', author: '日本' };
      await kv.put('text', 'hello', { metadata });
      await kv.put('json', '{"a":1}', { metadata });
      await kv.put('binary', new Uint8Array([1, 2, 3]).buffer, { metadata });

      expect(await kv.getWithMetadata('text')).toEqual({
        value: 'hello',
        metadata,
        cacheStatus: null,
      });
      expect(await kv.getWithMetadata('json', 'json')).toMatchObject({ value: { a: 1 }, metadata });
      const binary = await kv.getWithMetadata<ArrayBuffer>('binary', { type: 'arrayBuffer' });
      expect(new Uint8Array(binary.value!)).toEqual(new Uint8Array([1, 2, 3]));
      expect(binary.metadata).toEqual(metadata);
    });

    it.each(['text', 'json', 'arrayBuffer', 'stream'])(
      'returns null value and metadata for a missing %s key',
      async (type) => {
        expect(await connectNamespace().getWithMetadata('missing', { type })).toEqual({
          value: null,
          metadata: null,
          cacheStatus: null,
        });
      },
    );

    it('returns null metadata for a key stored without it', async () => {
      const kv = connectNamespace();
      await kv.put('key', 'hello');

      expect(await kv.getWithMetadata('key')).toMatchObject({ value: 'hello', metadata: null });
    });
  });

  describe('put()', () => {
    it('sends value to proxy', async () => {
      mockFetch({ success: true });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      await kv.put('my-key', 'my-value');

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.key).toBe('my-key');
      expect(body.value).toBe('my-value');
      expect(body.binding).toBe('KV');
      expect(call[0]).toBe('https://proxy.void.cloud/kv/put');
    });

    it('sends expiration options', async () => {
      mockFetch({ success: true });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      await kv.put('key', 'val', { expiration: 1_700_000_000, expirationTtl: 3600 });

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.expiration).toBe(1_700_000_000);
      expect(body.expiration_ttl).toBe(3600);
    });

    it('rejects metadata that an older handler or the REST fallback did not store', async () => {
      mockFetch({ success: true });

      await expect(
        new ProxyKVNamespace(createClient(), 'KV').put('key', 'val', { metadata: { a: 1 } }),
      ).rejects.toThrow('remote: KV put() stored "key" without metadata.');
    });

    it('reports the KV error of a failed put', async () => {
      const failure = new Error(
        'KV PUT failed: 400 Invalid expiration_ttl of 30. Expiration TTL must be at least 60.',
      );
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const kv = connectNamespace({
        put: async () => {
          throw failure;
        },
      });

      await expect(kv.put('key', 'val', { expirationTtl: 30 })).rejects.toThrow(
        `remote: Proxy request failed with 500: ${failure.message}`,
      );
      expect(logged).toHaveBeenCalledExactlyOnceWith(failure);
    });
  });

  describe('delete()', () => {
    it('sends delete request', async () => {
      mockFetch({ success: true });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      await kv.delete('my-key');

      const call = (
        globalThis.fetch as typeof globalThis.fetch & {
          mock: { calls: Array<Array<unknown>> };
        }
      ).mock.calls[0] as [string, { body: string }];
      const body = JSON.parse(call[1].body);
      expect(body.key).toBe('my-key');
      expect(body.binding).toBe('KV');
      expect(call[0]).toContain('/kv/delete');
    });
  });

  describe('list()', () => {
    it('returns keys and pagination info', async () => {
      mockFetch({
        keys: [{ name: 'key1' }, { name: 'key2' }],
        list_complete: false,
        cursor: 'next-cursor',
      });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const result = await kv.list({ prefix: 'user:', limit: 2 });

      expect(result.keys).toEqual([{ name: 'key1' }, { name: 'key2' }]);
      expect(result.list_complete).toBe(false);
      expect((result as typeof result & { cursor: string | null }).cursor).toBe('next-cursor');

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.prefix).toBe('user:');
      expect(body.limit).toBe(2);
      expect(call[0]).toBe('https://proxy.void.cloud/kv/list');
    });

    it('returns complete list when no cursor', async () => {
      mockFetch({
        keys: [{ name: 'key1' }],
        list_complete: true,
        cursor: null,
      });

      const kv = new ProxyKVNamespace(createClient(), 'KV');
      const result = await kv.list();

      expect(result.list_complete).toBe(true);
    });
  });
});
