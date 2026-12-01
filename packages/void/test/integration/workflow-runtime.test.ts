import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isrKey } from '@void/isr/runtime';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { compileWorkerEntry } from '../../src/router/compile.ts';

const root = join(import.meta.dirname, '..', '..', '..', '..');
const runtimePath = join(root, 'packages/void/src/runtime/workflows/index.ts');
const durablePath = join(root, 'packages/void/src/runtime/durable/index.ts');
const temporary = mkdtempSync(join(tmpdir(), 'void-workflow-runtime-'));
type Runtime = { dispatchFetch(url: string): Promise<Response>; dispose(): Promise<void> };
let runtime: Runtime;

afterAll(() => rmSync(temporary, { recursive: true, force: true }));

const ROUTE_STUBS = `
export const scheduled = async () => {};
export const __voidCollectPrerenderPaths = async () => [];
export const __voidRenderStaticNotFound = async () => new Response(null, { status: 204 });
export const __voidHandleInternalRoute = async () => null;
export const __withRawEnv = (_env, fn) => fn();
`;

/** Build a generated Worker entry for `entryOptions` into `name/worker.mjs`. */
async function buildWorker(
  name: string,
  routes: string,
  entryOptions: Parameters<typeof compileWorkerEntry>[0],
): Promise<string> {
  const directory = join(temporary, name);
  const routesPath = join(temporary, `${name}-routes.ts`);
  const entryPath = join(temporary, `${name}-entry.ts`);
  writeFileSync(routesPath, ROUTE_STUBS + routes);
  writeFileSync(
    entryPath,
    compileWorkerEntry({
      runtimeEnvPath: join(root, 'packages/void/src/runtime/env/runtime.ts'),
      ...entryOptions,
    }),
  );
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'workflow-runtime-fixture',
        resolveId: (id) => (id === 'virtual:void-routes' ? routesPath : null),
      },
    ],
    ssr: { noExternal: true },
    build: {
      outDir: directory,
      emptyOutDir: true,
      ssr: entryPath,
      target: 'esnext',
      rollupOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { entryFileNames: 'worker.mjs', codeSplitting: false },
      },
    },
  });
  return directory;
}

function file(name: string, source: string): string {
  const path = join(temporary, name);
  writeFileSync(path, source);
  return path;
}

describe('Workflows through the generated Worker and a real Workflows engine', () => {
  beforeAll(async () => {
    const definition = file(
      'welcome.ts',
      `
import { defineWorkflow } from ${JSON.stringify(runtimePath)};
const params = { '~standard': { version: 1, vendor: 'test', validate(value) {
  return typeof value?.name === 'string' ? { value } : { issues: [{ message: 'name is required', path: ['name'] }] };
} } };
export const Welcome = defineWorkflow({
  params,
  async run(event, step, { env }) {
    const greeting = await step.do('greet', async () => env.GREETING + ', ' + event.payload.name);
    return { greeting };
  },
});
export default Welcome;
`,
    );
    const output = await buildWorker(
      'valid',
      `
import { Welcome } from ${JSON.stringify(definition)};
export default { async fetch(request) {
  const url = new URL(request.url);
  if (url.pathname === '/start') {
    try {
      const instance = await Welcome.create({ id: url.searchParams.get('id'), params: { name: url.searchParams.get('name') ?? undefined } });
      return Response.json({ id: instance.id });
    } catch (error) {
      return Response.json({ error: error.message }, { status: 400 });
    }
  }
  const instance = await Welcome.get(url.searchParams.get('id'));
  return Response.json(await instance.status());
}};
`,
      {
        workflows: [
          {
            bindingName: 'WORKFLOW_WELCOME',
            className: 'WelcomeWorkflow',
            filePath: definition,
          },
        ],
      },
    );
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        modulesRoot: output,
        scriptPath: join(output, 'worker.mjs'),
        bindings: { GREETING: 'Hello' },
        workflows: { WORKFLOW_WELCOME: { name: 'welcome', className: 'WelcomeWorkflow' } },
      }),
    ) as unknown as Runtime;
  }, 30_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  it('starts an instance from a route and runs its steps with the Worker env', async () => {
    const started = await runtime.dispatchFetch('http://localhost/start?id=first&name=Ada');
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ id: 'first' });

    let status: { status: string; output?: unknown } = { status: 'queued' };
    for (let attempt = 0; attempt < 100 && status.status !== 'complete'; attempt++) {
      const response = await runtime.dispatchFetch('http://localhost/status?id=first');
      status = await response.json<typeof status>();
      if (status.status === 'errored') {
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    expect(status).toMatchObject({ status: 'complete', output: { greeting: 'Hello, Ada' } });
  });

  it('rejects invalid params before starting an instance', async () => {
    const response = await runtime.dispatchFetch('http://localhost/start?id=invalid');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'workflows: invalid params: name: name is required',
    });
  });
});

describe('Workflow environment validation on a cold Worker', () => {
  it.each(['defineWorkflow', 'defineWorkflowEntrypoint'])(
    'prepares async env validators for %s before its first step',
    async (helper) => {
      const envPath = join(root, 'packages/void/src/runtime/env/public.ts');
      const schema = file(
        'env-' + helper + '.ts',
        `
import { defineEnv } from ${JSON.stringify(envPath)};
export default defineEnv({ VALUE: { '~standard': {
  version: 1, vendor: 'test', async validate(value) { return { value: Number(value) }; }
} } });
`,
      );
      const definition = file(
        'cold-' + helper + '.ts',
        `
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { env } from ${JSON.stringify(envPath)};
import { revalidate } from ${JSON.stringify(join(root, 'packages/void/src/runtime/isr/index.ts'))};
import { db, setSession } from ${JSON.stringify(join(root, 'packages/void/src/runtime/db/index.ts'))};
import { defineWorkflow, defineWorkflowEntrypoint } from ${JSON.stringify(runtimePath)};
async function run(event, step) {
  const value = env.VALUE;
  setSession('first-primary');
  return step.do('read', { retries: { limit: 0, delay: 0 } }, async () => {
    setSession('first-primary');
    await revalidate({ all: true });
    return { value: value + 1, sameSession: db.$client === db.$client };
  });
}
${helper === 'defineWorkflow' ? 'export default defineWorkflow({ run });' : 'class Cold extends WorkflowEntrypoint { run(event, step) { return run(event, step); } } export default defineWorkflowEntrypoint({ class: Cold });'}
`,
      );
      const output = await buildWorker(
        'cold-' + helper,
        `export const __VOID_ISR_DEPLOYMENT_ID = 'cold-build';
export const __VOID_ISR_REVALIDATE = 60, __VOID_ISR_PAGES = [], __VOID_ISR_PATH_REVALIDATE = undefined;
export default { fetch: () => new Response() };`,
        {
          isr: { runtimePath: join(root, 'packages/isr/src/runtime.ts') },
          envSchemaModule: { importPath: schema, helperPath: envPath },
          workflows: [{ bindingName: 'COLD', className: 'ColdWorkflow', filePath: definition }],
        },
      );
      const worker = new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: '2026-07-01',
          compatibilityFlags: ['nodejs_compat'],
          modules: true,
          modulesRoot: output,
          scriptPath: join(output, 'worker.mjs'),
          bindings: { VALUE: '41' },
          d1Databases: { DB: 'test' },
          kvNamespaces: ['ISR_CACHE'],
          workflows: { COLD: { name: 'cold', className: 'ColdWorkflow' } },
        }),
      );
      try {
        const { COLD, ISR_CACHE } = await worker.getBindings<{
          COLD: Workflow;
          ISR_CACHE: KVNamespace;
        }>();
        const cachedPage = isrKey('cold-build', 'example.test', '/news');
        await ISR_CACHE.put(cachedPage, 'cached');
        const instance = await COLD.create();
        await expect
          .poll(async () => (await instance.status()).status, {
            timeout: 5000,
          })
          .toMatch(/^(complete|errored)$/);
        expect(await instance.status()).toMatchObject({
          status: 'complete',
          output: { value: 42, sameSession: true },
        });
        expect(await ISR_CACHE.get(cachedPage)).toBeNull();
      } finally {
        await worker.dispose();
      }
    },
  );
});

it.each(['defineWorkflow', 'defineWorkflowEntrypoint'])(
  'uses the same remote KV in a route and %s without an env schema',
  async (helper) => {
    const definition = file(
      'remote-' + helper + '.ts',
      `
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { getRuntimeBinding } from ${JSON.stringify(join(root, 'packages/void/src/runtime/env/runtime.ts'))};
import { defineWorkflow, defineWorkflowEntrypoint } from ${JSON.stringify(runtimePath)};
async function read(step, env) {
  return step.do('read', async () => [
    await env.MY_KV.get('key'), await getRuntimeBinding('MY_KV').get('key'),
  ]);
}
${helper === 'defineWorkflow' ? 'export default defineWorkflow({ run(event, step, {env}) { return read(step, env); } });' : 'class Job extends WorkflowEntrypoint { run(event, step) { return read(step, this.env); } } export default defineWorkflowEntrypoint({class: Job});'}
`,
    );
    const output = await buildWorker(
      'remote-' + helper,
      'export default { async fetch(req, env) { return new Response(await env.MY_KV.get("key")); } };',
      {
        remote: {
          remotePath: join(root, 'packages/void/src/runtime/remote/index.ts'),
          bindingNames: { kv: 'MY_KV' },
        },
        workflows: [{ bindingName: 'JOB', className: 'JobWorkflow', filePath: definition }],
      },
    );
    const worker = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        modulesRoot: output,
        scriptPath: join(output, 'worker.mjs'),
        bindings: {
          __VOID_REMOTE: '1',
          __VOID_PROXY_URL: 'https://proxy.test',
          __VOID_PROJECT_ID: 'test',
          __VOID_TOKEN: 'test',
        },
        kvNamespaces: ['MY_KV'],
        workflows: { JOB: { name: 'job', className: 'JobWorkflow' } },
        outboundService: (request) =>
          request.url === 'https://proxy.test/kv/get'
            ? Response.json('remote')
            : new Response(null, { status: 404 }),
      }),
    );
    try {
      const { JOB, MY_KV } = await worker.getBindings<{ JOB: Workflow; MY_KV: KVNamespace }>();
      await MY_KV.put('key', 'local');
      expect(await (await worker.dispatchFetch('http://localhost/')).text()).toBe('remote');
      const instance = await JOB.create();
      await expect
        .poll(async () => (await instance.status()).status)
        .toMatch(/^(complete|errored)$/);
      expect(await instance.status()).toMatchObject({
        status: 'complete',
        output: ['remote', 'remote'],
      });
    } finally {
      await worker.dispose();
    }
  },
);

describe('convention modules without a definition default export', () => {
  it.each([
    {
      kind: 'workflows',
      source: 'export const Welcome = 1;',
      message:
        'workflows: workflows/missing.ts must default-export defineWorkflow() or defineWorkflowEntrypoint().',
    },
    {
      kind: 'workflows',
      source: 'export default class Welcome {}',
      message:
        'workflows: workflows/missing.ts must default-export defineWorkflow() or defineWorkflowEntrypoint().',
    },
    {
      kind: 'durable-objects',
      source: 'export const Counter = 1;',
      message:
        'durable: durable-objects/missing.ts must default-export defineDurableState() or defineDurableObject().',
    },
    {
      kind: 'durable-objects',
      source: `import { defineDurableState } from ${JSON.stringify(durablePath)};
export const Counter = defineDurableState({ initialState: 0, methods: {} });`,
      message:
        'durable: durable-objects/missing.ts must default-export defineDurableState() or defineDurableObject().',
    },
  ])(
    'fails Worker startup with a clear error for $kind: $source',
    async ({ kind, source, message }) => {
      const name = `${kind}-${Math.random().toString(36).slice(2)}`;
      const definition = join(temporary, name, kind);
      mkdirSync(definition, { recursive: true });
      const filePath = join(definition, 'missing.ts');
      writeFileSync(filePath, source);
      const entry = { bindingName: 'MISSING', className: 'Missing', filePath };
      const output = await buildWorker(
        name,
        'export default { fetch: () => new Response("ok") };',
        kind === 'workflows' ? { workflows: [entry] } : { durableObjects: [entry] },
      );
      const worker = new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: '2026-07-01',
          compatibilityFlags: ['nodejs_compat'],
          modules: true,
          modulesRoot: output,
          scriptPath: join(output, 'worker.mjs'),
        }),
      ) as unknown as Runtime;
      try {
        await expect(worker.dispatchFetch('http://localhost/')).rejects.toThrow(message);
      } finally {
        await worker.dispose().catch(() => {});
      }
    },
    30_000,
  );
});
