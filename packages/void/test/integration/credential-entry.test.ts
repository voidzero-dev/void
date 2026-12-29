import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import type { RequestInit as MiniflareRequestInit } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { generateWrapper } from '../../src/cli/wrapper.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

/**
 * Record 0103 phase 3: the runtime takes the project, cron and dev credentials at its entry, before
 * app middleware, and the `/__void/*` handlers check what it recorded. No app middleware runs for
 * those handlers, so their responses carry no `x-seen`. Each test runs a generated
 * Worker in workerd and sends what the platform, a scheduler or the dev CLI sends.
 */

const source = (file: string) =>
  fileURLToPath(new URL(`../../src/runtime/${file}`, import.meta.url));

const PROJECT_TOKEN = 'project-token';
const DEV_TOKEN = 'dev-trigger-token';
const CRON_SECRET = 'cron-secret';

const directory = await mkdtemp(join(tmpdir(), 'void-credential-entry-'));
const runtimes: Array<Miniflare> = [];

async function write(path: string, contents: string): Promise<void> {
  const file = join(directory, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
}

// Every credential the registry knows, under today's and planned names, plus one under the prefix.
const CREDENTIAL_HEADERS = {
  'X-Void-Auth-Project': PROJECT_TOKEN,
  'X-Void-Auth-Future': 'secret',
  'x-void-dev-trigger': DEV_TOKEN,
  'X-Void-Platform-Probe': 'probe',
};

/** Every credential a test below sends, lowercased as `Headers` lists them. */
const SENT_CREDENTIALS = new Set(
  ['x-void-internal', ...Object.keys(CREDENTIAL_HEADERS)].map((name) => name.toLowerCase()),
);

/** The sent credentials app code still saw, from the header names the code below reports. */
function seen(response: { headers: { get(name: string): string | null } }): Array<string> {
  const names = (response.headers.get('x-seen') ?? 'missing').split(',');
  return names.filter((name) => name === 'missing' || SENT_CREDENTIALS.has(name));
}

async function buildVoidWorker(name: string, dev: boolean): Promise<Miniflare> {
  const root = join(directory, name);
  const files: Record<string, string> = {
    // App global middleware: lists every header the request still carries.
    'middleware/01.seen.ts': `export default async function seen(c, next) {
  const names = [...c.req.raw.headers.keys()];
  await next();
  c.header('x-seen', names.join(','));
}
`,
    'routes/echo.ts': 'export const GET = (c) => c.text("ok");\n',
    'crons/sync.ts': `export default async function (controller, env) {
  await env.EVENTS.put('cron', controller.cron);
}
`,
    'queues/emails.ts': 'export default async function () {}\n',
  };
  for (const [path, contents] of Object.entries(files)) {
    await write(join(name, path), contents);
  }
  const scan: ScanResult = {
    routes: [
      {
        pattern: '/echo',
        methods: ['GET'],
        params: [],
        catchAll: false,
        env: null,
        filePath: 'echo.ts',
      },
    ],
    middleware: [{ order: 1, filePath: '01.seen.ts' }],
    jobs: [{ filePath: 'sync.ts', name: 'sync', crons: ['0 * * * *'] }],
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
        dev,
        devTriggerToken: DEV_TOKEN,
        migrationHandlerPath: source('db/migrations/d1-handler.ts'),
        migrations: [{ name: '0001_init.sql', sql: 'CREATE TABLE notes (id integer);' }],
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
        name: 'void-credential-entry-test',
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
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      modulesRoot: output,
      scriptPath: join(output, 'worker.mjs'),
      kvNamespaces: ['EVENTS'],
      d1Databases: ['DB'],
      bindings: dev ? {} : { __VOID_PROXY_TOKEN: PROJECT_TOKEN },
    }),
  );
  runtimes.push(runtime);
  await runtime.ready;
  return runtime;
}

const post = (headers: Record<string, string>, body: unknown): MiniflareRequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

afterAll(async () => {
  await Promise.all(runtimes.map((runtime) => runtime.dispose()));
  if (!process.env.KEEP_CREDENTIAL_ENTRY) {
    await rm(directory, { recursive: true, force: true });
  }
});

let native: Miniflare;
let dev: Miniflare;

describe('the runtime entry takes credentials before app middleware', () => {
  beforeAll(async () => {
    [native, dev] = await Promise.all([
      buildVoidWorker('native', false),
      buildVoidWorker('dev', true),
    ]);
  }, 120_000);

  it('runs the job on POST /__void/scheduled without app middleware', async () => {
    const response = await native.dispatchFetch(
      'https://app.test/__void/scheduled',
      post(
        { 'x-void-internal': PROJECT_TOKEN, ...CREDENTIAL_HEADERS },
        { cron: '0 * * * *', scheduledTime: 0 },
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.has('x-seen')).toBe(false);
    expect(await (await native.getKVNamespace('EVENTS')).get('cron')).toBe('0 * * * *');
  });

  it('refuses a scheduled trigger without the project token', async () => {
    for (const headers of <Array<Record<string, string>>>[
      {},
      { 'x-void-internal': 'guess' },
      { 'x-void-internal': CRON_SECRET },
      { 'x-void-dev-trigger': DEV_TOKEN },
    ]) {
      const response = await native.dispatchFetch(
        'https://app.test/__void/scheduled',
        post(headers, { cron: '0 * * * *', scheduledTime: 0 }),
      );
      expect(response.status).toBe(401);
      expect(response.headers.has('x-seen')).toBe(false);
    }
  });

  it('accepts the platform queue relay without app middleware', async () => {
    const relay = (token: string) =>
      native.dispatchFetch(
        'https://app.test/__void/queue',
        post({ 'x-void-internal': token }, { queue: 'emails', messages: [] }),
      );
    const accepted = await relay(PROJECT_TOKEN);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true });
    expect(accepted.headers.has('x-seen')).toBe(false);
    expect((await relay('guess')).status).toBe(401);
  });

  it('runs migrations at deploy only for the project token', async () => {
    const migrate = (headers: Record<string, string>) =>
      native.dispatchFetch('https://app.test/__void/migrate', { method: 'POST', headers });
    expect((await migrate({ 'x-void-internal': 'guess' })).status).toBe(401);
    const accepted = await migrate({ 'x-void-internal': PROJECT_TOKEN });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      ok: true,
      migrations: [{ name: '0001_init.sql' }],
    });
  });

  it('serves remote bindings only for the project token', async () => {
    await (await native.getKVNamespace('EVENTS')).put('remote', 'value');
    const read = (token: string) =>
      native.dispatchFetch(
        'https://app.test/__void/kv/get',
        post({ 'x-void-internal': token }, { binding: 'EVENTS', key: 'remote' }),
      );
    const refused = await read('guess');
    expect(refused.status).toBe(403);
    expect(refused.headers.has('x-seen')).toBe(false);
    const accepted = await read(PROJECT_TOKEN);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toBe('value');
    expect(accepted.headers.has('x-seen')).toBe(false);
  });

  it.each([
    ['no platform', {}],
    ['a platform whose dispatch strips', { __VOID_ACCESS_IDENTITY: '2' }],
  ])('strips every credential from app requests behind %s', async (_label, bindings) => {
    await native.setOptions(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        modulesRoot: join(directory, 'native', 'output'),
        scriptPath: join(directory, 'native', 'output', 'worker.mjs'),
        kvNamespaces: ['EVENTS'],
        d1Databases: ['DB'],
        bindings: { __VOID_PROXY_TOKEN: PROJECT_TOKEN, ...bindings },
      }),
    );
    const response = await native.dispatchFetch('https://app.test/echo', {
      headers: {
        'x-void-internal': PROJECT_TOKEN,
        'X-Agent-Token': 'agent',
        ...CREDENTIAL_HEADERS,
      },
    });
    expect(await response.text()).toBe('ok');
    expect(seen(response)).toEqual([]);
    // Only the API reads `X-Agent-Token`, so an app may use the name for its own callers.
    expect(response.headers.get('x-seen')?.split(',')).toContain('x-agent-token');
  });

  it('accepts only the dev trigger token on the dev server, without app middleware', async () => {
    const scheduled = (headers: Record<string, string>) =>
      dev.dispatchFetch(
        'https://app.test/__void/scheduled',
        post(headers, { cron: '0 * * * *', scheduledTime: 0 }),
      );
    const accepted = await scheduled({ 'x-void-dev-trigger': DEV_TOKEN });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.has('x-seen')).toBe(false);
    expect((await scheduled({ 'x-void-dev-trigger': 'guess' })).status).toBe(401);
    expect((await scheduled({ 'x-void-internal': PROJECT_TOKEN })).status).toBe(401);
  });
});

/** Workerd options for a wrapped framework Worker in `<name>/worker`: every module, the wrapper first. */
async function frameworkOptions(name: string, bindings: Record<string, string>) {
  const workerDir = join(directory, name, 'worker');
  return convertV4MiniflareOptions({
    compatibilityDate: '2026-07-01',
    compatibilityFlags: ['nodejs_compat'],
    modulesRoot: workerDir,
    modules: (await readdir(workerDir))
      .filter((file) => file.endsWith('.mjs'))
      .sort((x, y) => Number(y === 'index.mjs') - Number(x === 'index.mjs'))
      .map((file) => ({ type: 'ESModule' as const, path: join(workerDir, file) })),
    kvNamespaces: ['EVENTS'],
    bindings,
  });
}

/** Writes a framework's own Worker, which answers every request with the headers it received. */
async function writeFrameworkWorker(name: string): Promise<string> {
  const root = join(directory, name);
  await write(
    `${name}/worker/index.mjs`,
    `export default {
  fetch(request) {
    const names = [...request.headers.keys()];
    return new Response('framework', { headers: { 'x-seen': names.join(',') } });
  },
};
`,
  );
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(
    join(import.meta.dirname, '..', '..'),
    join(root, 'node_modules', 'void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return root;
}

describe('the framework wrapper takes credentials before the framework', () => {
  let framework: Miniflare;
  const bindings = async (extra: Record<string, string>) =>
    await frameworkOptions('framework', extra);

  beforeAll(async () => {
    const root = await writeFrameworkWorker('framework');
    await write(
      'framework/crons/sync.ts',
      `export default async function (controller, env) {
  await env.EVENTS.put('cron', controller.cron);
}
`,
    );
    await generateWrapper(join(root, 'worker'), 'index.mjs', root, {
      crons: [{ name: 'sync', filePath: 'sync.ts', crons: ['0 * * * *'] }],
      queues: [],
    });
    framework = new Miniflare(await bindings({ CRON_SECRET }));
    runtimes.push(framework);
    await framework.ready;
  }, 120_000);

  const scheduled = (token: string) =>
    framework.dispatchFetch(
      'https://app.test/__void/scheduled',
      post({ 'x-void-internal': token }, { cron: '0 * * * *', scheduledTime: 0 }),
    );

  it('runs a native cron with CRON_SECRET and hides every credential from the framework', async () => {
    const accepted = await scheduled(CRON_SECRET);
    expect(accepted.status).toBe(200);
    expect(await (await framework.getKVNamespace('EVENTS')).get('cron')).toBe('0 * * * *');
    expect((await scheduled('guess')).status).toBe(401);

    const response = await framework.dispatchFetch('https://app.test/page', {
      headers: { 'x-void-internal': CRON_SECRET, ...CREDENTIAL_HEADERS },
    });
    expect(await response.text()).toBe('framework');
    expect(seen(response)).toEqual([]);
  });

  it('takes only the project token once a platform sets one', async () => {
    await framework.setOptions(await bindings({ CRON_SECRET, __VOID_PROXY_TOKEN: PROJECT_TOKEN }));
    expect((await scheduled(CRON_SECRET)).status).toBe(401);
    expect((await scheduled(PROJECT_TOKEN)).status).toBe(200);
  });
});

describe('a platform framework Worker with no jobs, queues or migrations', () => {
  it('answers a proxy binding call with 404 instead of passing it to the framework', async () => {
    const root = await writeFrameworkWorker('framework-plain');
    // What both managed framework deploys pass for such an app.
    await generateWrapper(join(root, 'worker'), 'index.mjs', root, {
      crons: [],
      queues: [],
      readiness: true,
    });
    const framework = new Miniflare(
      await frameworkOptions('framework-plain', { __VOID_PROXY_TOKEN: PROJECT_TOKEN }),
    );
    runtimes.push(framework);
    // The proxy sends a binding operation to the project's Worker with the project token.
    const response = await framework.dispatchFetch(
      'https://worker/__void/kv/get',
      post({ 'x-void-internal': PROJECT_TOKEN }, { binding: 'EVENTS', key: 'k' }),
    );
    // The proxy then uses the REST API.
    expect(response.status).toBe(404);
    expect(response.headers.has('x-seen')).toBe(false);
  }, 120_000);
});
