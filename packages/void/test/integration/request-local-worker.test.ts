import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const source = (file: string) =>
  fileURLToPath(new URL(`../../src/runtime/${file}`, import.meta.url));

const directory = mkdtempSync(join(tmpdir(), 'void-request-local-'));
let runtime: Miniflare;
let url: URL;

// An upstream that compresses its body, as most origins do.
const UPSTREAM_BODY = 'upstream '.repeat(200);
const upstreamServer = createServer((_request, response) => {
  const compressed = gzipSync(UPSTREAM_BODY);
  response.writeHead(200, {
    'content-type': 'text/plain',
    'content-encoding': 'gzip',
    'content-length': String(compressed.length),
  });
  response.end(compressed);
});
let upstreamUrl: string;

function write(path: string, contents: string): void {
  const file = join(directory, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

// Each handler records what its request saw, and its afterResponse callback writes that
// to KV, so the test can tell the callback ran, in the same request, after the work.
const files = {
  'src/trail.ts': `import { requestLocal } from 'void';
export const trail = requestLocal(() => []);
`,
  'routes/stream.ts': `import { afterResponse } from 'void';
import { trail } from '../src/trail.ts';
export async function GET(c) {
  const id = c.req.query('id');
  trail.get().push('handler ' + id);
  let sent = 0;
  let closed = false;
  afterResponse(async () => {
    await c.env.EVENTS.put('http:' + id, JSON.stringify({ trail: trail.get(), sent, closed }));
  });
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (sent === 3) {
        closed = true;
        controller.close();
        return;
      }
      sent++;
      controller.enqueue(encoder.encode('chunk' + sent + ';'));
    },
  });
  return new Response(body);
}
`,
  'routes/sized.ts': `import { afterResponse } from 'void';
export function GET(c) {
  afterResponse(async () => {
    await c.env.EVENTS.put('sized', '"done"');
  });
  return new Response('hello world', { headers: { 'content-length': '11' } });
}
`,
  // Passes through an upstream response, as a proxy with a logging callback does.
  'routes/proxy.ts': `import { afterResponse } from 'void';
export function GET(c) {
  afterResponse(async () => {
    await c.env.EVENTS.put('proxy', '"done"');
  });
  return fetch(c.req.query('upstream'));
}
`,
  'routes/bad-length.ts': `import { afterResponse } from 'void';
export function GET(c) {
  afterResponse(async () => {
    await c.env.EVENTS.put('bad-length', '"done"');
  });
  return new Response('hello', { headers: { 'content-length': 'abc' } });
}
`,
  'routes/plain.ts': `import { trail } from '../src/trail.ts';
export function GET() {
  return Response.json(trail.get());
}
`,
  'routes/chat.ws.ts': `import { afterResponse } from 'void';
import { trail } from '../src/trail.ts';
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export default {
  __kind: 'room',
  messages: { client: schema, server: schema },
  async onMessage(ctx, message) {
    trail.get().push('message ' + message.text);
    afterResponse(async () => {
      await ctx.env.EVENTS.put('ws:' + message.text, JSON.stringify(trail.get()));
    });
    await ctx.connection.send({ received: message.text });
  },
};
`,
  'crons/sync.ts': `import { afterResponse } from 'void';
import { trail } from '../src/trail.ts';
export default async function (controller, env) {
  trail.get().push('cron ' + controller.cron);
  afterResponse(async () => {
    await env.EVENTS.put('cron', JSON.stringify(trail.get()));
  });
}
`,
  'queues/emails.ts': `import { afterResponse } from 'void';
import { trail } from '../src/trail.ts';
export default async function (batch, env) {
  for (const message of batch.messages) trail.get().push('message ' + message.body.n);
  afterResponse(async () => {
    await env.EVENTS.put('queue', JSON.stringify(trail.get()));
  });
}
`,
};

async function event(key: string): Promise<unknown> {
  const kv = await runtime.getKVNamespace('EVENTS');
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await kv.get(key, 'text');
    if (value !== null) {
      return JSON.parse(value);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error(`No afterResponse callback wrote ${key}`);
}

describe('requestLocal and afterResponse in a generated Worker', () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, '127.0.0.1', resolve);
    });
    upstreamUrl = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;
    for (const [path, contents] of Object.entries(files)) {
      write(path, contents);
    }
    mkdirSync(join(directory, 'middleware'), { recursive: true });
    const route = (pattern: string, filePath: string) => ({
      pattern,
      methods: ['GET'],
      params: [],
      catchAll: false,
      env: null,
      filePath,
    });
    const scan: ScanResult = {
      routes: [
        route('/stream', 'stream.ts'),
        route('/sized', 'sized.ts'),
        route('/proxy', 'proxy.ts'),
        route('/bad-length', 'bad-length.ts'),
        route('/plain', 'plain.ts'),
      ],
      websockets: [
        {
          pattern: '/chat',
          methods: [],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'chat.ws.ts',
          className: 'ChatWs',
          bindingName: 'CHAT_WS',
          mode: 'room',
          hasAuthGate: false,
        },
      ],
      middleware: [],
      jobs: [{ filePath: 'sync.ts', name: 'sync', crons: ['*/5 * * * *'] }],
      queues: [{ filePath: 'emails.ts', name: 'emails', bindingName: 'QUEUE_EMAILS' }],
      pages: { pages: [], layouts: [], namedLayouts: [] },
    };
    const runtimeEnvPath = source('env/runtime.ts');
    const routeTable = join(directory, 'generated-routes.ts');
    writeFileSync(
      routeTable,
      compileRouteTable(
        scan,
        join(directory, 'routes'),
        join(directory, 'middleware'),
        join(directory, 'crons'),
        join(directory, 'queues'),
        null,
        {
          runtimeEnvPath,
          webSocketRuntimePath: source('ws/server.ts'),
          projectRoot: directory,
          homeDir: directory,
          reactRefresh: false,
          auth: null,
        },
      ),
    );
    const entry = join(directory, 'worker.ts');
    writeFileSync(
      entry,
      compileWorkerEntry({ webSocketClasses: ['ChatWs'], hasQueues: true, runtimeEnvPath }),
    );
    const output = join(directory, 'output');
    await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'void-request-local-test',
          enforce: 'pre',
          resolveId(id) {
            if (id === 'virtual:void-routes') {
              return routeTable;
            }
            // App code imports bare `void`, which the Void plugin points at the runtime.
            if (id === 'void') {
              return source('handler/index.ts');
            }
          },
        },
      ],
      ssr: { noExternal: true },
      build: {
        outDir: output,
        ssr: entry,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: 'worker.mjs', codeSplitting: false },
        },
      },
    });

    runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        // The flag a Void app without auth or Postgres gets: AsyncLocalStorage only.
        compatibilityFlags: ['nodejs_als'],
        modules: true,
        modulesRoot: output,
        scriptPath: join(output, 'worker.mjs'),
        kvNamespaces: ['EVENTS'],
        queueConsumers: ['emails'],
        durableObjects: { CHAT_WS: { className: 'ChatWs', useSQLite: true } },
      }),
    );
    url = await runtime.ready;
  }, 60_000);

  afterAll(async () => {
    await runtime?.dispose();
    upstreamServer.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('runs HTTP callbacks after the last body byte, in the same request', async () => {
    const [a, b] = await Promise.all(
      ['a', 'b'].map((id) => runtime.dispatchFetch(new URL(`/stream?id=${id}`, url))),
    );
    expect(await a.text()).toBe('chunk1;chunk2;chunk3;');
    expect(await b.text()).toBe('chunk1;chunk2;chunk3;');
    expect(await event('http:a')).toEqual({ trail: ['handler a'], sent: 3, closed: true });
    expect(await event('http:b')).toEqual({ trail: ['handler b'], sent: 3, closed: true });
  });

  it('keeps the Content-Length of a body it tracks', async () => {
    // Over the wire, so the test sees what a client gets rather than the Response object.
    // Miniflare compresses whatever a client accepts, which also drops the length.
    const response = await fetch(new URL('/sized', url), {
      headers: { 'accept-encoding': 'identity' },
    });
    expect(response.headers.get('content-length')).toBe('11');
    expect(response.headers.get('transfer-encoding')).toBeNull();
    expect(await response.text()).toBe('hello world');
    expect(await event('sized')).toBe('done');
  });

  // workerd hands JS a compressed upstream body decoded, but keeps its encoding and its
  // compressed length, which the decoded bytes overrun.
  it.each(['identity', 'gzip'])(
    'sends a proxied gzip upstream in full while a callback waits (accept: %s)',
    async (encoding) => {
      const upstream = new URL('/', upstreamUrl).href;
      const response = await fetch(
        new URL(`/proxy?upstream=${encodeURIComponent(upstream)}`, url),
        { headers: { 'accept-encoding': encoding } },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(UPSTREAM_BODY);
      expect(await event('proxy')).toBe('done');
    },
  );

  it('sends a body whose Content-Length is not a number', async () => {
    const response = await fetch(new URL('/bad-length', url), {
      headers: { 'accept-encoding': 'identity' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
    expect(await event('bad-length')).toBe('done');
  });

  it('gives each request a fresh value', async () => {
    const response = await runtime.dispatchFetch(new URL('/plain', url));
    expect(await response.json()).toEqual([]);
  });

  it('runs cron callbacks after the handler', async () => {
    const worker = await runtime.getWorker();
    await worker.scheduled({ cron: '*/5 * * * *' });
    expect(await event('cron')).toEqual(['cron */5 * * * *']);
  });

  it('runs queue callbacks after the batch handler', async () => {
    const worker = await runtime.getWorker();
    const result = await worker.queue('emails', [
      { id: 'one', timestamp: new Date(), attempts: 1, body: { n: 1 } },
      { id: 'two', timestamp: new Date(), attempts: 1, body: { n: 2 } },
    ]);
    expect(result.outcome).toBe('ok');
    expect(await event('queue')).toEqual(['message 1', 'message 2']);
  });

  it('runs each WebSocket message as its own request', async () => {
    const response = await runtime.dispatchFetch(new URL('/chat', url), {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    socket.send(JSON.stringify({ text: 'one' }));
    socket.send(JSON.stringify({ text: 'two' }));
    expect(await event('ws:one')).toEqual(['message one']);
    expect(await event('ws:two')).toEqual(['message two']);
    socket.close(1000, 'done');
  });
});
