import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';
import { createTestApp } from '../../src/testing/index.ts';

const source = (file: string) =>
  fileURLToPath(new URL(`../../src/runtime/${file}`, import.meta.url));

const directory = await mkdtemp(join(tmpdir(), 'void-request-scope-'));
let runtime: Miniflare;
let url: URL;

async function write(path: string, contents: string): Promise<void> {
  const file = join(directory, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
}

// Each handler records what its request saw across an await and writes that to KV, so the
// test can tell every invocation had a request of its own.
const files = {
  'src/trail.ts': `import { requestLocal } from 'void';
export const trail = requestLocal(() => []);
/** Whether the top of a file could read the request that loaded it. */
export function inRequest() {
  try { return trail.get() !== undefined; } catch { return false; }
}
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
  'crons/sync.ts': `import { inRequest, trail } from '../src/trail.ts';
const top = inRequest();
export default async function (controller, env) {
  trail.get().push('cron ' + controller.cron);
  await Promise.resolve();
  await env.EVENTS.put('cron top', JSON.stringify(top));
  await env.EVENTS.put('cron', JSON.stringify(trail.get()));
}
`,
  'email/_default.ts': `import { inRequest, trail } from '../src/trail.ts';
const top = inRequest();
export default async function (message, env) {
  trail.get().push('email ' + message.from);
  await Promise.resolve();
  await env.EVENTS.put('email top', JSON.stringify(top));
  await env.EVENTS.put('email', JSON.stringify(trail.get()));
}
`,
  'queues/emails.ts': `import { inRequest, trail } from '../src/trail.ts';
const top = inRequest();
export default async function (batch, env) {
  for (const message of batch.messages) trail.get().push('message ' + message.body.n);
  await Promise.resolve();
  await env.EVENTS.put('queue top', JSON.stringify(top));
  await env.EVENTS.put('queue', JSON.stringify(trail.get()));
}
`,
  // Background work that outlives the response, from a route and from a queue consumer,
  // whose handler gets no ctx of its own.
  // The route's write waits for the test to set `release:<id>`, so the test can see the
  // response before the write, then the write after it, without racing a timer.
  'routes/background.ts': `import { waitUntil } from 'void';
export function GET(c) {
  const id = c.req.query('id');
  waitUntil(
    (async () => {
      for (let attempt = 0; attempt < 500; attempt++) {
        if ((await c.env.EVENTS.get('release:' + id)) !== null) {
          await c.env.EVENTS.put('background:' + id, '"written"');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })(),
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
      await write(path, contents);
    }
    await mkdir(join(directory, 'middleware'), { recursive: true });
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
      email: { addresses: [], defaultHandler: '_default.ts' },
    };
    const runtimeEnvPath = source('env/runtime.ts');
    const routeTable = join(directory, 'generated-routes.ts');
    await writeFile(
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
          emailDir: join(directory, 'email'),
        },
      ),
    );
    const entry = join(directory, 'worker.ts');
    await writeFile(
      entry,
      compileWorkerEntry({
        webSocketClasses: ['ChatWs'],
        hasQueues: true,
        hasEmail: true,
        runtimeEnvPath,
        runtimeEmailPath: source('email/index.ts'),
      }),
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
            if (id === 'void/_email-protocol') {
              return source('email/protocol.ts');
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
        // Lets the test deliver mail through Miniflare's local email endpoint.
        unsafeTriggerHandlers: true,
        durableObjects: { CHAT_WS: { className: 'ChatWs', useSQLite: true } },
      }),
    );
    url = await runtime.ready;
  }, 60_000);

  afterAll(async () => {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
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
    expect(await event('cron top')).toBe(false);
  });

  it('runs each queue batch as one request', async () => {
    const worker = await runtime.getWorker();
    const result = await worker.queue('emails', [
      { id: 'one', timestamp: new Date(), attempts: 1, body: { n: 1 } },
      { id: 'two', timestamp: new Date(), attempts: 1, body: { n: 2 } },
    ]);
    expect(result.outcome).toBe('ok');
    expect(await event('queue')).toEqual(['message 1', 'message 2']);
    expect(await event('queue top')).toBe(false);
  });

  it('runs each inbound email as one request', async () => {
    const raw = [
      'From: sender@example.com',
      'To: inbox@example.com',
      'Subject: Hello',
      'Message-ID: <request-local@example.com>',
      '',
      'Body',
    ].join('\r\n');
    const response = await runtime.dispatchFetch(
      new URL('/cdn-cgi/local/email?from=sender@example.com&to=inbox@example.com', url),
      { method: 'POST', body: raw },
    );
    expect(response.status).toBe(200);
    expect(await event('email')).toEqual(['email sender@example.com']);
    expect(await event('email top')).toBe(false);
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
    const kv = await runtime.getKVNamespace('EVENTS');
    const response = await runtime.dispatchFetch(new URL('/background?id=a', url));
    expect(await response.text()).toBe('sent');
    expect(await kv.get('background:a')).toBeNull();
    await kv.put('release:a', '1');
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

// Built and served with `voidPlugin()`, so pages import `void` the way apps do: through the
// plugin's alias and code-split chunks in a build, and through Vite's SSR module runner in dev.
describe('request locals in a Pages app built with voidPlugin', () => {
  const pages = {
    'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), voidReact()] };
`,
    'src/trail.ts': `import { requestLocal } from 'void';
export const trail = requestLocal((): Array<string> => []);
`,
    'middleware/01.trail.ts': `import { defineMiddleware } from 'void';
import { trail } from '../src/trail.ts';
export default defineMiddleware(async (c, next) => {
  trail.get().push('middleware ' + c.req.query('id'));
  await next();
});
`,
    'pages/trail.server.ts': `import type { Deferred } from '@void/react';
import { defineHandler, defer } from 'void';
import { trail } from '../src/trail.ts';
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
export type Props = Readonly<{ loaded: string; streamed: Deferred<string> }>;
export const loader = defineHandler<Props>(async () => {
  trail.get().push('loader');
  await tick();
  return {
    loaded: 'loaded=' + trail.get().join('|'),
    streamed: defer(async () => {
      await tick();
      trail.get().push('defer');
      return 'streamed=' + trail.get().join('|');
    }),
  };
});
`,
    'pages/trail.tsx': `import { Suspense, use } from 'react';
import type { Props } from './trail.server.ts';
function Streamed({ streamed }: Pick<Props, 'streamed'>) {
  return <p>{use(streamed)}</p>;
}
export default function TrailPage({ loaded, streamed }: Props) {
  return (
    <main>
      <p>{loaded}</p>
      <Suspense fallback={<p>waiting</p>}>
        <Streamed streamed={streamed} />
      </Suspense>
    </main>
  );
}
`,
  };
  let root: string;
  let cleanup: IsolatedPlayground['cleanup'] | undefined;

  beforeAll(async () => {
    // The playground brings its installed `@void/react` and React; its own app files go.
    ({ root, cleanup } = await createIsolatedPlayground(
      fileURLToPath(new URL('../../../..', import.meta.url)),
      'playground/react-pages',
    ));
    await Promise.all(
      ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map(
        async (path) => {
          await rm(join(root, path), { recursive: true, force: true });
        },
      ),
    );
    await Promise.all(
      Object.entries(pages).map(async ([path, contents]) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), contents);
      }),
    );
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  }, 120_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it('shares one value across middleware, the loader and defer()', async () => {
    await using app = await createTestApp({ root });
    const [a, b] = await Promise.all(['a', 'b'].map((id) => app.fetch(`/trail?id=${id}`)));
    const [htmlA, htmlB] = await Promise.all([a.text(), b.text()]);
    expect(htmlA).toContain('loaded=middleware a|loader');
    expect(htmlA).toContain('streamed=middleware a|loader|defer');
    expect(htmlB).toContain('loaded=middleware b|loader');
    expect(htmlB).toContain('streamed=middleware b|loader|defer');
  });

  it('shares one value across middleware, the loader and defer() in vp dev', async () => {
    let child: ReturnType<typeof spawnFixtureServer> | undefined;
    try {
      const server = await startServer(
        (port) => (child = spawnFixtureServer(root, 'dev', port)),
        60_000,
      );
      const [a, b] = await Promise.all(
        ['a', 'b'].map(async (id) => (await fetch(`${server.base}/trail?id=${id}`)).text()),
      );
      expect(a).toContain('loaded=middleware a|loader');
      expect(a).toContain('streamed=middleware a|loader|defer');
      expect(b).toContain('loaded=middleware b|loader');
      expect(b).toContain('streamed=middleware b|loader|defer');
    } finally {
      if (child) {
        await killChild(child);
      }
    }
  }, 90_000);
});
