import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const source = (file: string) =>
  fileURLToPath(new URL(`../../src/runtime/${file}`, import.meta.url));

const directory = mkdtempSync(join(tmpdir(), 'void-request-scope-'));
let runtime: Miniflare;
let url: URL;

function write(path: string, contents: string): void {
  const file = join(directory, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

// Each handler records what its request saw across an await and writes that to KV, so the
// test can tell every invocation had a request of its own.
const files = {
  'src/trail.ts': `import { requestLocal } from '#request-local';
export const trail = requestLocal(() => []);
`,
  'routes/visit.ts': `import { trail } from '../src/trail.ts';
export async function GET(c) {
  trail.get().push('visit ' + c.req.query('id'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  return Response.json(trail.get());
}
`,
  'routes/chat.ws.ts': `import { trail } from '../src/trail.ts';
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export default {
  __kind: 'room',
  messages: { client: schema, server: schema },
  async onMessage(ctx, message) {
    trail.get().push('message ' + message.text);
    await ctx.connection.send({ received: message.text });
    await ctx.env.EVENTS.put('ws:' + message.text, JSON.stringify(trail.get()));
  },
};
`,
  'crons/sync.ts': `import { trail } from '../src/trail.ts';
export default async function (controller, env) {
  trail.get().push('cron ' + controller.cron);
  await Promise.resolve();
  await env.EVENTS.put('cron', JSON.stringify(trail.get()));
}
`,
  'queues/emails.ts': `import { trail } from '../src/trail.ts';
export default async function (batch, env) {
  for (const message of batch.messages) trail.get().push('message ' + message.body.n);
  await Promise.resolve();
  await env.EVENTS.put('queue', JSON.stringify(trail.get()));
}
`,
  // Background work that outlives the response, from a route and from a queue consumer,
  // whose handler gets no ctx of its own.
  'routes/background.ts': `import { waitUntil } from 'void';
export function GET(c) {
  const id = c.req.query('id');
  waitUntil(
    new Promise((resolve) => setTimeout(resolve, 50)).then(() =>
      c.env.EVENTS.put('background:' + id, '"written"'),
    ),
  );
  return c.text('sent');
}
`,
  'queues/audits.ts': `import { waitUntil } from 'void';
export default async function (batch, env) {
  waitUntil(
    new Promise((resolve) => setTimeout(resolve, 50)).then(() =>
      env.EVENTS.put('queue-background', JSON.stringify(batch.messages.length)),
    ),
  );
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
  throw new Error(`No handler wrote ${key}`);
}

describe('the request scope in a generated Worker', () => {
  beforeAll(async () => {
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
      routes: [route('/visit', 'visit.ts'), route('/background', 'background.ts')],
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
      queues: [
        { filePath: 'emails.ts', name: 'emails', bindingName: 'QUEUE_EMAILS' },
        { filePath: 'audits.ts', name: 'audits', bindingName: 'QUEUE_AUDITS' },
      ],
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
            // The fixture reads the request scope through Void's internal request locals.
            if (id === '#request-local') {
              return source('request-local.ts');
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
        queueConsumers: ['emails', 'audits'],
        durableObjects: { CHAT_WS: { className: 'ChatWs', useSQLite: true } },
      }),
    );
    url = await runtime.ready;
  }, 60_000);

  afterAll(async () => {
    await runtime?.dispose();
    rmSync(directory, { recursive: true, force: true });
  });

  it('gives each HTTP request its own scope, across awaits', async () => {
    const [a, b] = await Promise.all(
      ['a', 'b'].map((id) => runtime.dispatchFetch(new URL(`/visit?id=${id}`, url))),
    );
    expect(await a.json()).toEqual(['visit a']);
    expect(await b.json()).toEqual(['visit b']);
  });

  it('runs each cron run as one request', async () => {
    const worker = await runtime.getWorker();
    await worker.scheduled({ cron: '*/5 * * * *' });
    expect(await event('cron')).toEqual(['cron */5 * * * *']);
  });

  it('runs each queue batch as one request', async () => {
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

  it('sends the response first and finishes waitUntil() work after it', async () => {
    const response = await runtime.dispatchFetch(new URL('/background?id=a', url));
    expect(await response.text()).toBe('sent');
    const kv = await runtime.getKVNamespace('EVENTS');
    expect(await kv.get('background:a')).toBeNull();
    expect(await event('background:a')).toBe('written');
  });

  it('keeps a queue batch alive for waitUntil() work', async () => {
    const worker = await runtime.getWorker();
    const result = await worker.queue('audits', [
      { id: 'one', timestamp: new Date(), attempts: 1, body: {} },
      { id: 'two', timestamp: new Date(), attempts: 1, body: {} },
    ]);
    expect(result.outcome).toBe('ok');
    expect(await event('queue-background')).toBe(2);
  });
});
