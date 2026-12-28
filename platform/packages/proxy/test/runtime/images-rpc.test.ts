import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { USAGE_SIGNING_KEY_KV_KEY, verifyUsageEnvelope } from '@voidcloud/api/usage-auth';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

type LocalRuntime = {
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
  getKVNamespace(binding: string, worker: string): Promise<LocalKV>;
};

type LocalKV = {
  get(key: string, type: 'json'): Promise<unknown>;
  list(): Promise<{ keys: Array<{ name: string }> }>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
};

const SIGNING_KEY = 'usage-signing-key';

/** Stands in for the API's usage queue consumer and keeps each message it receives. */
const usageConsumer = `
export default {
  async queue(batch, env) {
    for (const message of batch.messages) {
      await env.SEEN.put(crypto.randomUUID(), JSON.stringify(message.body));
    }
  },
};
`;

let runtime: LocalRuntime;

/** A solid-colour RGB PNG, so the test needs no image fixtures. */
function png(width: number, height: number): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xff_ff_ff_ff;
    for (const byte of bytes) {
      c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
    }
    return (c ^ 0xff_ff_ff_ff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [view.getUint32(16), view.getUint32(20)];
}

// The tenant Worker calls the proxy's entrypoint over a service binding with
// props, as an uploaded app does, so streams and Responses cross real RPC.
const app = `
  async function run(images, pathname, body) {
    if (pathname === '/response') {
      const result = await images
        .input(body)
        .transform({ width: 32, height: 16, fit: 'cover' })
        .output({ format: 'image/png' });
      const response = await result.response({ headers: { 'Cache-Control': 'max-age=60' } });
      return new Response(response.body, {
        headers: {
          'Content-Type': response.headers.get('Content-Type') ?? '',
          'Cache-Control': response.headers.get('Cache-Control') ?? '',
          'X-Result-Type': await result.contentType(),
        },
      });
    }
    if (pathname === '/image') {
      const result = await images.input(body).transform({ width: 20 }).output({ format: 'image/png' });
      return new Response(await result.image());
    }
    if (pathname === '/info') {
      return Response.json(await images.info(body));
    }
    if (pathname === '/hosted') {
      await images.hosted.list();
    }
    if (pathname === '/draw') {
      const overlay = new Response(new Uint8Array([0])).body;
      await images.input(body).draw(overlay).output({ format: 'image/png' });
    }
    return new Response('not found', { status: 404 });
  }
  export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      const images = url.searchParams.has('anonymous') ? env.ANONYMOUS_IMAGES : env.IMAGES;
      try {
        return await run(images, url.pathname, request.body);
      } catch (error) {
        return new Response(String(error?.message ?? error), { status: 500 });
      }
    },
  };
`;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as {
    Miniflare: new (options: Record<string, unknown>) => LocalRuntime;
    convertV4MiniflareOptions(options: Record<string, unknown>): Record<string, unknown>;
  };
  const imagesPath = fileURLToPath(new URL('../../src/images.ts', import.meta.url));
  const build = await rolldown({
    input: 'virtual:images-proxy',
    external: [/^cloudflare:/],
    plugins: [
      {
        name: 'images-proxy',
        resolveId: (id) => (id === 'virtual:images-proxy' ? id : undefined),
        load: (id) =>
          id === 'virtual:images-proxy'
            ? `export { Images } from ${JSON.stringify(imagesPath)};
               export default { fetch: () => new Response('proxy') };`
            : undefined,
      },
    ],
  });
  try {
    const { output } = await build.generate({ format: 'esm' });
    const entry = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry);
    if (!entry || entry.type !== 'chunk') {
      throw new Error('Images proxy test bundle is missing');
    }
    const worker = (options: Record<string, unknown>) => ({
      modules: true,
      compatibilityDate: '2026-03-24',
      ...options,
    });
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          worker({
            name: 'app',
            script: app,
            serviceBindings: {
              IMAGES: {
                name: 'proxy',
                entrypoint: 'Images',
                props: { projectId: 'proj_abc123def456' },
              },
              ANONYMOUS_IMAGES: { name: 'proxy', entrypoint: 'Images' },
            },
          }),
          worker({
            name: 'proxy',
            script: entry.code,
            bindings: {
              PLATFORM_CAPABILITIES: '{"images":true}',
              PLATFORM_INSTALLATION_ID: 'team',
            },
            images: { binding: 'IMAGES' },
            kvNamespaces: { ROUTING: 'routing' },
            queueProducers: { USAGE_QUEUE: 'usage' },
          }),
          worker({
            name: 'usage',
            script: usageConsumer,
            kvNamespaces: { SEEN: 'seen' },
            queueConsumers: { usage: { maxBatchTimeout: 1 } },
          }),
        ],
      }),
    );
    const routing = await runtime.getKVNamespace('ROUTING', 'proxy');
    await routing.put(USAGE_SIGNING_KEY_KV_KEY, SIGNING_KEY);
  } finally {
    await build.close();
  }
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

function post(path: string, body: Uint8Array = png(64, 48)) {
  return runtime.dispatchFetch(`http://app.test${path}`, { method: 'POST', body });
}

describe('Images proxy entrypoint over RPC', () => {
  // First, so no earlier transformation is still on its way to the queue.
  it('bills the transformation once the call returns', async () => {
    const seen = await runtime.getKVNamespace('SEEN', 'usage');
    const response = await post('/image');
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    const keys = await vi.waitFor(
      async () => {
        const { keys } = await seen.list();
        expect(keys).toHaveLength(1);
        return keys;
      },
      { timeout: 10_000, interval: 100 },
    );
    const messages = await Promise.all(keys.map(({ name }) => seen.get(name, 'json')));
    const envelopes = await Promise.all(
      messages.map((message) => verifyUsageEnvelope<Record<string, unknown>>(message, SIGNING_KEY)),
    );
    expect(envelopes[0]?.source).toBe('proxy-images');
    expect(envelopes[0]?.event).toMatchObject({ projectId: 'proj_abc123def456' });
  });

  it('returns the transformed image as a Response with its headers', async () => {
    const response = await post('/response');
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('Cache-Control')).toBe('max-age=60');
    expect(response.headers.get('X-Result-Type')).toBe('image/png');
    expect(pngSize(new Uint8Array(await response.arrayBuffer()))).toEqual([32, 16]);
  });

  it('streams the transformed bytes from image()', async () => {
    const response = await post('/image');
    expect(response.status, await response.clone().text()).toBe(200);
    expect(pngSize(new Uint8Array(await response.arrayBuffer()))).toEqual([20, 15]);
  });

  it('reads image info without transforming', async () => {
    const response = await post('/info');
    expect(await response.json()).toMatchObject({ format: 'image/png', width: 64, height: 48 });
  });

  it('refuses draw() with a pointer to direct Cloudflare deploys', async () => {
    const response = await post('/draw');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('draw() is not available on Void platform deploys');
  });

  it('keeps the Cloudflare Images error code across RPC', async () => {
    const response = await post('/response', new TextEncoder().encode('not an image'));
    expect(response.status).toBe(500);
    expect(await response.text()).toMatch(/^Cloudflare Images error 9523: /);
  });

  it('keeps the Cloudflare Images error code from info()', async () => {
    const response = await post('/info', new TextEncoder().encode('not an image'));
    expect(response.status).toBe(500);
    expect(await response.text()).toMatch(/^Cloudflare Images error 9523: /);
  });

  it('refuses Hosted Images', async () => {
    const response = await post('/hosted');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('hosted is not available on Void platform deploys');
  });

  it('refuses info() while the project is over its monthly limit', async () => {
    const routing = await runtime.getKVNamespace('ROUTING', 'proxy');
    await routing.put('images-block:proj_abc123def456', '1');
    try {
      const response = await post('/info');
      expect(response.status).toBe(500);
      expect(await response.text()).toContain('Cloudflare Images usage limit exceeded');
    } finally {
      await routing.delete('images-block:proj_abc123def456');
    }
  });

  it('refuses a binding without a project identity', async () => {
    const response = await post('/response?anonymous');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('no valid project identity');
  });
});
