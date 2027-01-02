import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isrKey } from '@void/isr/runtime';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { V4WorkerOptions } from 'miniflare';
import { build } from 'vite';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { compileWorkerEntry } from '../../src/router/compile.ts';
import type { WorkerEntryOptions } from '../../src/router/compile.ts';

const runtime = (file: string) => join(import.meta.dirname, '../../src/runtime', file + '.ts');
const workflows = JSON.stringify(runtime('workflows/index'));
type LocalBindings = Pick<
  V4WorkerOptions,
  'bindings' | 'kvNamespaces' | 'd1Databases' | 'outboundService'
>;

/** Bundle the generated Worker with a route and one local definition, then run it in workerd. */
async function startWorker(options: {
  definition: string;
  directory?: 'workflows' | 'durableObjects';
  routes?: string;
  entry?: WorkerEntryOptions;
  local?: LocalBindings;
  envSchema?: string;
  separateWorkflowOwner?: boolean;
}): Promise<Miniflare> {
  const root = await mkdtemp(join(tmpdir(), 'void-workflow-runtime-'));
  onTestFinished(async () => await rm(root, { recursive: true, force: true }));
  const filePath = join(root, 'job.ts');
  const routes = join(root, 'routes.ts');
  const entry = join(root, 'entry.ts');
  await writeFile(filePath, options.definition);
  await writeFile(
    routes,
    `
export const scheduled = async () => {}, __voidCollectPrerenderPaths = () => [];
export const __voidRenderStaticNotFound = () => new Response(), __voidHandleInternalRoute = () => null;
export const __voidDevAuth = undefined;
export const __voidFileList = { files: {}, policies: [] };
export const __voidFiles = { answers: () => false, isBuildFile: () => false };
export const __withRawEnv = (_env, fn) => fn();
${options.routes ?? 'export default { fetch: () => new Response() };'}`,
  );
  const envFile = join(root, 'env.ts');
  if (options.envSchema) {
    await writeFile(envFile, options.envSchema);
  }
  await writeFile(
    entry,
    compileWorkerEntry({
      runtimeEnvPath: runtime('env/runtime'),
      [options.directory ?? 'workflows']: [{ bindingName: 'JOB', className: 'Job', filePath }],
      ...(options.envSchema && {
        envSchemaModule: { importPath: envFile, helperPath: runtime('env/public') },
      }),
      ...options.entry,
    }),
  );
  await build({
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: { 'virtual:void-routes': routes } },
    ssr: { noExternal: true },
    build: {
      outDir: join(root, 'dist'),
      ssr: entry,
      target: 'esnext',
      rollupOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { entryFileNames: 'worker.mjs', codeSplitting: false },
      },
    },
  });
  const application = {
    compatibilityDate: '2026-07-01',
    compatibilityFlags: ['nodejs_compat'],
    modules: true as const,
    modulesRoot: join(root, 'dist'),
    scriptPath: join(root, 'dist/worker.mjs'),
    ...(options.directory === undefined && {
      workflows: { JOB: { name: 'job', className: 'Job' } },
    }),
    ...options.local,
  };
  const worker = new Miniflare(
    convertV4MiniflareOptions(
      options.separateWorkflowOwner
        ? {
            workers: [
              {
                ...application,
                name: 'app',
                workflows: { JOB: { name: 'job', className: 'Bridge', scriptName: 'owner' } },
              },
              {
                name: 'owner',
                compatibilityDate: application.compatibilityDate,
                modules: true,
                script: `import { WorkflowEntrypoint } from 'cloudflare:workers';
export class Bridge extends WorkflowEntrypoint {
  run(event, step) { return this.env.APP.runVoidWorkflow('Job', event, step); }
}
export default { fetch() { return new Response(); } };`,
                serviceBindings: { APP: 'app' },
                workflows: { JOB: { name: 'job', className: 'Bridge' } },
              },
            ],
          }
        : application,
    ),
  );
  try {
    await worker.ready;
  } catch (error) {
    await worker.dispose().catch(() => {});
    throw error;
  }
  onTestFinished(() => worker.dispose());
  return worker;
}

async function expectOutput(instance: WorkflowInstance, output: unknown): Promise<void> {
  await expect.poll(async () => (await instance.status()).status).toMatch(/^(complete|errored)$/);
  expect(await instance.status()).toMatchObject({ status: 'complete', output });
}

it('runs durable steps through the platform owner with the application’s bindings', async () => {
  const worker = await startWorker({
    separateWorkflowOwner: true,
    local: { bindings: { VALUE: 'tenant value' } },
    definition: `import { defineWorkflow } from ${workflows};
export default defineWorkflow({
  async run(event, step, { env }) {
    const before = await step.do('read tenant binding', async () => env.VALUE);
    const resumed = await step.waitForEvent('wait', { type: 'resume', timeout: '1 minute' });
    return [event.payload, before, resumed.payload];
  }
});`,
    routes: `import Job from './job.ts';
export default { async fetch() { return new Response((await Job.create({ params: 'start' })).id); } };`,
  });
  const id = await (await worker.dispatchFetch('http://localhost/start')).text();
  const { JOB } = await worker.getBindings<{ JOB: Workflow }>('app');
  const instance = await JOB.get(id);
  await instance.sendEvent({ type: 'resume', payload: 'done' });
  await expectOutput(instance, ['start', 'tenant value', 'done']);
});

it.each(['callback', 'native'])(
  'prepares cold %s runs and a fresh D1 session per step',
  async (form) => {
    const env = JSON.stringify(runtime('env/public'));
    const worker = await startWorker({
      envSchema: `import { defineEnv } from ${env};
export default defineEnv({ VALUE: { '~standard': {
  version: 1, vendor: 'test', async validate(value) { return { value: Number(value) }; }
} } });`,
      definition: `
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { defineWorkflow, defineWorkflowEntrypoint } from ${workflows};
import { env } from ${env};
import { db, setSession } from ${JSON.stringify(runtime('db/index'))};
import { revalidate } from ${JSON.stringify(runtime('isr/index'))};
async function run(event, step) {
  const value = env.VALUE;
  setSession('first-primary');
  return step.do('read', { retries: { limit: 0, delay: 0 } }, async () => {
    setSession('first-primary');
    await revalidate({ all: true });
    return { value: value + event.payload.increment, sameSession: db.$client === db.$client };
  });
}
${
  form === 'callback'
    ? `const params = { '~standard': { version: 1, vendor: 'test', async validate({ increment }) { return typeof increment === 'string' ? { value: { increment: Number(increment) } } : { issues: [{ message: 'expected increment string' }] }; } } };
export default defineWorkflow({ params, run });`
    : 'class Job extends WorkflowEntrypoint { run(event, step) { return run(event, step); } } export default defineWorkflowEntrypoint({ class: Job });'
}`,
      routes: `import Job from './job.ts';
export const __VOID_ISR_DEPLOYMENT_ID = 'build', __VOID_ISR_REVALIDATE = 60, __VOID_ISR_PAGES = [], __VOID_ISR_PATH_REVALIDATE = undefined;
export default { async fetch() { const instance = await Job.create({ params: { increment: ${JSON.stringify(form === 'callback' ? '2' : 2)} } }); return new Response((await Job.get(instance.id)).id); } };`,
      entry: { isr: { runtimePath: join(import.meta.dirname, '../../../isr/src/runtime.ts') } },
      local: {
        bindings: { VALUE: '41' },
        d1Databases: { DB: 'test' },
        kvNamespaces: ['ISR_CACHE'],
      },
    });
    const { JOB, ISR_CACHE } = await worker.getBindings<{
      JOB: Workflow;
      ISR_CACHE: KVNamespace;
    }>();
    const key = isrKey('build', 'example.test', '/news');
    await ISR_CACHE.put(key, 'cached');
    await expectOutput(await JOB.create({ params: { increment: form === 'callback' ? '2' : 2 } }), {
      value: 43,
      sameSession: true,
    });
    expect(await ISR_CACHE.get(key)).toBeNull();
    if (form === 'callback') {
      await ISR_CACHE.put(key, 'keep');
      const invalid = await JOB.create({ params: { increment: 2 } });
      await expect.poll(async () => (await invalid.status()).status).toBe('errored');
      expect((await invalid.status()).error?.message).toContain('expected increment string');
      expect(await ISR_CACHE.get(key)).toBe('keep');
    }
    const id = await (await worker.dispatchFetch('http://localhost/start')).text();
    await expectOutput(await JOB.get(id), { value: 43, sameSession: true });
  },
);

it.each(['callback', 'native'])(
  'exposes remote KV to %s steps without an env schema',
  async (form) => {
    const worker = await startWorker({
      definition: `import { WorkflowEntrypoint } from 'cloudflare:workers';
import { defineWorkflow, defineWorkflowEntrypoint } from ${workflows};
import { getRuntimeBinding } from ${JSON.stringify(runtime('env/runtime'))};
function read(env, step) {
  return step.do('read', async () => [await env.MY_KV.get('key'), await getRuntimeBinding('MY_KV').get('key')]);
}
${
  form === 'callback'
    ? 'export default defineWorkflow({ run(event, step, { env }) { return read(env, step); } });'
    : 'class Job extends WorkflowEntrypoint { run(event, step) { return read(this.env, step); } } export default defineWorkflowEntrypoint({ class: Job });'
}`,
      routes:
        'export default { async fetch(req, env) { return new Response(await env.MY_KV.get("key")); } };',
      entry: { remote: { remotePath: runtime('remote/index'), bindingNames: { kv: 'MY_KV' } } },
      local: {
        bindings: {
          __VOID_REMOTE: '1',
          __VOID_PROXY_URL: 'https://proxy.test',
          __VOID_PROJECT_ID: 'test',
          __VOID_TOKEN: 'test',
        },
        kvNamespaces: ['MY_KV'],
        outboundService: (request) =>
          request.url === 'https://proxy.test/kv/get'
            ? Response.json('remote')
            : new Response(null, { status: 404 }),
      },
    });
    const { JOB, MY_KV } = await worker.getBindings<{ JOB: Workflow; MY_KV: KVNamespace }>();
    await MY_KV.put('key', 'local');
    expect(await (await worker.dispatchFetch('http://localhost/')).text()).toBe('remote');
    await expectOutput(await JOB.create(), ['remote', 'remote']);
  },
);

it.each([
  [
    'workflows',
    'workflows/job.ts must default-export defineWorkflow() or defineWorkflowEntrypoint()',
  ],
  [
    'durableObjects',
    'durable-objects/job.ts must default-export defineDurableState() or defineDurableObject()',
  ],
] as const)(
  'diagnoses a missing %s default export at Worker startup',
  async (directory, message) => {
    await expect(startWorker({ directory, definition: 'export const Job = 1;' })).rejects.toThrow(
      message,
    );
  },
);
