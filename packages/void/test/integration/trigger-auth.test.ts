import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const realRuntimeEnv = fileURLToPath(new URL('../../src/runtime/env/runtime.ts', import.meta.url));

/**
 * Manual trigger auth for `/__void/scheduled` and `/__void/queue` is fixed
 * when the route table is compiled. Both bundles below are built with
 * NODE_ENV=development, so `import.meta.env.DEV` is true in each: only the
 * compile-time `dev` flag may pick the rule.
 */

const temporary = await mkdtemp(join(tmpdir(), 'void-trigger-auth-'));
const DEV_TOKEN = 'dev-trigger-token';
const PROXY_TOKEN = 'proxy-token';

type Worker = {
  fetch(request: Request, env: Record<string, unknown>): Promise<Response>;
  viteDev: boolean;
};

async function buildWorker(name: string, dev: boolean): Promise<Worker> {
  const dir = join(temporary, name);
  const cronsDir = join(dir, 'crons');
  const queuesDir = join(dir, 'queues');
  await mkdir(cronsDir, { recursive: true });
  await mkdir(queuesDir, { recursive: true });
  await writeFile(join(cronsDir, 'sync.ts'), 'export default async () => {};\n');
  await writeFile(join(queuesDir, 'emails.ts'), 'export default async () => {};\n');
  const runtimeEnvPath = join(dir, 'runtime-env.ts');
  // The real one: it opens the request scope where the runtime's entry records credentials.
  await writeFile(
    runtimeEnvPath,
    `export { withRuntimeEnv } from ${JSON.stringify(realRuntimeEnv)};\n`,
  );
  const routeTablePath = join(dir, 'virtual-void-routes.ts');
  const workerPath = join(dir, 'worker.ts');

  const scan: ScanResult = {
    routes: [],
    middleware: [],
    jobs: [{ filePath: 'sync.ts', name: 'sync', crons: ['0 * * * *'] }],
    queues: [{ filePath: 'emails.ts', name: 'emails', bindingName: 'QUEUE_EMAILS' }],
    pages: { pages: [], layouts: [], namedLayouts: [] },
  };
  await writeFile(
    routeTablePath,
    compileRouteTable(scan, dir, dir, cronsDir, queuesDir, null, {
      runtimeEnvPath,
      projectRoot: dir,
      homeDir: dir,
      reactRefresh: false,
      auth: null,
      dev,
      devTriggerToken: DEV_TOKEN,
    }),
  );
  await writeFile(
    workerPath,
    `${compileWorkerEntry({ hasQueues: true, runtimeEnvPath })}
export const __viteDev = import.meta.env.DEV;\n`,
  );

  const output = join(dir, 'dist');
  await build({
    configFile: false,
    logLevel: 'silent',
    mode: 'development',
    plugins: [
      {
        name: 'void-trigger-auth-test',
        resolveId(id) {
          if (id === 'cloudflare:workers') {
            return '\0test-workers-entrypoint';
          }
          return id === 'virtual:void-routes' ? routeTablePath : null;
        },
        load(id) {
          if (id === '\0test-workers-entrypoint') {
            return 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
          }
        },
      },
    ],
    ssr: { noExternal: true },
    build: {
      emptyOutDir: true,
      outDir: output,
      ssr: workerPath,
      target: 'esnext',
      rollupOptions: {
        external: (id) => id.startsWith('cloudflare:') && id !== 'cloudflare:workers',
        output: { entryFileNames: 'worker.mjs', codeSplitting: false },
      },
    },
  });

  const module = (await import(pathToFileURL(join(output, 'worker.mjs')).href)) as {
    default: new (
      ctx: ExecutionContext,
      env: Record<string, unknown>,
    ) => { fetch(request: Request): Promise<Response> };
    __viteDev: boolean;
  };
  return {
    fetch: (request, env) => new module.default({} as ExecutionContext, env).fetch(request),
    viteDev: module.__viteDev,
  };
}

function trigger(kind: 'scheduled' | 'queue', headers: Record<string, string>): Request {
  return new Request(`https://internal/__void/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(
      kind === 'scheduled'
        ? { cron: '0 * * * *', scheduledTime: 0 }
        : { queue: 'emails', messages: [] },
    ),
  });
}

let prod: Worker;
let dev: Worker;

describe('generated trigger auth', () => {
  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'development');
    try {
      prod = await buildWorker('prod', false);
      dev = await buildWorker('dev', true);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  afterAll(async () => {
    await rm(temporary, { force: true, recursive: true });
  });

  it('builds both bundles with import.meta.env.DEV set', () => {
    expect(prod.viteDev).toBe(true);
    expect(dev.viteDev).toBe(true);
  });

  it.each(['scheduled', 'queue'] as const)(
    'keeps the build rule for %s in a dev=false compile with DEV=true',
    async (kind) => {
      const withToken = { __VOID_PROXY_TOKEN: PROXY_TOKEN };
      expect(
        (await prod.fetch(trigger(kind, { 'x-void-internal': PROXY_TOKEN }), withToken)).status,
      ).toBe(200);
      expect(
        (await prod.fetch(trigger(kind, { 'x-void-dev-trigger': DEV_TOKEN }), withToken)).status,
      ).toBe(401);
      expect(
        (await prod.fetch(trigger(kind, { 'x-void-internal': 'guess' }), withToken)).status,
      ).toBe(401);

      // Without a proxy token (native Cloudflare), nothing can call the endpoint.
      expect((await prod.fetch(trigger(kind, {}), {})).status).toBe(401);
      expect((await prod.fetch(trigger(kind, { 'x-void-internal': '' }), {})).status).toBe(401);
      expect(
        (await prod.fetch(trigger(kind, { 'x-void-dev-trigger': DEV_TOKEN }), {})).status,
      ).toBe(401);
    },
  );

  it.each(['scheduled', 'queue'] as const)(
    'accepts only the dev trigger header for %s in a dev=true compile',
    async (kind) => {
      const withToken = { __VOID_PROXY_TOKEN: PROXY_TOKEN };
      expect(
        (await dev.fetch(trigger(kind, { 'x-void-dev-trigger': DEV_TOKEN }), withToken)).status,
      ).toBe(200);
      expect(
        (await dev.fetch(trigger(kind, { 'x-void-internal': PROXY_TOKEN }), withToken)).status,
      ).toBe(401);
      expect((await dev.fetch(trigger(kind, { 'x-void-dev-trigger': DEV_TOKEN }), {})).status).toBe(
        200,
      );
      expect((await dev.fetch(trigger(kind, { 'x-void-internal': PROXY_TOKEN }), {})).status).toBe(
        401,
      );
      expect((await dev.fetch(trigger(kind, { 'x-void-dev-trigger': 'wrong' }), {})).status).toBe(
        401,
      );
    },
  );

  it('reports a dev scheduled trigger whose cron no job exports', async () => {
    const unknownCron = (headers: Record<string, string>) =>
      new Request('https://internal/__void/scheduled', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ cron: '30 * * * *', scheduledTime: 0 }),
      });
    const response = await dev.fetch(unknownCron({ 'x-void-dev-trigger': DEV_TOKEN }), {});
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'No cron handler matches "30 * * * *"' });

    // Deployed Workers keep answering the platform's cron relay as before.
    expect(
      (
        await prod.fetch(unknownCron({ 'x-void-internal': PROXY_TOKEN }), {
          __VOID_PROXY_TOKEN: PROXY_TOKEN,
        })
      ).status,
    ).toBe(200);
  });

  it('reports a dev queue trigger whose queue no handler exports', async () => {
    const unknownQueue = (headers: Record<string, string>) =>
      new Request('https://internal/__void/queue', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ queue: 'emials', messages: [] }),
      });
    const response = await dev.fetch(unknownQueue({ 'x-void-dev-trigger': DEV_TOKEN }), {});
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'No unambiguous queue handler matches "emials"',
    });

    // Deployed Workers keep answering the platform's queue relay as before.
    expect(
      (
        await prod.fetch(unknownQueue({ 'x-void-internal': PROXY_TOKEN }), {
          __VOID_PROXY_TOKEN: PROXY_TOKEN,
        })
      ).status,
    ).toBe(200);
  });
});
