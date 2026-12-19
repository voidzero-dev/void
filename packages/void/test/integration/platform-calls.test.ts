import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

/**
 * The platform's queue relay, cron relay and remote binding calls, sent to generated Workers whose
 * own middleware or routes would answer every request.
 */

const source = (file: string) =>
  fileURLToPath(new URL(`../../src/runtime/${file}`, import.meta.url));

const PROJECT_TOKEN = 'project-token';

const directory = await mkdtemp(join(tmpdir(), 'void-platform-calls-'));
const runtimes: Array<Miniflare> = [];

const apps = {
  'a sign-in redirect': {
    'middleware/01.auth.ts': `import { requireAuth } from 'void/auth';
export default async function auth(c, next) {
  await c.env.EVENTS.put('app', c.req.path);
  if (c.req.path !== '/login') requireAuth(c, { throwRedirect: '/login' });
  await next();
}
`,
  },
  'a catch-all POST route': {
    'routes/[...path].ts': `export const POST = async (c) => {
  await c.env.EVENTS.put('app', c.req.path);
  return { ok: true };
};
`,
  },
} satisfies Record<string, Record<string, string>>;

const CATCH_ALL: ScanResult['routes'][number] = {
  pattern: '/:path{.+}',
  methods: ['POST'],
  params: ['path'],
  catchAll: true,
  env: null,
  filePath: '[...path].ts',
};

async function startApp(files: Record<string, string>): Promise<Miniflare> {
  const root = await mkdtemp(join(directory, 'app-'));
  const contents: Record<string, string> = {
    // Each handler records what it got and whether its env holds the platform's token.
    'crons/sync.ts': `export default async function (controller, env) {
  await env.EVENTS.put('cron', JSON.stringify([controller.cron, '__VOID_PROXY_TOKEN' in env]));
}
`,
    'crons/broken.ts': 'export default async () => { throw new Error("broken"); };\n',
    'queues/emails.ts': `export default async function (batch, env) {
  await env.EVENTS.put('queue', JSON.stringify([batch.messages[0].body, '__VOID_PROXY_TOKEN' in env]));
}
`,
    ...files,
  };
  for (const [path, content] of Object.entries(contents)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const scan: ScanResult = {
    routes: 'routes/[...path].ts' in files ? [CATCH_ALL] : [],
    middleware: 'middleware/01.auth.ts' in files ? [{ order: 1, filePath: '01.auth.ts' }] : [],
    jobs: [
      { filePath: 'sync.ts', name: 'sync', crons: ['0 * * * *'] },
      { filePath: 'broken.ts', name: 'broken', crons: ['5 * * * *'] },
    ],
    queues: [{ filePath: 'emails.ts', name: 'emails', bindingName: 'QUEUE_EMAILS' }],
    pages: { pages: [], layouts: [], namedLayouts: [] },
  };
  const runtimeEnvPath = source('env/runtime.ts');
  const routeTable = join(root, 'generated-routes.ts');
  await writeFile(
    routeTable,
    compileRouteTable(
      scan,
      join(root, 'routes'),
      join(root, 'middleware'),
      join(root, 'crons'),
      join(root, 'queues'),
      null,
      {
        runtimeEnvPath,
        projectRoot: root,
        homeDir: root,
        reactRefresh: false,
        auth: null,
        managedDispatch: true,
        bindingHandlerPath: source('remote/binding-handler.ts'),
      },
    ),
  );
  const entry = join(root, 'worker.ts');
  await writeFile(entry, compileWorkerEntry({ hasQueues: true, runtimeEnvPath }));
  const output = join(root, 'output');
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'void-platform-calls-test',
        enforce: 'pre',
        resolveId: (id) =>
          id === 'virtual:void-routes'
            ? routeTable
            : id === 'void/auth'
              ? source('auth/index.ts')
              : undefined,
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
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      modulesRoot: output,
      scriptPath: join(output, 'worker.mjs'),
      kvNamespaces: ['EVENTS'],
      bindings: { __VOID_PROXY_TOKEN: PROJECT_TOKEN },
    }),
  );
  runtimes.push(runtime);
  await runtime.ready;
  return runtime;
}

afterAll(async () => {
  await Promise.all(runtimes.map((runtime) => runtime.dispose()));
  await rm(directory, { recursive: true, force: true });
});

describe.each(Object.entries(apps))('platform calls to an app with %s', (_name, files) => {
  let app: Miniflare;

  beforeAll(async () => {
    app = await startApp(files);
  }, 120_000);

  const call = (path: string, body: unknown, token = PROJECT_TOKEN) =>
    app.dispatchFetch(`https://internal/__void/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-void-internal': token },
      body: JSON.stringify(body),
      redirect: 'manual',
    });
  const event = async (key: string) => (await app.getKVNamespace('EVENTS')).get(key);

  const message = {
    id: 'm1',
    timestamp: new Date(0).toISOString(),
    body: 'hello',
    attempts: 1,
  };
  const calls = [
    ['queue', { queue: 'emails', messages: [message] }],
    ['scheduled', { cron: '0 * * * *', scheduledTime: 0 }],
    ['kv/put', { binding: 'EVENTS', key: 'remote', value: 'stored' }],
  ] as const;

  it('runs the queue handler', async () => {
    const response = await call(...calls[0]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(await event('queue')).toBe('["hello",false]');
  });

  it('runs the cron job', async () => {
    const response = await call(...calls[1]);
    expect(response.status).toBe(200);
    expect(await event('cron')).toBe('["0 * * * *",false]');
  });

  it('reports a cron job that throws', async () => {
    const response = await call('scheduled', { cron: '5 * * * *', scheduledTime: 0 });
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('Scheduled jobs failed: crons/broken.ts');
  });

  it('answers a binding call from the binding', async () => {
    const response = await call(...calls[2]);
    expect(response.status).toBe(200);
    expect(await event('remote')).toBe('stored');
  });

  it('refuses a call without the project token', async () => {
    for (const [path, body] of calls) {
      const response = await call(path, body, 'guess');
      expect(response.status, path).toBe(path === 'kv/put' ? 403 : 401);
    }
  });

  it('shows none of the calls to the app', async () => {
    expect(await event('app')).toBeNull();
  });
});
