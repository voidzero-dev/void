import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { within } from '@void/deploy-core/async';
import { SHARED_CACHE_POLICY_VERSION } from '@void/isr/core';
import { eq } from 'drizzle-orm';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { AssetDigestError, computeAssetHash } from '../../src/assets.ts';
import { R2_CALLS_AWAITING_HEADERS, countR2Calls } from '../../src/concurrency.ts';
import { createDeployment, getDeployment, getProjectResources } from '../../src/db.ts';
import {
  CUTOVER_RECOVERY_STALE_MS,
  cutoverIntentKey,
  cutoverReadyKey,
  databaseTimestampMs,
} from '../../src/deploy/recovery.ts';
import {
  DEPLOYMENT_COMPENSATION_RESERVE_MS,
  DEPLOYMENT_CUTOVER_MS,
  DEPLOYMENT_INVOCATION_MS,
  deploymentInputModule,
  getDeploymentOperation,
  processDeploymentBatch,
} from '../../src/deployment-execution.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { InvocationBudget } from '../../src/invocation-budget.ts';
import { createIsrStore } from '../../src/isr-store.ts';
import { materializeDurableSnapshots } from '../../src/operator/durable-snapshot-operations.ts';
import { decryptPlatformCredential, encryptPlatformCredential } from '../../src/project-secrets.ts';
import {
  DURABLE_SNAPSHOT_COPY_CONCURRENCY,
  HOST_MOVES_AT_ONCE,
  durableObjectWorkerName,
  deleteManagedDurableObject,
  loadStoredWorkerModules,
  reconcileManagedDurableObjects,
  storeDurableObjectSnapshot,
} from '../../src/provisioning/durable-objects.ts';
import { SNAPSHOT_PUT_ATTEMPTS } from '../../src/provisioning/durable-snapshot.ts';
import { sandboxControllerWorkerName } from '../../src/provisioning/sandbox-controller.ts';
// oxlint-disable-next-line import/no-namespace -- The test stands in for the Workflows API.
import * as workflows from '../../src/provisioning/workflows.ts';
import {
  advanceProxyTokenRotation,
  requestProxyTokenRotation,
} from '../../src/proxy-token-rotation.ts';
import { settleDeploymentForSandboxDrain } from '../../src/routes/deploy.ts';
import {
  deploymentOperations,
  deployments,
  projects,
  resources,
  securityScans,
  users,
} from '../../src/schema.ts';
import { prepareSecurityScanInputFiles } from '../../src/security/input/prepare.ts';
import type { DeployManifest } from '../../src/types.ts';
import {
  BUNDLE_SWEEP_SUBREQUEST_BUDGET,
  FAILED_BUNDLE_GRACE_MS,
  sweepEndedDeploymentBundles,
} from '../../src/worker-bundle-sweep.ts';
import {
  WORKER_MODULE_PROTECTION_MS,
  collectWorkerModules,
  sweepOrphanWorkerModuleStores,
  writeWorkerModuleIndex,
} from '../../src/worker-modules.ts';
import {
  DURABLE_OBJECT_UPLOAD_OUT_OF_TIME,
  DURABLE_SNAPSHOT_BUDGET_MS,
  WORKER_UPLOAD_BUDGET_MS,
  WORKER_UPLOAD_IDLE_MS,
  WORKER_UPLOAD_MIN_ATTEMPT_MS,
} from '../../src/worker-upload.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces the upload budget.
import * as workerUpload from '../../src/worker-upload.ts';

/** Settles with `promise`, or rejects once `signal` aborts, as a Workers fetch does. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  promise.catch(() => {});
  return signal ? within(signal, () => promise) : promise;
}
import {
  cfSuccess,
  clearTables,
  createTestProject,
  createOperatorToken,
  createTestUser,
  mockCfApi,
  readAllEvents,
  setupEnv,
  skipOrphanSweepDelay,
  stageUploadedAsset,
  teardownEnv,
  retryAssetUploadsAtOnce,
  trackHeldAssetBytes,
} from './helpers.ts';
import type { TestEnv, MockCfApiHandle } from './helpers.ts';
import { insertRunningScan, saveSecurityPolicy, securityBindings } from './security-fixtures.ts';
import { withoutSourcesContent } from './security-input-fixtures.ts';

let env: TestEnv;
let user: Awaited<ReturnType<typeof createTestUser>>;
let project: Awaited<ReturnType<typeof createTestProject>>;
let provider: MockCfApiHandle;
let failPublication = false;
// Take the body of a Durable Object upload, then never answer it.
let stallPublication = false;
let stalled = false;
const runtimeFetch = globalThis.fetch;
const writes: Array<{
  name: string;
  metadata: Record<string, unknown>;
  modules: Record<string, string>;
}> = [];
const binding = {
  bindingName: 'WORKSPACE',
  className: 'WorkspaceDurableObject',
  storage: 'sqlite' as const,
};
/** One more class than move at once, so a pass moves its hosts in two batches. */
const twoBatches = Array.from({ length: HOST_MOVES_AT_ONCE + 1 }, (_, index) => ({
  ...binding,
  bindingName: `CLASS_${index}`,
  className: `Class${index}DurableObject`,
}));

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  user = await createTestUser(env.db, 'durable-owner', 'github', undefined, 'solo');
  project = await createTestProject(env.db, user.id);
  failPublication = false;
  stallPublication = false;
  stalled = false;
  writes.length = 0;
  provider = mockCfApi();
  const original = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://api.cloudflare.com/')) {
      return runtimeFetch(input, init);
    }
    const name = /\/scripts\/([^/?]+)/.exec(url)?.[1];
    if (
      name?.startsWith('void-do-') &&
      (url.endsWith('/bindings') || url.endsWith('/settings')) &&
      !provider.state.hostScripts.has(name)
    ) {
      if (url.endsWith('/bindings')) {
        return cfSuccess([]);
      }
      return Response.json(
        { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
        { status: 404 },
      );
    }
    if (
      name?.startsWith('void-do-') &&
      url.endsWith('/settings') &&
      (init?.method ?? 'GET') === 'GET'
    ) {
      return cfSuccess({ bindings: provider.state.hostScripts.get(name)!.bindings });
    }
    if (stallPublication && init?.method === 'PUT' && name?.startsWith('void-do-')) {
      await new Response(init.body).arrayBuffer();
      stalled = true;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init.signal!;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const response = await original(input, init);
    if (init?.method === 'PUT' && init.body instanceof FormData && response.ok && name) {
      const metadata = JSON.parse(await (init.body.get('metadata') as Blob).text()) as Record<
        string,
        unknown
      >;
      const modules: Record<string, string> = {};
      for (const [part, value] of init.body) {
        if (part !== 'metadata' && value instanceof Blob) {
          modules[part] = await value.text();
        }
      }
      writes.push({ name, metadata, modules });
      // Simulate a write committed by Cloudflare whose acknowledgement is lost.
      if (
        failPublication &&
        name.startsWith('void-do-') &&
        JSON.stringify(metadata).includes('__VOID_DURABLE_DEPLOYMENT') &&
        JSON.stringify(metadata).includes('dpl_')
      ) {
        failPublication = false;
        throw new Error('connection lost after Durable Object publication');
      }
      return cfSuccess({});
    }
    if (init?.method === 'DELETE' && name?.startsWith('void-do-') && response.ok) {
      return cfSuccess(null);
    }
    return response;
  });
});
afterEach(() => {
  // A test that times out never reaches its own cleanup.
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const realSetTimeout = globalThis.setTimeout;
/**
 * Move fake time forward until `settled`, letting real I/O run between steps:
 * a fixed number of steps can end before a slow runner reaches the timer the
 * test is waiting for.
 */
async function advanceUntilSettled(settled: () => boolean, stepMs = 1000): Promise<void> {
  for (let step = 0; step < 5000 && !settled(); step++) {
    await new Promise((resolve) => {
      realSetTimeout(resolve, 5);
    });
    await vi.advanceTimersByTimeAsync(stepMs);
  }
}

function deployBody(
  code = 'one',
  customBindings = [binding],
  extra: Partial<DeployManifest> = {},
  assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {},
  extraModules: Record<string, string> = {},
) {
  const manifest: DeployManifest = {
    version: customBindings.length ? 4 : 3,
    assetManifestVersion: 2,
    bindings: {},
    type: 'void',
    compatibilityDate: '2026-10-01',
    ...(customBindings.length ? { durableObjects: { bindings: customBindings } } : {}),
    ...extra,
  };
  const increment = code === 'two' ? 2 : 1;
  const source = `import { DurableObject } from 'cloudflare:workers';
    ${customBindings
      .map(
        ({ className }) => `export class ${className} extends DurableObject {
      async increment() { const next = (await this.ctx.storage.get('count') ?? 0) + ${increment}; await this.ctx.storage.put('count', next); return next; }
    }`,
      )
      .join('\n')}
    export default {async fetch(request,env){ return Response.json({code: ${JSON.stringify(code)}, value: await env.WORKSPACE.getByName('workspace').increment()}); }};`;
  const workerFiles: Record<string, string> = { 'index.js': btoa(source) };
  for (const [name, code] of Object.entries(extraModules)) {
    workerFiles[name] = btoa(code);
  }
  return { manifest, assetManifest, workerFiles };
}

async function deploy(...args: Parameters<typeof deployBody>) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(deployBody(...args)),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
  );
  const events = (await readAllEvents(response)) as Array<{
    event: string;
    message?: string;
    deployment?: string;
    deploymentId?: string;
  }>;
  const done = events.find((event) => event.event === 'done');
  return { response, events, id: done?.deployment };
}

/** Cloudflare's asset hash, which the upload checks every asset against. */
function assetHash(bytes: Uint8Array, path: string): string {
  return computeAssetHash(bytes.slice().buffer, path);
}

/** The content-addressed store key of one module's source. */
function storeKey(source: string): string {
  return `worker-modules/${project.id}/${createHash('sha256').update(source).digest('hex')}`;
}

async function stored(id: string): Promise<DeployManifest> {
  return JSON.parse((await getDeployment(env.db, id))!.manifest!) as DeployManifest;
}
async function rollback(id: string) {
  return app.fetch(
    new Request(`http://localhost/projects/${project.id}/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deploymentId: id }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
  );
}
/** Counts the transactions that currently hold the project row lock. */
/** Count the project locks held. `beforeTransaction` runs as each transaction starts. */
function trackProjectLocks(beforeTransaction?: () => void) {
  const state = { held: 0 };
  const transaction = env.db.transaction.bind(env.db);
  vi.spyOn(env.db, 'transaction').mockImplementation(
    async (run: Parameters<typeof transaction>[0], config?: Parameters<typeof transaction>[1]) => {
      beforeTransaction?.();
      return transaction(async (tx) => {
        const execute = tx.execute.bind(tx);
        let locked = false;
        vi.spyOn(tx, 'execute').mockImplementation((async (
          query: Parameters<typeof execute>[0],
        ) => {
          const text = JSON.stringify(query);
          if (!locked && text.includes('FROM projects') && text.includes('FOR UPDATE')) {
            locked = true;
            state.held++;
          }
          return execute(query);
        }) as typeof tx.execute);
        try {
          return await run(tx);
        } finally {
          if (locked) {
            state.held--;
          }
        }
      }, config);
    },
  );
  return state;
}

/**
 * A time past the grace period of every deployment that has ended so far. The
 * cutoff has millisecond precision and PostgreSQL timestamps finer, so a row
 * written in the same millisecond would not count as older without the margin.
 */
function afterGrace(): number {
  return Date.now() + FAILED_BUNDLE_GRACE_MS + 1000;
}

/**
 * Sweep until a whole walk over every bundle prefix, including those earlier
 * tests left behind, deletes nothing.
 */
async function sweepBundles(now?: number) {
  let removedThisWalk = 0;
  for (let call = 0; call < 50; call++) {
    removedThisWalk += await sweepEndedDeploymentBundles(
      env.STATIC_ASSETS_R2,
      env.ROUTING,
      env.db,
      now,
    );
    if ((await env.ROUTING.get('worker-bundle-sweep:v2')) === null) {
      if (removedThisWalk === 0) {
        return;
      }
      removedThisWalk = 0;
    }
  }
  throw new Error('The bundle sweep did not finish.');
}

/**
 * Holds every read of the project's shared assets open until the test settles
 * it, and counts the work a restore does after `settleLate` releases them:
 * fallback reads it starts and bodies it reads.
 */
function holdAssetReads() {
  const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
  const held = new Map<
    string,
    { resolve: (value: R2ObjectBody | null) => void; reject: (error: unknown) => void }
  >();
  const late = { fallbacks: 0, bodies: 0 };
  let settled = false;
  vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(
    async (key: string, options?: R2GetOptions) => {
      if (key.startsWith(`assets/${project.id}/`)) {
        return new Promise<R2ObjectBody | null>((resolve, reject) => {
          held.set(key, { resolve, reject });
        });
      }
      if (settled && key.includes('/durable/assets/')) {
        late.fallbacks++;
      }
      return get(key, options);
    },
  );
  return {
    held,
    late,
    /** Answers every held read: present assets with their object, the rest with null. */
    async settleLate() {
      settled = true;
      for (const [key, { resolve }] of held) {
        const object = await get(key);
        if (object) {
          const arrayBuffer = object.arrayBuffer.bind(object);
          object.arrayBuffer = () => {
            late.bodies++;
            return arrayBuffer();
          };
        }
        resolve(object);
      }
      // Everything a released read starts begins before the next macrotask.
      await setImmediate();
    },
  };
}

function currentRelease(worker: string) {
  return provider.state.hostScripts
    .get(worker)
    ?.bindings.find((value) => value.name === '__VOID_DURABLE_DEPLOYMENT')?.text;
}

describe('managed native Durable Objects', () => {
  it.each(['before', 'after'])(
    'recovers an R2 failure %s writing a release module',
    async (phase) => {
      const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
      let failed = false;
      vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
        if (!failed && key.startsWith('worker-modules/')) {
          failed = true;
          if (phase === 'after') {
            await put(key, value, options);
          }
          throw new Error('put: internal error (10001)');
        }
        return put(key, value, options);
      });
      const result = await deploy();
      expect(failed).toBe(true);
      expect(result.id).toBeDefined();
      expect((await getDeployment(env.db, result.id!))?.status).toBe('live');
    },
  );

  // Many small modules, as a bundle with per-file source maps has.
  const chunks = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `chunk-${index}.js`,
        `export const chunk${index} = ${index};`,
      ]),
    );
  // The application Worker; the class host Worker is published before the snapshot.
  const applicationUploads = () =>
    provider.mock.calls.filter(
      ([input, init]) =>
        String(input).includes('/dispatch/namespaces/') &&
        /\/scripts\/(?!void-do-)[^/]+$/.test(String(input)) &&
        init?.method === 'PUT',
    ).length;

  it('reports the release snapshot before the Worker upload', async () => {
    const result = await deploy('one', [binding], {}, {}, chunks(3));
    expect(result.id).toBeDefined();
    const names = result.events.map((event) => event.event);
    expect(result.events).toContainEqual(
      expect.objectContaining({ event: 'snapshot', modules: 4 }),
    );
    expect(names.indexOf('worker_upload')).toBeLessThan(names.indexOf('snapshot'));
    expect(names.indexOf('snapshot')).toBeLessThan(names.indexOf('snapshot_done'));
    expect(names.indexOf('snapshot_done')).toBeLessThan(names.indexOf('worker_upload_done'));
  });

  it('binds class hosts to the project Sandbox controller when a deploy changes the image', async () => {
    const sandbox = (image: string): NonNullable<DeployManifest['sandbox']> => ({
      controllerProtocol: 2,
      bindingName: 'SANDBOX',
      className: 'Sandbox',
      containerName: 'void-sandbox',
      image: `registry.cloudflare.com/account/code-sandbox@sha256:${image.repeat(64)}`,
      instanceType: 'lite',
      maxInstances: 20,
      migrations: [{ tag: 'sandbox-v1', newSqliteClasses: ['Sandbox'] }],
    });
    const first = await deploy('one', [binding], { sandbox: sandbox('a') });
    expect(first.id).toBeDefined();
    // A new image prerenders with a candidate controller of its own.
    const second = await deploy('two', [binding], { sandbox: sandbox('b') });
    expect(second.id).toBeDefined();

    const host = provider.state.hostScripts.get(
      await durableObjectWorkerName(project.id, binding.className),
    );
    const projectController = sandboxControllerWorkerName(project.id, first.id!);
    expect(host?.bindings.find(({ name }) => name === '__VOID_SANDBOX')?.service).toBe(
      projectController,
    );
    expect(
      provider.state.hostScripts
        .get(`user-${project.slug}-${second.id}`)
        ?.bindings.find(({ name }) => name === '__VOID_SANDBOX')?.service,
    ).toBe(projectController);
    // Nothing binds the candidate once the deploy is live, so it is deleted.
    expect(
      provider.state.hostScripts.has(sandboxControllerWorkerName(project.id, second.id!)),
    ).toBe(false);
  });

  it('does not report a release snapshot for an ordinary app', async () => {
    const result = await deploy('plain', [], {}, {}, chunks(3));
    expect(result.id).toBeDefined();
    expect(result.events.map((event) => event.event)).not.toContain('snapshot');
  });

  it('copies a few release modules at a time and keeps their order', async () => {
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    const indexes = new Map(
      Array.from({ length: 12 }, (_, index) => [
        storeKey(`export const chunk${index} = ${index};`),
        index,
      ]),
    );
    let inFlight = 0;
    let most = 0;
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (!key.startsWith('worker-modules/')) {
        return put(key, value, options);
      }
      inFlight++;
      most = Math.max(most, inFlight);
      try {
        // Later modules finish first, so completion order differs from module order.
        const index = indexes.get(key) ?? 0;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20 - index);
        });
        return await put(key, value, options);
      } finally {
        inFlight--;
      }
    });
    const result = await deploy('one', [binding], {}, {}, chunks(12));
    expect(result.id).toBeDefined();
    expect(most).toBe(DURABLE_SNAPSHOT_COPY_CONCURRENCY);
    const stored = await loadStoredWorkerModules(env, project.id, result.id!);
    expect(stored.map((module) => module.name)).toEqual(['index.js', ...Object.keys(chunks(12))]);
  });

  it('stops copying release modules after one copy fails', async () => {
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    const copied: Array<string> = [];
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (key.startsWith('worker-modules/')) {
        copied.push(key);
        if (key === storeKey('export const chunk1 = 1;')) {
          // A different object already holds the key, so the conditional
          // write is refused and the copy fails without a retry.
          await put(key, 'export const changed = true;');
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });
      }
      return put(key, value, options);
    });
    const result = await deploy('one', [binding], {}, {}, chunks(30));
    // Copies that kept going would show up here.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 700);
    });
    expect(result.events.at(-1)).toMatchObject({ event: 'error', step: 'worker_upload' });
    // The copies already started when it failed, and no more: the first wave,
    // plus one from each other worker that finished alongside the failing copy.
    expect(copied.length).toBeLessThanOrEqual(2 * DURABLE_SNAPSHOT_COPY_CONCURRENCY - 1);
    expect(applicationUploads()).toBe(0);
  });

  it('fails a release snapshot that runs past its time limit instead of waiting for every copy', async () => {
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    const now = Date.now.bind(Date);
    let offset = 0;
    let copies = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (key.startsWith('worker-modules/')) {
        copies++;
        // Each copy takes 20 seconds.
        offset += 20_000;
      }
      return put(key, value, options);
    });
    const result = await deploy('one', [binding], {}, {}, chunks(39));
    expect(result.id).toBeUndefined();
    expect(result.events.at(-1)).toMatchObject({
      event: 'error',
      step: 'worker_upload',
      message: `Saving the release snapshot did not finish within ${DURABLE_SNAPSHOT_BUDGET_MS / 60_000} minutes. Deploy again.`,
    });
    expect(copies).toBe(DURABLE_SNAPSHOT_BUDGET_MS / 20_000);
    expect(applicationUploads()).toBe(0);
  });

  it('ends a release snapshot copy that never returns at the time limit', async () => {
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    let hung = false;
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (key === storeKey('export const chunk1 = 1;')) {
        hung = true;
        return new Promise<never>(() => {});
      }
      return put(key, value, options);
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      let outcome: Awaited<ReturnType<typeof deploy>> | undefined;
      const settled = deploy('one', [binding], {}, {}, chunks(3)).then(
        (value) => (outcome = value),
      );
      await vi.waitFor(() => expect(hung).toBe(true));
      await vi.advanceTimersByTimeAsync(DURABLE_SNAPSHOT_BUDGET_MS);
      await vi.waitFor(() => expect(outcome).toBeDefined());
      await settled;
      expect(outcome!.events.at(-1)).toMatchObject({
        event: 'error',
        step: 'worker_upload',
        message: expect.stringContaining('Deploy again.'),
      });
      expect(applicationUploads()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies only changed modules into the shared store on a redeploy', async () => {
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    const copies: Array<string> = [];
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (key.startsWith('worker-modules/')) {
        copies.push(key);
      }
      return put(key, value, options);
    });
    const first = await deploy('one', [binding], {}, {}, chunks(5));
    expect(first.id).toBeDefined();
    expect(copies).toHaveLength(6);
    copies.length = 0;
    const second = await deploy('two', [binding], {}, {}, chunks(5));
    expect(second.id).toBeDefined();
    expect(copies).toEqual([storeKey(atob(deployBody('two').workerFiles['index.js']))]);
    expect(
      (
        await env.STATIC_ASSETS_R2.list({
          prefix: `worker-bundles/${project.id}/${second.id}/durable/modules/`,
        })
      ).objects,
    ).toEqual([]);
    const index = await (await env.STATIC_ASSETS_R2.get(
      `worker-bundles/${project.id}/${second.id}/modules.json`,
    ))!.json<{ modules: Array<string> }>();
    expect(index.modules).toHaveLength(6);
    // A rollback replays the first release from the shared store.
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect((await rollback(first.id!)).status).toBe(200);
    expect(currentRelease(worker)).toBe(first.id);
    expect(writes.filter((write) => write.name === worker).at(-1)!.modules['chunk-4.js']).toBe(
      'export const chunk4 = 4;',
    );
  });

  it('stores a release from modules the CLI put in the store without copying them', async () => {
    const body = deployBody('one', [binding], {}, {}, chunks(2));
    const files = Object.entries(body.workerFiles).map(([name, base64]) => {
      const text = atob(base64);
      return {
        name,
        text,
        size: new TextEncoder().encode(text).byteLength,
        sha256: createHash('sha256').update(text).digest('hex'),
        md5: createHash('md5').update(text).digest('hex'),
      };
    });
    const urls = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/worker-upload-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modules: files.map(({ name, size, sha256, md5 }) => ({ name, size, sha256, md5 })),
          store: true,
        }),
      }),
      env,
    );
    expect(urls.status).toBe(200);
    const { id, uploads } = await urls.json<{ id: string; uploads: Record<string, unknown> }>();
    expect(Object.keys(uploads)).toHaveLength(3);
    for (const file of files) {
      await env.STATIC_ASSETS_R2.put(storeKey(file.text), file.text);
    }
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    const copies: Array<string> = [];
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (key.startsWith('worker-modules/')) {
        copies.push(key);
      }
      return put(key, value, options);
    });
    const { workerFiles: _inline, ...rest } = body;
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...rest,
          workerInput: {
            id,
            modules: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
            store: true,
          },
        }),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
    const events = (await readAllEvents(response)) as Array<{ event: string; deployment?: string }>;
    const done = events.find((event) => event.event === 'done');
    expect(done?.deployment).toBeDefined();
    expect(copies).toEqual([]);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect(currentRelease(worker)).toBe(done!.deployment);
    expect(writes.filter((write) => write.name === worker).at(-1)!.modules['chunk-1.js']).toBe(
      'export const chunk1 = 1;',
    );
  });

  it('copies stored releases back to the layout older platforms read', async () => {
    const first = await deploy('one', [binding], {}, {}, chunks(2));
    const second = await deploy('two', [binding], {}, {}, chunks(2));
    const admin = await createTestUser(
      env.db,
      'durable-operator',
      'github',
      undefined,
      'free',
      'admin',
    );
    const token = await createOperatorToken(env.db, admin);
    const materialize = async (body: Record<string, unknown>) => {
      const response = await app.fetch(
        new Request('http://localhost/operator/v1/system/materialize-durable-snapshots', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
      );
      return {
        status: response.status,
        result: await response.json<{ missing: number; complete: boolean; failed: number }>(),
      };
    };
    const legacy = (id: string, name: string) =>
      `worker-bundles/${project.id}/${id}/durable/modules/${name}`;

    const plan = await materialize({ dryRun: true });
    expect(plan).toMatchObject({ status: 200, result: { missing: 6, complete: true, failed: 0 } });
    expect(await env.STATIC_ASSETS_R2.head(legacy(first.id!, 'index.js'))).toBeNull();

    expect(await materialize({})).toMatchObject({
      status: 200,
      result: { missing: 6, complete: true, failed: 0 },
    });
    for (const id of [first.id!, second.id!]) {
      const body = deployBody(id === first.id ? 'one' : 'two', [binding], {}, {}, chunks(2));
      for (const [name, source] of Object.entries(body.workerFiles)) {
        expect(await (await env.STATIC_ASSETS_R2.get(legacy(id, name)))?.text()).toBe(atob(source));
      }
    }
    expect((await materialize({ dryRun: true })).result.missing).toBe(0);
  });

  it('resumes a release whose copies run past the call budget', async () => {
    const release = await deploy('one', [binding], {}, {}, chunks(2));
    const bindings = env as unknown as ApiEnv['Bindings'];
    const runs: Array<{ copied: number; complete: boolean; nextCursor: string | null }> = [];
    let cursor: string | undefined;
    do {
      // A spent budget still starts one copy, so each call makes progress.
      const result = await materializeDurableSnapshots(env.db, bindings, { cursor, budgetMs: 0 });
      runs.push({
        copied: result.copied,
        complete: result.complete,
        nextCursor: result.nextCursor,
      });
      cursor = result.nextCursor ?? undefined;
    } while (cursor && runs.length < 10);

    expect(runs).toEqual([
      { copied: 1, complete: false, nextCursor: release.id },
      { copied: 1, complete: false, nextCursor: release.id },
      { copied: 1, complete: true, nextCursor: null },
    ]);
    const body = deployBody('one', [binding], {}, {}, chunks(2));
    for (const [name, source] of Object.entries(body.workerFiles)) {
      const key = `worker-bundles/${project.id}/${release.id}/durable/modules/${name}`;
      expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe(atob(source));
    }
  });

  it('resumes at a release whose module copies failed', async () => {
    const release = await deploy('one', [binding], {}, {}, chunks(2));
    const bindings = env as unknown as ApiEnv['Bindings'];
    // R2 refuses every attempt to copy one module during the first call.
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    let failing = true;
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (failing && key.endsWith('/durable/modules/chunk-0.js')) {
        throw new Error('put: internal error (10001)');
      }
      return put(key, value, options);
    });

    const failed = await materializeDurableSnapshots(env.db, bindings);
    expect(failed).toMatchObject({ failed: 1, complete: false, nextCursor: release.id });

    failing = false;
    const resumed = await materializeDurableSnapshots(env.db, bindings, {
      cursor: failed.nextCursor!,
    });
    expect(resumed).toMatchObject({ failed: 0, complete: true, nextCursor: null });
    const key = `worker-bundles/${project.id}/${release.id}/durable/modules/chunk-0.js`;
    expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe('export const chunk0 = 0;');
  });

  it('moves its cursor past a release whose source module is missing', async () => {
    // Each release's module source in the store. A project keeps five
    // bundles, so the releases span two projects.
    const sources = new Map<string, string>();
    for (let index = 0; index < R2_CALLS_AWAITING_HEADERS + 2; index++) {
      if (index === 4) {
        project = await createTestProject(env.db, user.id);
      }
      const { id } = await deploy(`release-${index}`);
      sources.set(id!, storeKey(atob(deployBody(`release-${index}`).workerFiles['index.js'])));
    }
    // Materialize reads releases in id order. Break the first, so the
    // releases after the first batch are only reached by moving past it.
    const stored = (
      await env.db
        .select({ id: deployments.id })
        .from(deployments)
        .where(eq(deployments.bundle_stored, true))
    )
      .map((row) => row.id)
      .sort();
    expect(stored).toHaveLength(R2_CALLS_AWAITING_HEADERS + 2);
    await env.STATIC_ASSETS_R2.delete(sources.get(stored[0])!);
    const bindings = env as unknown as ApiEnv['Bindings'];

    const visited = new Set<string>();
    let cursor: string | undefined;
    let calls = 0;
    let result;
    do {
      result = await materializeDurableSnapshots(env.db, bindings, cursor ? { cursor } : {});
      for (const release of result.releases) {
        visited.add(release.deployment);
      }
      cursor = result.nextCursor ?? undefined;
    } while (cursor && ++calls < 4);

    expect(result).toMatchObject({ complete: true, nextCursor: null });
    expect([...visited].sort()).toEqual(stored);
    expect(result.releases.at(-1)?.deployment).toBe(stored.at(-1));
    expect(result.releases.at(-1)).toMatchObject({ copied: 1 });
  });

  it('reports a missing source per release and still copies a healthy release', async () => {
    const broken = await deploy('one');
    const healthy = await deploy('two');
    const source = atob(deployBody('one').workerFiles['index.js']);
    await env.STATIC_ASSETS_R2.delete(storeKey(source));
    const admin = await createTestUser(
      env.db,
      'materialize-operator',
      'github',
      undefined,
      'free',
      'admin',
    );
    const token = await createOperatorToken(env.db, admin);
    const response = await app.fetch(
      new Request('http://localhost/operator/v1/system/materialize-durable-snapshots', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      env,
    );
    expect(response.status).toBe(207);
    expect(await response.json()).toMatchObject({
      ok: false,
      failed: 1,
      releases: expect.arrayContaining([
        expect.objectContaining({
          deployment: broken.id,
          error: expect.stringContaining('missing'),
        }),
        expect.objectContaining({ deployment: healthy.id, copied: 1 }),
      ]),
    });
    const target = `worker-bundles/${project.id}/${healthy.id}/durable/modules/index.js`;
    expect(await (await env.STATIC_ASSETS_R2.get(target))?.text()).toBe(
      atob(deployBody('two').workerFiles['index.js']),
    );
  });

  it('moves its cursor past a release whose copy meets other bytes', async () => {
    const release = await deploy('one');
    // Another copy already holds other bytes where this one belongs.
    const target = `worker-bundles/${project.id}/${release.id}/durable/modules/index.js`;
    await env.STATIC_ASSETS_R2.put(target, 'export default {};');
    const bindings = env as unknown as ApiEnv['Bindings'];

    const result = await materializeDurableSnapshots(env.db, bindings);

    expect(result).toMatchObject({
      failed: 1,
      complete: true,
      nextCursor: null,
      releases: [
        expect.objectContaining({
          deployment: release.id,
          error: expect.stringContaining('snapshot changed'),
        }),
      ],
    });
    expect(await (await env.STATIC_ASSETS_R2.get(target))?.text()).toBe('export default {};');
  });

  it('resumes at a release whose plan R2 failed to read', async () => {
    const release = await deploy('one');
    const bindings = env as unknown as ApiEnv['Bindings'];
    let failing = true;
    const r2 = Object.create(env.STATIC_ASSETS_R2) as R2Bucket;
    r2.get = async (...args: Parameters<R2Bucket['get']>) => {
      if (failing && args[0].endsWith('/durable/snapshot.json')) {
        throw new Error('get: internal error (10001)');
      }
      return await env.STATIC_ASSETS_R2.get(...args);
    };

    const failed = await materializeDurableSnapshots(env.db, {
      ...bindings,
      STATIC_ASSETS_R2: r2,
    });
    expect(failed).toMatchObject({ failed: 1, complete: false, nextCursor: release.id });

    failing = false;
    const resumed = await materializeDurableSnapshots(
      env.db,
      { ...bindings, STATIC_ASSETS_R2: r2 },
      { cursor: failed.nextCursor! },
    );
    expect(resumed).toMatchObject({ failed: 0, complete: true, nextCursor: null });
    expect(resumed.releases).toEqual([
      expect.objectContaining({ deployment: release.id, copied: 1 }),
    ]);
  });

  it('reads the releases it materializes concurrently', async () => {
    const releases = 3;
    for (let index = 0; index < releases; index++) {
      await deploy(`release-${index}`, [binding], {}, {}, chunks(2));
    }
    const bindings = env as unknown as ApiEnv['Bindings'];
    let inFlight = 0;
    let peak = 0;
    const r2 = Object.create(env.STATIC_ASSETS_R2) as R2Bucket;
    r2.get = async (...args: Parameters<R2Bucket['get']>) => {
      if (!args[0].endsWith('/durable/snapshot.json')) {
        return await env.STATIC_ASSETS_R2.get(...args);
      }
      peak = Math.max(peak, ++inFlight);
      await setImmediate();
      try {
        return await env.STATIC_ASSETS_R2.get(...args);
      } finally {
        inFlight--;
      }
    };
    const result = await materializeDurableSnapshots(env.db, { ...bindings, STATIC_ASSETS_R2: r2 });
    expect(result).toMatchObject({ complete: true, failed: 0, missing: releases * 3 });
    expect(peak).toBe(releases);
  });

  it('stops a call before it passes the R2 subrequest limit', async () => {
    const release = await deploy('one', [binding], {}, {}, chunks(2));
    const bindings = env as unknown as ApiEnv['Bindings'];
    // The snapshot read, one listing and one copy's worst case, plus one
    // finished copy: enough for some copies per call, never for all of them.
    const subrequestLimit = 2 + SNAPSHOT_PUT_ATTEMPTS * 3 + 2;
    const calls: Array<{ r2: number; copied: number }> = [];
    let cursor: string | undefined;
    do {
      let r2 = 0;
      const counted = countR2Calls(env.STATIC_ASSETS_R2, () => r2++);
      const result = await materializeDurableSnapshots(
        env.db,
        { ...bindings, STATIC_ASSETS_R2: counted },
        { cursor, subrequestLimit },
      );
      calls.push({ r2, copied: result.copied });
      cursor = result.nextCursor ?? undefined;
    } while (cursor && calls.length < 10);

    expect(cursor).toBeUndefined();
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect(call.r2).toBeLessThanOrEqual(subrequestLimit);
      expect(call.copied).toBeGreaterThan(0);
    }
    const body = deployBody('one', [binding], {}, {}, chunks(2));
    for (const [name, source] of Object.entries(body.workerFiles)) {
      const key = `worker-bundles/${project.id}/${release.id}/durable/modules/${name}`;
      expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe(atob(source));
    }
  });

  it('restores a release snapshot stored before the module store', async () => {
    const first = await deploy();
    await deploy('two');
    const bindings = env as unknown as ApiEnv['Bindings'];
    const key = `worker-bundles/${project.id}/${first.id}/durable/snapshot.json`;
    const snapshot = JSON.parse(
      await decryptPlatformCredential(
        bindings,
        project.id,
        `durable:${first.id}`,
        JSON.parse(await (await env.STATIC_ASSETS_R2.get(key))!.text()),
      ),
    ) as {
      metadata: unknown;
      files: Array<{ name: string; contentType: string; sha256: string; key: string }>;
    };
    // Rewrite the release in the version 1 layout: modules by name under its own prefix.
    for (const file of snapshot.files) {
      const object = await env.STATIC_ASSETS_R2.get(file.key);
      await env.STATIC_ASSETS_R2.put(
        `worker-bundles/${project.id}/${first.id}/durable/modules/${file.name}`,
        await object!.arrayBuffer(),
      );
      await env.STATIC_ASSETS_R2.delete(file.key);
    }
    const legacy = {
      metadata: snapshot.metadata,
      files: snapshot.files.map(({ name, contentType, sha256 }) => ({ name, contentType, sha256 })),
    };
    await env.STATIC_ASSETS_R2.put(
      key,
      JSON.stringify(
        await encryptPlatformCredential(
          bindings,
          project.id,
          `durable:${first.id}`,
          JSON.stringify(legacy),
        ),
      ),
    );
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect((await rollback(first.id!)).status).toBe(200);
    expect(currentRelease(worker)).toBe(first.id);
    expect(writes.filter((write) => write.name === worker).at(-1)!.modules['index.js']).toContain(
      'code: "one"',
    );
  });

  it('reads the module indexes of referencing releases concurrently', async () => {
    for (const code of ['one', 'two', 'three']) {
      await deploy(code);
    }
    let inFlight = 0;
    let peak = 0;
    const r2: Pick<R2Bucket, 'get' | 'list' | 'delete'> = {
      list: (options) => env.STATIC_ASSETS_R2.list(options),
      delete: (keys) => env.STATIC_ASSETS_R2.delete(keys),
      get: async (key: string) => {
        if (!key.endsWith('/modules.json')) {
          return await env.STATIC_ASSETS_R2.get(key);
        }
        peak = Math.max(peak, ++inFlight);
        await setImmediate();
        try {
          return await env.STATIC_ASSETS_R2.get(key);
        } finally {
          inFlight--;
        }
      },
    };
    // Candidates old enough to collect make the collector read the indexes.
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1;
    expect(await collectWorkerModules(env.db, r2, project.id, later)).toBe(0);
    expect(peak).toBe(3);
  });

  it('collects shared modules once no deployment references them', async () => {
    const first = await deploy('one', [binding], {}, {}, chunks(2));
    const second = await deploy('two');
    expect(second.id).toBeDefined();
    const r2 = env.STATIC_ASSETS_R2;
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1;
    expect(await collectWorkerModules(env.db, r2, project.id, later)).toBe(0);
    // Evict the first release the way retention does.
    await r2.delete(`worker-bundles/${project.id}/${first.id}/modules.json`);
    await env.db
      .update(deployments)
      .set({ retained: false, bundle_stored: false })
      .where(eq(deployments.id, first.id!));
    // Recent uploads may still await admission.
    expect(await collectWorkerModules(env.db, r2, project.id)).toBe(0);
    expect(await collectWorkerModules(env.db, r2, project.id, later)).toBe(3);
    expect(await r2.head(storeKey('export const chunk0 = 0;'))).toBeNull();
    expect(await r2.head(storeKey(atob(deployBody('two').workerFiles['index.js'])))).not.toBeNull();
  });

  it('restores a release snapshot whose modules are in the shared store', async () => {
    const first = await deploy('one', [binding], {}, {}, chunks(1));
    await deploy('two');
    const bindings = env as unknown as ApiEnv['Bindings'];
    const r2 = env.STATIC_ASSETS_R2;
    const key = `worker-bundles/${project.id}/${first.id}/durable/snapshot.json`;
    const snapshot = JSON.parse(
      await decryptPlatformCredential(
        bindings,
        project.id,
        `durable:${first.id}`,
        JSON.parse(await (await r2.get(key))!.text()),
      ),
    ) as {
      metadata: unknown;
      files: Array<{ name: string; contentType: string; sha256: string; key?: string }>;
    };
    // Save the release in the version 2 layout, whichever layout was written.
    const legacyPrefix = `worker-bundles/${project.id}/${first.id}/durable/modules/`;
    const files: Array<Record<string, unknown>> = [];
    for (const file of snapshot.files) {
      const bytes = await (await r2.get(file.key ?? `${legacyPrefix}${file.name}`))!.arrayBuffer();
      const target = `worker-modules/${project.id}/${file.sha256}`;
      await r2.put(target, bytes);
      files.push({ ...file, key: target, size: bytes.byteLength });
    }
    for (const object of (await r2.list({ prefix: legacyPrefix })).objects) {
      await r2.delete(object.key);
    }
    await r2.put(
      key,
      JSON.stringify(
        await encryptPlatformCredential(
          bindings,
          project.id,
          `durable:${first.id}`,
          JSON.stringify({ version: 2, metadata: snapshot.metadata, files }),
        ),
      ),
    );
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect((await rollback(first.id!)).status).toBe(200);
    expect(currentRelease(worker)).toBe(first.id);
    expect(writes.filter((write) => write.name === worker).at(-1)!.modules['chunk-0.js']).toBe(
      'export const chunk0 = 0;',
    );
  });

  describe('release module packs', () => {
    const packKey = (id: string) => `worker-bundles/${project.id}/${id}/durable/modules.pack`;
    // Count the R2 reads of the module store and of release packs.
    const countReads = () => {
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      const reads = { store: 0, pack: 0 };
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation((key, options) => {
        if (key.startsWith(`worker-modules/${project.id}/`)) {
          reads.store++;
        } else if (key.endsWith('/durable/modules.pack')) {
          reads.pack++;
        }
        return get(key, options);
      });
      return reads;
    };
    const hostModules = async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      return writes.filter((write) => write.name === worker).at(-1)!.modules;
    };

    it('stores the release modules in one pack when a deploy has Durable Objects', async () => {
      const result = await deploy('one', [binding], {}, {}, chunks(3));
      expect(result.id).toBeDefined();
      const pack = await env.STATIC_ASSETS_R2.get(packKey(result.id!));
      expect(pack).not.toBeNull();
      const modules = await loadStoredWorkerModules(env, project.id, result.id!);
      const expected = await Promise.all(
        modules.map(async (module) => new Response(await module.open()).text()),
      );
      expect(await pack!.text()).toBe(expected.join(''));
    });

    it('writes no pack for an ordinary app', async () => {
      const result = await deploy('plain', [], {}, {}, chunks(3));
      expect(result.id).toBeDefined();
      expect(await env.STATIC_ASSETS_R2.head(packKey(result.id!))).toBeNull();
    });

    it('moves the host at cutover with one pack read instead of a read per module', async () => {
      const reads = countReads();
      const result = await deploy('one', [binding], {}, {}, chunks(6));
      expect(result.id).toBeDefined();
      // An inline deploy uploads the application from its input; the store
      // reads were the host replay, one per module.
      expect(reads).toEqual({ store: 0, pack: 1 });
      expect((await hostModules())['chunk-5.js']).toBe('export const chunk5 = 5;');
    });

    it('rolls a host back from the pack of the release', async () => {
      const first = await deploy('one', [binding], {}, {}, chunks(4));
      await deploy('two');
      const reads = countReads();
      expect((await rollback(first.id!)).status).toBe(200);
      expect(reads).toEqual({ store: 0, pack: 1 });
      const modules = await hostModules();
      expect(modules['chunk-3.js']).toBe('export const chunk3 = 3;');
      expect(modules['index.js']).toBe(atob(deployBody('one').workerFiles['index.js']));
    });

    it('rolls a host back from the store when the pack is missing', async () => {
      const first = await deploy('one', [binding], {}, {}, chunks(2));
      await deploy('two');
      await env.STATIC_ASSETS_R2.delete(packKey(first.id!));
      const reads = countReads();
      expect((await rollback(first.id!)).status).toBe(200);
      expect(reads.store).toBe(3);
      expect((await hostModules())['chunk-1.js']).toBe('export const chunk1 = 1;');
    });

    it('rolls back from the module store when the optional pack read stalls', async () => {
      const target = await deploy();
      await deploy('two');
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      let readingPack = false;
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation((key, options) => {
        if (key === packKey(target.id!)) {
          readingPack = true;
          return new Promise<never>(() => {});
        }
        return get(key, options);
      });
      // The in-process provider parses uploads locally. Honor the signal like a real fetch.
      const providerFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        untilAborted(providerFetch(input, init), init?.signal ?? undefined),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const response = rollback(target.id!);
        await vi.waitFor(() => expect(readingPack).toBe(true));
        await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_IDLE_MS);
        expect((await response).status).toBe(200);
        const worker = await durableObjectWorkerName(project.id, binding.className);
        expect(currentRelease(worker)).toBe(target.id);
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops a corrupted pack and replays the release from the store', async () => {
      const first = await deploy('one', [binding], {}, {}, chunks(2));
      await deploy('two');
      const pack = await (await env.STATIC_ASSETS_R2.get(packKey(first.id!)))!.text();
      // Same length, different bytes.
      await env.STATIC_ASSETS_R2.put(packKey(first.id!), pack.replace('chunk1 = 1', 'chunk1 = 9'));
      expect((await rollback(first.id!)).status).toBe(200);
      expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
        first.id,
      );
      expect((await hostModules())['chunk-1.js']).toBe('export const chunk1 = 1;');
      expect(await env.STATIC_ASSETS_R2.head(packKey(first.id!))).toBeNull();
    });

    // Deploy from modules the CLI put in the store, as current CLIs do.
    const deployFromStore = async (
      code: string,
      extraModules: Record<string, string>,
      sources?: string,
    ) => {
      const body = deployBody(code, [binding], {}, {}, extraModules);
      const describe = (text: string) => ({
        size: new TextEncoder().encode(text).byteLength,
        sha256: createHash('sha256').update(text).digest('hex'),
        md5: createHash('md5').update(text).digest('hex'),
      });
      const originalSources = sources === undefined ? undefined : describe(sources);
      const files = Object.entries(body.workerFiles).map(([name, base64]) => {
        const text = atob(base64);
        return { name, text, ...describe(text) };
      });
      const urls = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy/worker-upload-urls`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            modules: files.map(({ name, size, sha256, md5 }) => ({ name, size, sha256, md5 })),
            store: true,
            originalSources,
          }),
        }),
        env,
      );
      expect(urls.status).toBe(200);
      const { id } = await urls.json<{ id: string }>();
      if (sources !== undefined) {
        await env.STATIC_ASSETS_R2.put(storeKey(sources), sources);
      }
      for (const file of files) {
        await env.STATIC_ASSETS_R2.put(storeKey(file.text), file.text);
      }
      const { workerFiles: _inline, ...rest } = body;
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...rest,
            workerInput: {
              id,
              modules: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
              store: true,
              originalSources,
            },
          }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      const events = (await readAllEvents(response)) as Array<{
        event: string;
        message?: string;
        deployment?: string;
      }>;
      return { events, id: events.find((event) => event.event === 'done')?.deployment };
    };

    it.each(['named', 'hash-only'] as const)(
      'rescans a retained Worker with a %s index after audits are enabled',
      async (indexFormat) => {
        await saveSecurityPolicy(env, { mode: 'disabled' });
        const { modules, originalSources } = withoutSourcesContent({
          'index.js.map': JSON.stringify({
            version: 3,
            sources: ['src/counter.ts'],
            sourcesContent: [atob(deployBody().workerFiles['index.js'])],
            mappings: '',
          }),
        });
        const { id, events } = await deployFromStore('one', modules, originalSources);
        expect(id, JSON.stringify(events)).toBeDefined();
        if (indexFormat === 'hash-only') {
          const key = `worker-bundles/${project.id}/${id}/modules.json`;
          const index = await (await env.STATIC_ASSETS_R2.get(key))!.json<{
            modules: Array<string>;
          }>();
          await env.STATIC_ASSETS_R2.put(
            key,
            JSON.stringify({ version: 1, modules: index.modules }),
          );
        }
        await saveSecurityPolicy(env, { mode: 'all' });
        await insertRunningScan(env, 'ss_rescan', project.id, id!, { trigger: 'rescan' });
        const scan = await prepareSecurityScanInputFiles(
          securityBindings(env),
          env.db,
          'ss_rescan',
          1,
        );
        expect(scan?.built.sourceIndex.has('src/counter.ts')).toBe(true);
        expect(scan?.built.notes).not.toContain('no-source-maps');
        const snapshot = await env.STATIC_ASSETS_R2.get(
          `security-scans/${project.id}/${id}/original-sources.json`,
        );
        expect(await snapshot?.text()).toBe(originalSources);
      },
    );
    it.each(['module', 'snapshot'])('propagates %s read timeouts', async (source) => {
      await saveSecurityPolicy(env, { mode: 'disabled' });
      const { id } = await deployFromStore('one', {});
      await saveSecurityPolicy(env, { mode: 'all' });
      await insertRunningScan(env, 'ss_held', project.id, id!, { trigger: 'rescan' });
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      const deadline = new AbortController();
      const timeout = new Error('scan deadline passed');
      let held = 0;
      let cancelled = 0;
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(async (key, options) => {
        const object = await get(key, options);
        const target =
          source === 'snapshot'
            ? key === snapshotKeyOf(id!)
            : key.startsWith(`worker-modules/${project.id}/`);
        if (!object || !target) {
          return object;
        }
        held++;
        // The first bytes arrive, then nothing more.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('export'));
          },
          async pull() {
            await setImmediate();
            deadline.abort(timeout);
          },
          cancel() {
            cancelled++;
          },
        });
        return Object.assign(object, { body }) as R2ObjectBody;
      });
      await expect(
        prepareSecurityScanInputFiles(securityBindings(env), env.db, 'ss_held', 1, deadline.signal),
      ).rejects.toBe(timeout);
      expect(held).toBeGreaterThan(0);
      expect(cancelled).toBe(held);
      const [scan] = await env.db
        .select()
        .from(securityScans)
        .where(eq(securityScans.id, 'ss_held'));
      expect(scan).toMatchObject({ status: 'running', status_reason: null });
    });
    // Count R2 reads per key.
    const countKeyReads = () => {
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      const reads = new Map<string, number>();
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation((key, options) => {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return get(key, options);
      });
      return {
        of: (key: string) => reads.get(key) ?? 0,
        store: () =>
          [...reads]
            .filter(([key]) => key.startsWith(`worker-modules/${project.id}/`))
            .reduce((sum, [, count]) => sum + count, 0),
      };
    };
    const changedChunks = { ...chunks(6), 'chunk-2.js': 'export const chunk2 = 22;' };
    // The second release's pack holds its modules in upload order.
    const expectPackOf = async (id: string) => {
      const modules = await loadStoredWorkerModules(env, project.id, id);
      const expected = await Promise.all(
        modules.map(async (module) => new Response(await module.open()).text()),
      );
      expect(await (await env.STATIC_ASSETS_R2.get(packKey(id)))!.text()).toBe(expected.join(''));
    };

    it('uploads a redeploy from the previous release pack and reads only changed modules', async () => {
      const first = await deployFromStore('one', chunks(6));
      expect(first.id).toBeDefined();
      const reads = countKeyReads();
      const second = await deployFromStore('one', changedChunks);
      expect(second.id).toBeDefined();
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
      // The application upload: one base pack read and one store read for the
      // changed chunk. The cutover replays the host from the new pack.
      expect(reads.of(packKey(first.id!))).toBe(1);
      expect(reads.store()).toBe(1);
      expect(reads.of(storeKey('export const chunk2 = 22;'))).toBe(1);
      expect(reads.of(packKey(second.id!))).toBe(1);
      const application = writes.filter((write) => !write.name.startsWith('void-do-')).at(-1)!;
      expect(application.modules['chunk-2.js']).toBe('export const chunk2 = 22;');
      expect(application.modules['chunk-5.js']).toBe('export const chunk5 = 5;');
      expect((await hostModules())['chunk-2.js']).toBe('export const chunk2 = 22;');
      vi.restoreAllMocks();
      await expectPackOf(second.id!);
      // Both packs still replay their own release.
      expect((await rollback(first.id!)).status).toBe(200);
      expect((await hostModules())['chunk-2.js']).toBe('export const chunk2 = 2;');
      expect((await rollback(second.id!)).status).toBe(200);
      expect((await hostModules())['chunk-2.js']).toBe('export const chunk2 = 22;');
    });

    it('uploads from the store when a slice of the previous release pack differs', async () => {
      const first = await deployFromStore('one', chunks(6));
      const pack = await (await env.STATIC_ASSETS_R2.get(packKey(first.id!)))!.text();
      // Same length, different bytes.
      await env.STATIC_ASSETS_R2.put(packKey(first.id!), pack.replace('chunk4 = 4', 'chunk4 = 9'));
      const reads = countKeyReads();
      const second = await deployFromStore('one', changedChunks);
      expect(second.id).toBeDefined();
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
      // The first attempt read the base; the second read every module from the store.
      expect(reads.of(packKey(first.id!))).toBe(1);
      expect(reads.store()).toBe(1 + 7);
      const application = writes.filter((write) => !write.name.startsWith('void-do-')).at(-1)!;
      expect(application.modules['chunk-4.js']).toBe('export const chunk4 = 4;');
      // The pack differs from its release, so it goes; the store stays.
      expect(await env.STATIC_ASSETS_R2.head(packKey(first.id!))).toBeNull();
      expect(await env.STATIC_ASSETS_R2.head(storeKey('export const chunk4 = 4;'))).not.toBeNull();
      vi.restoreAllMocks();
      await expectPackOf(second.id!);
    });

    it('uploads from the store when the previous release pack read stalls', async () => {
      const first = await deployFromStore('one', chunks(6));
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      let readingPack = false;
      let storeReads = 0;
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation((key, options) => {
        if (key === packKey(first.id!)) {
          readingPack = true;
          return new Promise<never>(() => {});
        }
        if (key.startsWith(`worker-modules/${project.id}/`)) {
          storeReads++;
        }
        return get(key, options);
      });
      // The in-process provider parses uploads locally. Honor the signal like a real fetch.
      const providerFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        untilAborted(providerFetch(input, init), init?.signal ?? undefined),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const result = deployFromStore('one', changedChunks);
        await vi.waitFor(() => expect(readingPack).toBe(true));
        await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_IDLE_MS);
        const second = await result;
        expect(second.id).toBeDefined();
        expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
        // The stalled attempt opened the changed chunk ahead; the next one
        // read all seven modules from the store.
        expect(storeReads).toBe(1 + 7);
      } finally {
        vi.useRealTimers();
      }
      // A stall proves nothing about the bytes, so the pack stays.
      expect(await env.STATIC_ASSETS_R2.head(packKey(first.id!))).not.toBeNull();
    });

    it('leaves a full attempt from the store when the previous release pack dribbles to the deadline', async () => {
      const first = await deployFromStore('one', chunks(6));
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      let readingPack = false;
      let storeReads = 0;
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(async (key, options) => {
        if (key === packKey(first.id!)) {
          readingPack = true;
          const object = (await get(key, options))!;
          const bytes = new Uint8Array(await object.arrayBuffer());
          let sent = 0;
          // One byte every 10 seconds: never idle for WORKER_UPLOAD_IDLE_MS.
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((resolve) => {
                setTimeout(resolve, 10_000);
              });
              controller.enqueue(bytes.slice(sent, ++sent));
            },
          });
          return Object.assign(object, { body }) as R2ObjectBody;
        }
        if (key.startsWith(`worker-modules/${project.id}/`)) {
          storeReads++;
        }
        return get(key, options);
      });
      // The upload budget leaves one attempt and 40 seconds.
      vi.spyOn(workerUpload, 'workerUploadBudget').mockImplementation(
        () => new InvocationBudget(WORKER_UPLOAD_MIN_ATTEMPT_MS + 40_000),
      );
      const providerFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        untilAborted(providerFetch(input, init), init?.signal ?? undefined),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let settled = false;
        const result = deployFromStore('one', changedChunks).finally(() => {
          settled = true;
        });
        await vi.waitFor(() => expect(readingPack).toBe(true), { timeout: 30_000 });
        await advanceUntilSettled(() => settled);
        const second = await result;
        expect(second.id).toBeDefined();
        expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
        // The cut attempt opened the changed chunk ahead; the next one read
        // all seven modules from the store.
        expect(storeReads).toBe(1 + 7);
      } finally {
        vi.useRealTimers();
      }
      expect(await env.STATIC_ASSETS_R2.head(packKey(first.id!))).not.toBeNull();
    }, 60_000);

    it('keeps waiting for the answer to an upload that read the whole previous release pack', async () => {
      await deployFromStore('one', chunks(6));
      // The upload budget leaves one attempt and 40 seconds.
      vi.spyOn(workerUpload, 'workerUploadBudget').mockImplementation(
        () => new InvocationBudget(WORKER_UPLOAD_MIN_ATTEMPT_MS + 40_000),
      );
      const providerFetch = globalThis.fetch;
      let appPuts = 0;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const name = url.split('/scripts/')[1];
        const appPut =
          init?.method === 'PUT' &&
          name !== undefined &&
          !name.includes('/') &&
          !name.startsWith('void-do-');
        const response = await untilAborted(providerFetch(input, init), init?.signal ?? undefined);
        if (!appPut) {
          return response;
        }
        appPuts++;
        // Cloudflare answers 50 seconds after the whole body arrived.
        await untilAborted(
          new Promise((resolve) => {
            setTimeout(resolve, 50_000);
          }),
          init?.signal ?? undefined,
        );
        return response;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let settled = false;
        const result = deployFromStore('one', changedChunks).finally(() => {
          settled = true;
        });
        // Time moves only once the body is sent, so the budget is not spent
        // while a slow runner is still preparing the upload.
        await vi.waitFor(() => expect(appPuts).toBe(1), { timeout: 30_000 });
        await advanceUntilSettled(() => settled);
        const second = await result;
        expect(second.id).toBeDefined();
        expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
        expect(appPuts).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    }, 60_000);

    it('uploads from the store without waiting for a differing pack to be deleted', async () => {
      const first = await deployFromStore('one', chunks(6));
      const pack = await (await env.STATIC_ASSETS_R2.get(packKey(first.id!)))!.text();
      await env.STATIC_ASSETS_R2.put(packKey(first.id!), pack.replace('chunk4 = 4', 'chunk4 = 9'));
      const remove = env.STATIC_ASSETS_R2.delete.bind(env.STATIC_ASSETS_R2);
      let evicting = false;
      vi.spyOn(env.STATIC_ASSETS_R2, 'delete').mockImplementation((keys) => {
        if (keys === packKey(first.id!)) {
          evicting = true;
          // The delete never answers.
          return new Promise<never>(() => {});
        }
        return remove(keys);
      });
      const second = await deployFromStore('one', changedChunks);
      expect(evicting).toBe(true);
      expect(second.id).toBeDefined();
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
    }, 20_000);

    // The live release snapshot names the base pack's modules.
    const snapshotKeyOf = (id: string) =>
      `worker-bundles/${project.id}/${id}/durable/snapshot.json`;

    it('uploads from the store when no time is left to read the previous release snapshot', async () => {
      const first = await deployFromStore('one', chunks(6));
      const reads = countKeyReads();
      // The upload budget leaves exactly one attempt's time.
      vi.spyOn(workerUpload, 'workerUploadBudget').mockImplementation(
        () => new InvocationBudget(WORKER_UPLOAD_MIN_ATTEMPT_MS),
      );
      const second = await deployFromStore('one', changedChunks);
      expect(second.id).toBeDefined();
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
      expect(reads.of(packKey(first.id!))).toBe(0);
      expect(reads.store()).toBe(7);
    });

    it('stops reading the previous release snapshot before the first attempt needs its time', async () => {
      const first = await deployFromStore('one', chunks(6));
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      let snapshotReads = 0;
      let storeReads = 0;
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation((key, options) => {
        if (key === snapshotKeyOf(first.id!) && snapshotReads++ === 0) {
          return new Promise<never>(() => {});
        }
        if (key.startsWith(`worker-modules/${project.id}/`)) {
          storeReads++;
        }
        return get(key, options);
      });
      // Half a second more than one attempt needs, far less than WORKER_UPLOAD_IDLE_MS.
      vi.spyOn(workerUpload, 'workerUploadBudget').mockImplementation(
        () => new InvocationBudget(WORKER_UPLOAD_MIN_ATTEMPT_MS + 500),
      );
      const second = await deployFromStore('one', changedChunks);
      expect(second.id).toBeDefined();
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
      expect(snapshotReads).toBeGreaterThan(0);
      expect(storeReads).toBe(7);
    });

    it('reads no previous release snapshot for inline modules, which have no digest', async () => {
      const first = await deploy('one', [binding], {}, {}, chunks(3));
      expect(first.id).toBeDefined();
      const reads = countKeyReads();
      const second = await deploy('two', [binding], {}, {}, chunks(3));
      expect(second.id).toBeDefined();
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
      expect(reads.of(snapshotKeyOf(first.id!))).toBe(0);
      expect(reads.of(packKey(first.id!))).toBe(0);
    });

    it('logs the modules the previous release pack served, and why it served none', async () => {
      const first = await deployFromStore('one', chunks(6));
      await env.STATIC_ASSETS_R2.delete(packKey(first.id!));
      const spies = [
        vi.spyOn(console, 'log').mockImplementation(() => {}),
        vi.spyOn(console, 'warn').mockImplementation(() => {}),
      ];
      const second = await deployFromStore('one', changedChunks);
      expect((await getDeployment(env.db, second.id!))?.status).toBe('live');
      const records = spies.flatMap((spy) =>
        spy.mock.calls.flatMap(([line]) => {
          try {
            const record = JSON.parse(String(line)) as Record<string, unknown>;
            return record.phase === 'worker_upload' ? [record] : [];
          } catch {
            return [];
          }
        }),
      );
      // Six modules matched the base, but it was gone, so the store served them.
      expect(records.find((record) => record.msg === 'attempt_done')).toMatchObject({
        baseModules: 0,
      });
      expect(records.find((record) => record.msg === 'base_pack_unused')).toMatchObject({
        baseDeploymentId: first.id,
        reason: 'missing',
      });
    });

    it('says whether a retried upload attempt stored the release pack', async () => {
      // The first application upload sends its whole body, then loses the
      // connection before Cloudflare answers.
      let failed = false;
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!failed && init?.method === 'PUT' && /\/scripts\/user-[^/]+$/.test(url)) {
          failed = true;
          await new Response(init.body).arrayBuffer();
          throw new TypeError('fetch failed');
        }
        return stubbed(input, init);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await deploy('one', [binding], {}, {}, chunks(2));
      expect(failed).toBe(true);
      expect(result.id).toBeDefined();
      const records = warn.mock.calls.flatMap(([line]) => {
        try {
          const record = JSON.parse(String(line)) as Record<string, unknown>;
          return record.phase === 'worker_upload' && record.msg === 'attempt_failed'
            ? [record]
            : [];
        } catch {
          return [];
        }
      });
      expect(records).toEqual([expect.objectContaining({ attempt: 0, packStored: true })]);
    });

    it('deploys when the pack cannot be stored', async () => {
      const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
      vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
        if (key.endsWith('/durable/modules.pack')) {
          throw new Error('put: internal error (10001)');
        }
        return put(key, value, options);
      });
      const result = await deploy('one', [binding], {}, {}, chunks(2));
      expect(result.id).toBeDefined();
      expect((await getDeployment(env.db, result.id!))?.status).toBe('live');
      expect((await hostModules())['chunk-1.js']).toBe('export const chunk1 = 1;');
    });
  });

  it('replaces a stored module of the wrong size from the staged input of an older CLI', async () => {
    const deployment = await createDeployment(env.db, project.id, null);
    const r2 = env.STATIC_ASSETS_R2;
    const code = 'export default {};';
    const input = {
      name: 'index.js',
      key: `deployment-inputs/${project.id}/${crypto.randomUUID()}/0`,
      digest: createHash('sha256').update(code).digest('hex'),
      type: 'application/javascript',
    };
    await r2.put(input.key, code);
    await r2.put(storeKey(code), 'export default { old: 1 };');
    await storeDurableObjectSnapshot(
      env as unknown as ApiEnv['Bindings'],
      env.db,
      project.id,
      deployment.id,
      { bindings: [] },
      [deploymentInputModule(r2, input, code.length)],
    );
    expect(await (await r2.get(storeKey(code)))!.text()).toBe(code);
  });

  it('restores an older-CLI module reused while the collector is deleting it', async () => {
    const deployment = await createDeployment(env.db, project.id, null);
    const r2 = env.STATIC_ASSETS_R2;
    const code = 'export default {};';
    const digest = createHash('sha256').update(code).digest('hex');
    const input = {
      name: 'index.js',
      key: `deployment-inputs/${project.id}/${crypto.randomUUID()}/0`,
      digest,
      type: 'application/javascript',
    };
    await r2.put(input.key, code);
    await r2.put(storeKey(code), code);
    const module = deploymentInputModule(r2, input, code.length);

    let snapshot: Promise<void> | undefined;
    const remove = r2.delete.bind(r2);
    vi.spyOn(r2, 'delete').mockImplementationOnce(async (keys) => {
      // GC already read the references and holds the project lock. Start the
      // snapshot before deletion. The staged module has a digest, so all R2
      // calls up to the reuse decision can complete in memory on this turn.
      snapshot = storeDurableObjectSnapshot(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        deployment.id,
        { bindings: [] },
        [module],
      );
      await setImmediate();
      await remove(keys);
    });
    expect(
      await collectWorkerModules(
        env.db,
        r2,
        project.id,
        Date.now() + WORKER_MODULE_PROTECTION_MS + 1,
      ),
    ).toBe(1);
    await snapshot;
    const [restored] = await loadStoredWorkerModules(env, project.id, deployment.id);
    expect(await new Response(await restored.open()).text()).toBe(code);
  });

  it('collects store modules that nothing references', async () => {
    const live = await deploy();
    expect(live.id).toBeDefined();
    const r2 = env.STATIC_ASSETS_R2;
    const kept = `worker-modules/${project.id}/${'b'.repeat(64)}`;
    const unreferenced = `worker-modules/${project.id}/${'c'.repeat(64)}`;
    await r2.put(kept, 'kept');
    await r2.put(unreferenced, 'unreferenced');
    await writeWorkerModuleIndex(r2, project.id, live.id!, ['b'.repeat(64)]);
    // Recent uploads may still await admission.
    expect(await collectWorkerModules(env.db, r2, project.id)).toBe(0);
    await collectWorkerModules(
      env.db,
      r2,
      project.id,
      Date.now() + WORKER_MODULE_PROTECTION_MS + 1,
    );
    expect(await r2.head(unreferenced)).toBeNull();
    expect(await r2.head(kept)).not.toBeNull();
  });

  it('sweeps the module stores of projects that no longer exist', async () => {
    const gone = `worker-modules/prj_deleted/${'a'.repeat(64)}`;
    const kept = `worker-modules/${project.id}/${'a'.repeat(64)}`;
    await env.STATIC_ASSETS_R2.put(gone, 'late upload');
    await env.STATIC_ASSETS_R2.put(kept, 'stored');
    const removed = await sweepOrphanWorkerModuleStores(env.STATIC_ASSETS_R2, env.ROUTING, env.db);
    // Earlier tests leave stores of projects whose rows are gone, too.
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await env.STATIC_ASSETS_R2.head(gone)).toBeNull();
    expect(await env.STATIC_ASSETS_R2.head(kept)).not.toBeNull();
  });

  it('removes the bundle a failed release snapshot leaves behind', async () => {
    const live = await deploy();
    expect(live.id).toBeDefined();
    const r2 = env.STATIC_ASSETS_R2;
    const put = r2.put.bind(r2);
    vi.spyOn(r2, 'put').mockImplementation(async (key, value, options) => {
      if (key === storeKey('export const chunk1 = 1;')) {
        // A different object holds the key, so the copy fails without a retry.
        await put(key, 'export const changed = true;');
      }
      return put(key, value, options);
    });
    const failed = await deploy('one', [binding], {}, {}, chunks(3));
    vi.mocked(r2.put).mockRestore();
    expect(failed.events.at(-1)).toMatchObject({ event: 'error', step: 'worker_upload' });
    const failedId = failed.events.find((event) => event.event === 'start')?.deploymentId;
    expect((await getDeployment(env.db, failedId!))?.status).toBe('failed');
    const failedPrefix = `worker-bundles/${project.id}/${failedId}/`;
    // Platforms before the module store copied modules under the release.
    await r2.put(`${failedPrefix}durable/modules/index.js`, 'partial copy');
    const listed = async (prefix: string) => (await r2.list({ prefix })).objects.length;
    expect(await listed(failedPrefix)).toBeGreaterThanOrEqual(2);
    const livePrefix = `worker-bundles/${project.id}/${live.id}/`;
    const liveObjects = await listed(livePrefix);
    expect(liveObjects).toBeGreaterThan(0);

    // A run may still be writing just after the deployment fails.
    await sweepBundles();
    expect(await listed(failedPrefix)).toBeGreaterThanOrEqual(2);

    await sweepBundles(afterGrace());
    expect(await listed(failedPrefix)).toBe(0);
    expect(await listed(livePrefix)).toBe(liveObjects);
    expect((await getDeployment(env.db, failedId!))?.bundle_stored).toBe(false);
    expect(await loadStoredWorkerModules(env, project.id, live.id!)).toHaveLength(1);
  });

  it('moves past a page of projects with nothing to delete', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    // Live releases whose listings leave one call of a run: too few for the
    // list and delete of the orphan after them. A run spends three calls on
    // its resume point and project listing.
    for (let index = 0; index < BUNDLE_SWEEP_SUBREQUEST_BUDGET - 3 - 1; index++) {
      const other = await createTestProject(env.db, user.id);
      const deployment = await createDeployment(env.db, other.id, '{}');
      await env.db
        .update(deployments)
        .set({ status: 'live' })
        .where(eq(deployments.id, deployment.id));
      await r2.put(`worker-bundles/${other.id}/${deployment.id}/modules.json`, '{}');
    }
    // '~' sorts after every project id.
    const orphan = 'worker-bundles/proj_~stall/dpl_gone/modules.json';
    await r2.put(orphan, '{}');
    await sweepBundles(afterGrace());
    expect(await r2.head(orphan)).toBeNull();
  });

  it('resumes within a project when listing its bundles takes the whole sweep budget', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const prefix = `worker-bundles/${project.id}/`;
    for (let i = 0; i < BUNDLE_SWEEP_SUBREQUEST_BUDGET; i++) {
      const deployment = await createDeployment(env.db, project.id, '{}');
      await r2.put(`${prefix}${deployment.id}/modules.json`, '{}');
    }
    const orphan = `${prefix}~orphan/modules.json`;
    await r2.put(orphan, '{}');
    // R2 is allowed to return shorter pages than requested.
    const list = r2.list.bind(r2);
    vi.spyOn(r2, 'list').mockImplementation((options) =>
      list(options?.prefix === prefix && options.delimiter ? { ...options, limit: 1 } : options),
    );
    // Past the protection a prefix without a deployment row gets.
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1000;
    await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db, later);
    await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db, later);
    expect(await r2.head(orphan)).toBeNull();
  });

  it('deletes orphan bundles across multiple pages in one sweep while budget remains', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const prefix = `worker-bundles/${project.id}/`;
    const list = r2.list.bind(r2);
    vi.spyOn(r2, 'list').mockImplementation((options) =>
      list(options?.prefix === prefix && options.delimiter ? { ...options, limit: 1 } : options),
    );
    for (const id of ['orphan-a', 'orphan-b', 'orphan-c']) {
      await r2.put(`${prefix}${id}/modules.json`, '{}');
    }
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1000;
    expect(await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db, later)).toBe(3);
  });

  it('lists and deletes bundles a few at a time rather than one by one', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const keys: Array<string> = [];
    for (let index = 0; index < 2 * R2_CALLS_AWAITING_HEADERS; index++) {
      const deployment = await createDeployment(env.db, project.id, '{}');
      await env.db
        .update(deployments)
        .set({ status: 'failed' })
        .where(eq(deployments.id, deployment.id));
      keys.push(
        `worker-bundles/${project.id}/${deployment.id}/modules.json`,
        `worker-bundles/prj_peak_${String(index).padStart(2, '0')}/dpl_gone/modules.json`,
      );
    }
    for (const key of keys) {
      await r2.put(key, '{}');
    }
    let inFlight = 0;
    let peak = 0;
    for (const method of ['list', 'delete'] as const) {
      const original = r2[method].bind(r2) as (...args: Array<unknown>) => Promise<unknown>;
      vi.spyOn(r2, method).mockImplementation((async (...args: Array<unknown>) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 5);
          });
          return await original(...args);
        } finally {
          inFlight--;
        }
      }) as never);
    }
    await sweepBundles(afterGrace());
    expect(peak).toBe(R2_CALLS_AWAITING_HEADERS);
    vi.restoreAllMocks();
    for (const key of keys) {
      expect(await r2.head(key)).toBeNull();
    }
  });

  it('clears a stored bundle flag even when the delete response is lost', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const deployment = await createDeployment(env.db, project.id, '{}');
    await env.db
      .update(deployments)
      .set({ status: 'failed', bundle_stored: true })
      .where(eq(deployments.id, deployment.id));
    const key = `worker-bundles/${project.id}/${deployment.id}/durable/snapshot.json`;
    await r2.put(key, '{}');
    const remove = r2.delete.bind(r2);
    vi.spyOn(r2, 'delete').mockImplementationOnce(async (keys) => {
      await remove(keys);
      throw new Error('connection lost after the delete');
    });
    const later = afterGrace();
    await expect(sweepEndedDeploymentBundles(r2, env.ROUTING, env.db, later)).rejects.toThrow(
      'connection lost',
    );
    vi.mocked(r2.delete).mockRestore();
    await sweepBundles(later);
    expect(await r2.head(key)).toBeNull();
    expect((await getDeployment(env.db, deployment.id))?.bundle_stored).toBe(false);
  });

  it('removes bundles whose deployment or project row is gone', async () => {
    const r2 = env.STATIC_ASSETS_R2;
    const late = `worker-bundles/prj_bundle_deleted/dpl_gone/modules.json`;
    const stray = `worker-bundles/${project.id}/dpl_never_created/modules.json`;
    await r2.put(late, '{}');
    await r2.put(stray, '{}');
    await sweepBundles();
    expect(await r2.head(late)).toBeNull();
    // A prefix without a deployment row waits out the module protection window.
    expect(await r2.head(stray)).not.toBeNull();
    await sweepBundles(Date.now() + WORKER_MODULE_PROTECTION_MS + 1000);
    expect(await r2.head(stray)).toBeNull();
  });

  it('keeps the module index an uncommitted store admission wrote until it is an hour old', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const body = deployBody('one', [binding]);
    const files = Object.entries(body.workerFiles).map(([name, base64]) => {
      const text = atob(base64);
      return {
        name,
        text,
        size: new TextEncoder().encode(text).byteLength,
        sha256: createHash('sha256').update(text).digest('hex'),
        md5: createHash('md5').update(text).digest('hex'),
      };
    });
    const urls = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/worker-upload-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modules: files.map(({ name, size, sha256, md5 }) => ({ name, size, sha256, md5 })),
          store: true,
        }),
      }),
      env,
    );
    expect(urls.status).toBe(200);
    const { id } = await urls.json<{ id: string }>();
    for (const file of files) {
      await r2.put(storeKey(file.text), file.text);
    }
    // Admission writes the index inside its transaction. Its deployment row
    // is not visible to other connections until the commit, and here the
    // commit never comes, so the sweep sees what it sees during that window.
    const put = r2.put.bind(r2);
    let index: string | undefined;
    vi.spyOn(r2, 'put').mockImplementation(async (key, value, options) => {
      const result = await put(key, value, options);
      if (key.startsWith(`worker-bundles/${project.id}/`) && key.endsWith('/modules.json')) {
        index = key;
        throw new Error('connection lost before commit');
      }
      return result;
    });
    const { workerFiles: _inline, ...rest } = body;
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...rest,
          workerInput: {
            id,
            modules: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
            store: true,
          },
        }),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
    expect(response.status).toBe(500);
    vi.mocked(r2.put).mockRestore();
    expect(index).toBeDefined();
    const deploymentId = index!.split('/')[2];
    expect(await getDeployment(env.db, deploymentId)).toBeNull();
    // A failed deployment that ended past its grace period, written just now.
    const failed = await createDeployment(env.db, project.id, '{}');
    await env.db.update(deployments).set({ status: 'failed' }).where(eq(deployments.id, failed.id));
    const failedIndex = `worker-bundles/${project.id}/${failed.id}/modules.json`;
    await r2.put(failedIndex, '{}');

    await sweepBundles(afterGrace());
    expect(await r2.head(index!)).not.toBeNull();
    expect(await r2.head(failedIndex)).toBeNull();

    await sweepBundles(Date.now() + WORKER_MODULE_PROTECTION_MS + 1000);
    expect(await r2.head(index!)).toBeNull();
  });

  it('walks past a young bundle without a deployment row and deletes old ones', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const prefix = `worker-bundles/${project.id}/`;
    const list = r2.list.bind(r2);
    vi.spyOn(r2, 'list').mockImplementation((options) =>
      list(options?.prefix === prefix && options.delimiter ? { ...options, limit: 1 } : options),
    );
    const young = `${prefix}orphan-a/modules.json`;
    const old = [`${prefix}orphan-b/modules.json`, `${prefix}orphan-c/modules.json`];
    for (const key of [young, ...old]) {
      await r2.put(key, '{}');
    }
    const memory = r2 as unknown as { setUploadedAt(key: string, uploaded: Date): void };
    for (const key of old) {
      memory.setUploadedAt(key, new Date(Date.now() - WORKER_MODULE_PROTECTION_MS - 1000));
    }
    expect(await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db)).toBe(2);
    expect(await r2.head(young)).not.toBeNull();
    // The young prefix neither stops the walk nor makes it start over.
    expect(await env.ROUTING.get('worker-bundle-sweep:v2')).toBeNull();
    await sweepBundles();
    expect(await r2.head(young)).not.toBeNull();
    await sweepBundles(Date.now() + WORKER_MODULE_PROTECTION_MS + 1000);
    expect(await r2.head(young)).toBeNull();
  });

  it('resumes after a young bundle without a deployment row, not at it', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const prefix = `worker-bundles/${project.id}/`;
    const young = `${prefix}orphan-0/`;
    const old = Array.from({ length: 40 }, (_, index) => `${prefix}orphan-${index + 1}/`);
    const memory = r2 as unknown as { setUploadedAt(key: string, uploaded: Date): void };
    for (const bundle of [young, ...old]) {
      for (const name of ['a', 'b', 'c']) {
        await r2.put(`${bundle}${name}`, '{}');
        if (bundle !== young) {
          memory.setUploadedAt(
            `${bundle}${name}`,
            new Date(Date.now() - WORKER_MODULE_PROTECTION_MS - 1000),
          );
        }
      }
    }
    // One deployment prefix, and one object, per page: the deletes run out of budget.
    const list = r2.list.bind(r2);
    const youngLists = { count: 0 };
    vi.spyOn(r2, 'list').mockImplementation((options) => {
      if (options?.prefix === young) {
        youngLists.count++;
      }
      return list(options?.prefix?.startsWith(prefix) ? { ...options, limit: 1 } : options);
    });
    await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db);
    expect(await r2.head(`${young}a`)).not.toBeNull();
    const resume = (await env.ROUTING.get('worker-bundle-sweep:v2')) ?? '';
    expect(resume.startsWith(`${project.id}\n`)).toBe(true);
    // The young prefix stays, so the run resumes past it.
    expect(resume.slice(project.id.length + 1)).not.toBe('');
    youngLists.count = 0;
    await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db);
    expect(youngLists.count).toBe(0);
    await sweepBundles();
    for (const bundle of old) {
      expect(await r2.head(`${bundle}a`)).toBeNull();
    }
    expect(await r2.head(`${young}a`)).not.toBeNull();
  });

  it('resumes at the first unfinished bundle, past young ones listed on the same page', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const prefix = `worker-bundles/${project.id}/`;
    // One listing page: 48 young bundles without a deployment row, then an
    // old one. Checking the young ones spends the budget the old one needed.
    const young = Array.from(
      { length: 48 },
      (_, index) => `${prefix}young-${String(index).padStart(2, '0')}/`,
    );
    const old = `${prefix}zold/`;
    for (const bundle of [...young, old]) {
      await r2.put(`${bundle}modules.json`, '{}');
    }
    const memory = r2 as unknown as { setUploadedAt(key: string, uploaded: Date): void };
    memory.setUploadedAt(
      `${old}modules.json`,
      new Date(Date.now() - WORKER_MODULE_PROTECTION_MS - 1000),
    );
    await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db);
    expect(await r2.head(`${old}modules.json`)).not.toBeNull();
    expect(await env.ROUTING.get('worker-bundle-sweep:v2')).not.toBeNull();

    const list = r2.list.bind(r2);
    let youngLists = 0;
    vi.spyOn(r2, 'list').mockImplementation((options) => {
      if (young.some((bundle) => options?.prefix === bundle)) {
        youngLists++;
      }
      return list(options);
    });
    await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db);
    expect(youngLists).toBe(0);
    expect(await r2.head(`${old}modules.json`)).toBeNull();
    vi.mocked(r2.list).mockRestore();
    for (const bundle of young) {
      expect(await r2.head(`${bundle}modules.json`)).not.toBeNull();
    }
  });

  it('stays within its subrequest budget and resumes on the next run', async () => {
    await sweepBundles();
    const r2 = env.STATIC_ASSETS_R2;
    const strays = Array.from(
      { length: BUNDLE_SWEEP_SUBREQUEST_BUDGET },
      (_, index) =>
        `worker-bundles/prj_budget_${String(index).padStart(3, '0')}/dpl_gone/modules.json`,
    );
    for (const key of strays) {
      await r2.put(key, '{}');
    }
    let calls = 0;
    for (const method of ['list', 'delete', 'put', 'get', 'head'] as const) {
      const original = r2[method].bind(r2) as (...args: Array<unknown>) => Promise<unknown>;
      vi.spyOn(r2, method).mockImplementation((async (...args: Array<unknown>) => {
        calls++;
        return original(...args);
      }) as never);
    }
    for (const method of ['get', 'put', 'delete'] as const) {
      const original = env.ROUTING[method].bind(env.ROUTING) as (
        ...args: Array<unknown>
      ) => Promise<unknown>;
      vi.spyOn(env.ROUTING, method).mockImplementation((async (...args: Array<unknown>) => {
        calls++;
        return original(...args);
      }) as never);
    }
    const first = await sweepEndedDeploymentBundles(r2, env.ROUTING, env.db);
    expect(calls).toBeLessThanOrEqual(BUNDLE_SWEEP_SUBREQUEST_BUDGET);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(strays.length);
    vi.restoreAllMocks();
    await sweepBundles();
    for (const key of strays) {
      expect(await r2.head(key)).toBeNull();
    }
  });

  it('refuses to replace an existing Worker whose bindings are empty', async () => {
    const worker = await durableObjectWorkerName(project.id, binding.className);
    provider.state.hostScripts.set(worker, {
      classes: new Map(),
      bindings: [],
      metadata: {},
    });
    const result = await deploy();
    expect(result.events).toContainEqual(
      expect.objectContaining({ event: 'error', message: expect.stringContaining('ownership') }),
    );
    expect(writes).toHaveLength(0);
    expect(provider.state.hostScripts.get(worker)!.bindings).toEqual([]);
  });

  /**
   * After the `afterPut`-th class host upload, answer the next `reads` binding
   * reads of a class host as Cloudflare does for a script it does not show
   * yet: a 404 or an empty list.
   */
  function lagHostBindings(afterPut: number, reads: number, answer: '404' | 'empty' = '404') {
    let puts = 0;
    let lagging = 0;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = url.includes('/scripts/void-do-') ? url.split('/scripts/')[1] : undefined;
      if (path !== undefined && !path.includes('/') && init?.method === 'PUT') {
        const response = await stubbed(input, init);
        if (++puts === afterPut) {
          lagging = reads;
        }
        return response;
      }
      if (path?.endsWith('/bindings') && (init?.method ?? 'GET') === 'GET' && lagging > 0) {
        lagging--;
        return answer === 'empty'
          ? cfSuccess([])
          : Response.json(
              { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
              { status: 404 },
            );
      }
      return stubbed(input, init);
    });
  }

  it.each([
    { afterPut: 1, answer: '404' as const, step: 'creating the host' },
    { afterPut: 1, answer: 'empty' as const, step: 'creating the host' },
    { afterPut: 2, answer: '404' as const, step: 'publishing the release' },
    { afterPut: 2, answer: 'empty' as const, step: 'publishing the release' },
  ])(
    'waits for a class host to read back after $step (answer $answer)',
    async ({ afterPut, answer }) => {
      lagHostBindings(afterPut, 1, answer);
      const result = await deploy();
      expect(result.id).toBeDefined();
      expect((await getDeployment(env.db, result.id!))?.status).toBe('live');
      expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
        result.id,
      );
    },
  );

  it('fails a created class host that never reads back', async () => {
    // The first read and every retry miss it.
    lagHostBindings(1, 4);
    const result = await deploy();
    expect(result.id).toBeUndefined();
    expect(result.events).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: 'Durable Object was not visible after provisioning.',
      }),
    );
  });

  it('fails a published class host that never reads back', async () => {
    const first = await deploy();
    await deploy('two');
    lagHostBindings(1, 4);
    await expect(
      reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        await stored(first.id!),
      ),
    ).rejects.toThrow('Durable Object publication could not be verified.');
  });

  it('runs the published class through real RPC and retains data after upgrade, rollback, and restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'void-managed-native-'));
    let runtime: Miniflare | undefined;
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const start = async (id: string) => {
      await runtime?.dispose();
      const native = writes.filter((write) => write.name === worker).at(-1)!;
      const application = writes.find((write) => write.name === `user-${project.slug}-${id}`)!;
      const namespaceId = (await stored(id)).durableObjects!.runtime!.namespaces
        .WorkspaceDurableObject;
      const object = {
        className: binding.className,
        scriptName: worker,
        useSQLite: true,
        unsafeUniqueKey: namespaceId,
      };
      runtime = new Miniflare(
        convertV4MiniflareOptions({
          resourcePersistencePath: join(directory, 'state'),
          workers: [
            {
              name: 'application',
              modulesRoot: join(directory, 'application'),
              compatibilityDate: '2026-10-01',
              modules: [
                {
                  type: 'ESModule',
                  path: join(directory, 'application/index.js'),
                  contents: application.modules['index.js'],
                },
              ],
              durableObjects: { WORKSPACE: object },
            },
            {
              name: worker,
              modulesRoot: join(directory, worker),
              compatibilityDate: '2026-10-01',
              modules: Object.entries(native.modules)
                .sort(([a], [b]) =>
                  a === '__void_durable_entry.js'
                    ? -1
                    : b === '__void_durable_entry.js'
                      ? 1
                      : a.localeCompare(b),
                )
                .map(([name, contents]) => ({
                  type: 'ESModule' as const,
                  path: join(directory, worker, name),
                  contents,
                })),
              durableObjects: { WORKSPACE: object },
            },
          ],
        }),
      );
      return runtime.getWorker('application');
    };
    try {
      const first = await deploy();
      let client = await start(first.id!);
      expect(await (await client.fetch('https://app.test/')).json()).toEqual({
        code: 'one',
        value: 1,
      });
      const second = await deploy('two');
      client = await start(second.id!);
      expect(await (await client.fetch('https://app.test/')).json()).toEqual({
        code: 'two',
        value: 3,
      });
      expect((await rollback(first.id!)).status).toBe(200);
      client = await start(first.id!);
      expect(await (await client.fetch('https://app.test/')).json()).toEqual({
        code: 'one',
        value: 4,
      });
      client = await start(first.id!);
      expect(await (await client.fetch('https://app.test/')).json()).toEqual({
        code: 'one',
        value: 5,
      });
    } finally {
      await runtime?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
  it('preserves storage across deploy, rollback, removal, and re-addition', async () => {
    const first = await deploy();
    expect(first.events).not.toContainEqual(expect.objectContaining({ event: 'error' }));
    expect(first.id).toBeDefined();
    const initial = await stored(first.id!);
    const namespaceId = initial.durableObjects!.runtime!.namespaces.WorkspaceDurableObject;
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect(currentRelease(worker)).toBe(first.id);
    const resourceId = (await getProjectResources(env.db, project.id)).find(
      (resource) => resource.type === 'durable-object',
    )!.id;
    const second = await deploy('two');
    expect(second.id).toBeDefined();
    expect(
      (await stored(second.id!)).durableObjects!.runtime!.namespaces.WorkspaceDurableObject,
    ).toBe(namespaceId);
    expect(currentRelease(worker)).toBe(second.id);
    const response = await rollback(first.id!);
    expect(response.status).toBe(200);
    expect(currentRelease(worker)).toBe(first.id);
    expect(provider.state.hostScripts.get(worker)!.classes.get(binding.className)).toBe(
      namespaceId,
    );
    const removed = await deploy('removed', []);
    expect(removed.id).toBeDefined();
    expect(currentRelease(worker)).toBe('');
    const readded = await deploy('re-added');
    expect(readded.id).toBeDefined();
    expect(
      (await stored(readded.id!)).durableObjects!.runtime!.namespaces.WorkspaceDurableObject,
    ).toBe(namespaceId);
    expect(
      (await getProjectResources(env.db, project.id)).find(
        (resource) => resource.type === 'durable-object',
      )!.id,
    ).toBe(resourceId);
    const migrations = writes.filter((write) => write.name === worker && write.metadata.migrations);
    expect(migrations).toHaveLength(1);
    const activeWrite = writes.filter((write) => write.name === worker).at(-1)!;
    expect(activeWrite.modules['__void_durable_entry.js']).toContain(
      'export {WorkspaceDurableObject}',
    );
    expect(activeWrite.modules['__void_durable_entry.js']).toContain('status:404');
    const appWrite = writes.find((write) => write.name === `user-${project.slug}-${readded.id}`)!;
    expect(appWrite.metadata.bindings).toContainEqual({
      type: 'durable_object_namespace',
      name: 'WORKSPACE',
      namespace_id: namespaceId,
    });
  });

  it('keeps Workers Logs off when minimal runtime logs replay an older release', async () => {
    const first = await deploy();
    expect(first.id).toBeDefined();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect(writes.filter((write) => write.name === worker).at(-1)!.metadata.observability).toEqual({
      enabled: true,
      logs: { invocation_logs: true, head_sampling_rate: 1 },
    });
    env.PLATFORM_RUNTIME_LOGS = 'minimal';
    try {
      const second = await deploy('two');
      expect(second.id).toBeDefined();
      // The first release was saved with Workers Logs on.
      expect((await rollback(first.id!)).status).toBe(200);
      expect(currentRelease(worker)).toBe(first.id);
      expect(
        writes.filter((write) => write.name === worker).at(-1)!.metadata.observability,
      ).toEqual({ enabled: false });
    } finally {
      delete env.PLATFORM_RUNTIME_LOGS;
    }
  });

  it('turns Workers Logs back on when full runtime logs replay a minimal release', async () => {
    await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    env.PLATFORM_RUNTIME_LOGS = 'minimal';
    let minimal: Awaited<ReturnType<typeof deploy>>;
    try {
      minimal = await deploy('two');
      expect(
        writes.filter((write) => write.name === worker).at(-1)!.metadata.observability,
      ).toEqual({ enabled: false });
    } finally {
      delete env.PLATFORM_RUNTIME_LOGS;
    }
    await deploy('three');
    // The second release was saved with Workers Logs off.
    expect((await rollback(minimal.id!)).status).toBe(200);
    expect(currentRelease(worker)).toBe(minimal.id);
    expect(writes.filter((write) => write.name === worker).at(-1)!.metadata.observability).toEqual({
      enabled: true,
      logs: { invocation_logs: true, head_sampling_rate: 1 },
    });
  });

  it('restores committed code after a provider write succeeds but loses its acknowledgement', async () => {
    const first = await deploy();
    failPublication = true;
    const failed = await deploy('broken-ack');
    expect(failed.events.some((event) => event.event === 'error')).toBe(true);
    expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
      first.id,
    );
    expect(
      (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
        .active_deployment_id,
    ).toBe(first.id);
  });

  it('uploads class hosts before locking the project for the cutover', async () => {
    // A release replays every module onto each class host, which takes minutes
    // for a large app. A transaction held open that long loses its connection.
    const transaction = env.db.transaction.bind(env.db);
    let projectLocks = 0;
    vi.spyOn(env.db, 'transaction').mockImplementation(
      async (run: Parameters<typeof transaction>[0], config?: Parameters<typeof transaction>[1]) =>
        transaction(async (tx) => {
          const execute = tx.execute.bind(tx);
          let locked = false;
          vi.spyOn(tx, 'execute').mockImplementation((async (
            query: Parameters<typeof execute>[0],
          ) => {
            const text = JSON.stringify(query);
            if (!locked && text.includes('FROM projects') && text.includes('FOR UPDATE')) {
              locked = true;
              projectLocks++;
            }
            return execute(query);
          }) as typeof tx.execute);
          try {
            return await run(tx);
          } finally {
            if (locked) {
              projectLocks--;
            }
          }
        }, config),
    );
    const releaseUploads: Array<number> = [];
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== 'PUT' || !/\/scripts\/void-do-[^/]+$/.test(url)) {
        return stubbed(input, init);
      }
      const locks = projectLocks;
      const recorded = writes.length;
      const response = await stubbed(input, init);
      // Creating a missing host uploads a small idle script under the lock; a
      // release replay names the deployment it publishes.
      const write = writes.at(-1);
      if (writes.length > recorded && /"dpl_/.test(JSON.stringify(write?.metadata.bindings))) {
        releaseUploads.push(locks);
      }
      return response;
    });

    const first = await deploy();
    const second = await deploy('two');

    expect(first.id).toBeDefined();
    expect(second.id).toBeDefined();
    expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
      second.id,
    );
    expect(releaseUploads).toHaveLength(2);
    expect(releaseUploads).toEqual([0, 0]);
  });

  it('reports a failed class host upload as its own step', async () => {
    const first = await deploy();
    failPublication = true;
    const failed = await deploy('broken-ack');
    expect(failed.events.at(-1)).toMatchObject({ event: 'error', step: 'durable_objects' });
    expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
      first.id,
    );
  });

  it('keeps the live release on class hosts when a superseded upload lands late', async () => {
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const baselineStarted = performance.now();
    await deploy();
    const deployMs = performance.now() - baselineStarted;
    // Hold the next release replay until a later deployment has gone live.
    let releaseHeld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let holding = true;
    let reachedHost = false;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (holding && init?.method === 'PUT' && /\/scripts\/void-do-[^/]+$/.test(url)) {
        holding = false;
        reachedHost = true;
        await held;
      }
      return stubbed(input, init);
    });

    const superseded = deploy('two');
    await vi.waitFor(() => expect(reachedHost).toBe(true));
    // A later deploy takes over a cutover whose owner looks abandoned, as it
    // does when a newer CI run supersedes the build that owns it. It either
    // goes live or waits on the held deploy, depending on whether the held
    // upload keeps the project locked; release the upload either way.
    const pending = env.db
      .update(deployments)
      .set({ updated_at: new Date(Date.now() - CUTOVER_RECOVERY_STALE_MS - 1).toISOString() })
      .where(eq(deployments.status, 'cutover'))
      .then(() => deploy('three'));
    // An unblocked deploy goes live in about the time the baseline deploy took;
    // allow ten times that for a loaded machine before treating it as blocked.
    await Promise.race([
      pending,
      new Promise((resolve) => {
        setTimeout(resolve, deployMs * 10);
      }),
    ]);
    releaseHeld();
    const [winner] = await Promise.all([pending, superseded]);

    expect(winner.id).toBeDefined();
    expect(
      (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
        .active_deployment_id,
    ).toBe(winner.id);
    expect(currentRelease(worker)).toBe(winner.id);
  });

  it('stops moving class hosts once another deployment takes over the cutover', async () => {
    const first = await deploy('one', twoBatches);
    const workers = await Promise.all(
      twoBatches.map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    // Once the next release lands on its first host, a later deployment takes
    // over the cutover: it writes its own owner into the cutover intent.
    let superseded: string | undefined;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await stubbed(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const release = workers
        .filter((worker) => url.endsWith(`/scripts/${worker}`))
        .map(currentRelease)[0];
      if (
        init?.method === 'PUT' &&
        !superseded &&
        typeof release === 'string' &&
        release &&
        release !== first.id
      ) {
        superseded = release;
        await env.ROUTING.put(
          cutoverIntentKey(release),
          JSON.stringify({ projectId: project.id, ownerId: 'another-deploy', buildId: null }),
        );
      }
      return response;
    });

    const result = await deploy('two', twoBatches);

    expect(superseded).toBeDefined();
    expect(result.id).toBeUndefined();
    const releasesWritten = writes.map(
      (write) =>
        ((write.metadata.bindings ?? []) as Array<{ name: string; text?: string }>).find(
          (value) => value.name === '__VOID_DURABLE_DEPLOYMENT',
        )?.text,
    );
    // The batch in flight lands, and the next one never starts.
    expect(releasesWritten.filter((release) => release === superseded)).toHaveLength(
      HOST_MOVES_AT_ONCE,
    );
    expect(workers.map(currentRelease)).toEqual(workers.map(() => first.id));
  });

  it('stops moving class hosts after a committed takeover even when its cutover read is stale', async () => {
    const first = await deploy('one', twoBatches);
    const workers = await Promise.all(
      twoBatches.map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    // Once the next release lands on its first host, a takeover commits: the
    // deployment row leaves its cutover status. Workers KV is eventually
    // consistent, so this runner still reads its own cutover intent.
    let superseded: string | undefined;
    const routingGet = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<unknown>;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await stubbed(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const release = workers
        .filter((worker) => url.endsWith(`/scripts/${worker}`))
        .map(currentRelease)[0];
      if (
        init?.method === 'PUT' &&
        !superseded &&
        typeof release === 'string' &&
        release &&
        release !== first.id
      ) {
        superseded = release;
        const key = cutoverIntentKey(release);
        const stale = await routingGet(key);
        await env.ROUTING.put(
          key,
          JSON.stringify({ projectId: project.id, ownerId: 'another-deploy', buildId: null }),
        );
        vi.spyOn(env.ROUTING, 'get').mockImplementation(((name: string, options?: unknown) =>
          name === key
            ? Promise.resolve(stale)
            : (routingGet as (...args: Array<unknown>) => Promise<unknown>)(
                name,
                options,
              )) as never);
        await env.db
          .update(deployments)
          .set({ status: 'failed', error_message: 'abandoned cutover recovered' })
          .where(eq(deployments.id, release));
      }
      return response;
    });

    const result = await deploy('two', twoBatches);

    expect(superseded).toBeDefined();
    expect(result.id).toBeUndefined();
    const releasesWritten = writes.map(
      (write) =>
        ((write.metadata.bindings ?? []) as Array<{ name: string; text?: string }>).find(
          (value) => value.name === '__VOID_DURABLE_DEPLOYMENT',
        )?.text,
    );
    // The batch in flight lands, and the next one never starts.
    expect(releasesWritten.filter((release) => release === superseded)).toHaveLength(
      HOST_MOVES_AT_ONCE,
    );
    expect(workers.map(currentRelease)).toEqual(workers.map(() => first.id));
  });

  it('leaves class hosts on the deployment that took over when the superseded one restores them before it goes live', async () => {
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const first = await deploy();
    // The next release lands on the host, but its runner hears back only once
    // a later deployment has taken over the cutover and passed its fence.
    let releaseHeld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let holding = true;
    let reachedHost = false;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const response = await stubbed(input, init);
      if (holding && init?.method === 'PUT' && url.endsWith(`/scripts/${worker}`)) {
        holding = false;
        reachedHost = true;
        await held;
      }
      return response;
    });
    const superseded = deploy('two');
    await vi.waitFor(() => expect(reachedHost).toBe(true));
    const supersededId = String(currentRelease(worker));
    expect(supersededId).not.toBe(first.id);

    // The takeover writes the ready marker after its fence commits and before
    // it goes live. Let the superseded runner finish there: it finds it lost
    // the cutover and puts the hosts it moved back.
    const put = env.ROUTING.put.bind(env.ROUTING) as (...args: Array<unknown>) => Promise<void>;
    let restoredBeforeLive = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation((async (
      key: string,
      ...rest: Array<unknown>
    ) => {
      await put(key, ...rest);
      const takeover = key.startsWith(cutoverReadyKey('')) && key.slice(cutoverReadyKey('').length);
      if (takeover && takeover !== supersededId) {
        expect(currentRelease(worker)).toBe(takeover);
        releaseHeld();
        await superseded;
        restoredBeforeLive = true;
      }
    }) as never);
    await env.db
      .update(deployments)
      .set({ updated_at: new Date(Date.now() - CUTOVER_RECOVERY_STALE_MS - 1).toISOString() })
      .where(eq(deployments.id, supersededId));
    const winner = await deploy('three');

    expect((await superseded).id).toBeUndefined();
    expect(restoredBeforeLive).toBe(true);
    expect(winner.id).toBeDefined();
    expect(
      (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
        .active_deployment_id,
    ).toBe(winner.id);
    expect(currentRelease(worker)).toBe(winner.id);
  });

  it('keeps a returning class active when a deploy removes it during a takeover', async () => {
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const first = await deploy();
    expect(first.id).toBeDefined();
    const locks = trackProjectLocks();
    let entered!: (locks: number) => void;
    const started = new Promise<number>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hold = true;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (hold && init?.method === 'PUT' && url.endsWith('/scripts/' + worker)) {
        hold = false;
        entered(locks.held);
        await resume;
      }
      return stubbed(input, init);
    });
    const dropping = deploy('drop-class', []);
    const locked = await started;
    // An idle upload outside the fence can land after the winner is live.
    // Inside the fence, admission can only take the lock after it finishes.
    let winner: Awaited<ReturnType<typeof deploy>>;
    try {
      if (locked) {
        release();
        await dropping;
      } else {
        await env.db
          .update(deployments)
          .set({ updated_at: new Date(Date.now() - CUTOVER_RECOVERY_STALE_MS - 1).toISOString() })
          .where(eq(deployments.status, 'cutover'));
      }
      winner = await deploy('returning-class');
      expect(winner.id).toBeDefined();
    } finally {
      release();
      await dropping;
    }
    expect(currentRelease(worker)).toBe(winner.id);
  });

  it('moves back the hosts on a release even when a host it skips no longer matches the target', async () => {
    const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
    const first = await deploy('one', [binding, counter]);
    // The next release drops the counter class, which idles its host.
    const second = await deploy('two', [binding]);
    const [workspace, counterWorker] = await Promise.all(
      [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    expect(currentRelease(workspace)).toBe(second.id);
    const idle = currentRelease(counterWorker);
    expect(idle).not.toBe(second.id);
    const target = await stored(first.id!);
    target.durableObjects!.runtime!.namespaces.CounterDurableObject = 'foreign';

    await reconcileManagedDurableObjects(
      env as unknown as ApiEnv['Bindings'],
      env.db,
      project.id,
      first.id!,
      target,
      { onlyFrom: second.id },
    );

    expect(currentRelease(workspace)).toBe(first.id);
    expect(currentRelease(counterWorker)).toBe(idle);
  });

  it('ends each release upload at the deployment run deadline', async () => {
    const first = await deploy();
    const second = await deploy('two');
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect(currentRelease(worker)).toBe(second.id);
    const manifest = await stored(first.id!);
    const replay = (budgetMs: number) =>
      reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        manifest,
        { budget: new InvocationBudget(budgetMs) },
      );

    // Too little of the run is left: nothing is sent.
    const sent = writes.length;
    await expect(replay(30_000)).rejects.toThrow(DURABLE_OBJECT_UPLOAD_OUT_OF_TIME);
    expect(writes).toHaveLength(sent);
    expect(currentRelease(worker)).toBe(second.id);

    // Cloudflare takes the body and never answers. The upload may use half of
    // what is left of the run, keeping the rest to undo it, so it is cut at
    // 100 seconds, before the response limit would.
    stallPublication = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let outcome: unknown = 'pending';
      const settled = replay(200_000).then(
        () => (outcome = 'published'),
        (error: unknown) => (outcome = error),
      );
      await vi.waitFor(() => expect(stalled).toBe(true));
      await vi.advanceTimersByTimeAsync(100_000);
      await vi.waitFor(() => expect(outcome).not.toBe('pending'));
      expect(outcome).toMatchObject({
        message: 'The deployment reached its time limit during the Durable Object upload.',
      });
      await settled;
    } finally {
      // Let any upload still waiting reach its own limits.
      await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_BUDGET_MS);
      vi.useRealTimers();
    }
    expect(currentRelease(worker)).toBe(second.id);
  });

  it('keeps time to move back every batch of hosts it has moved', async () => {
    const first = await deploy('one', twoBatches);
    const second = await deploy('two', twoBatches);
    const workers = await Promise.all(
      twoBatches.map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    const budget = new InvocationBudget(300_000);
    // The first batch takes 100 seconds to move. Moving the next may then use
    // only half of what is left once 100 seconds to move the first back are
    // kept: 50 seconds, less than one attempt.
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => {
      // A slower host may still be reading its snapshot when the first upload finishes.
      const moved = workers.filter((worker) => currentRelease(worker) === first.id).length;
      return now() + (moved >= HOST_MOVES_AT_ONCE ? 100_000 : 0);
    });

    await expect(
      reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        await stored(first.id!),
        { budget },
      ),
    ).rejects.toThrow(DURABLE_OBJECT_UPLOAD_OUT_OF_TIME);
    const releases = workers.map(currentRelease);
    expect(releases.filter((value) => value === first.id)).toHaveLength(HOST_MOVES_AT_ONCE);
    expect(releases.filter((value) => value === second.id)).toHaveLength(1);
  });

  // How long the run leaves for its uploads.
  const uploadWindowMs = DEPLOYMENT_INVOCATION_MS - DEPLOYMENT_COMPENSATION_RESERVE_MS;

  /** Starts a queued deployment of release `two`, and returns how to run it. */
  async function queuedDeploy(customBindings = [binding]) {
    const queuedEnv = {
      ...env,
      DEPLOYMENTS_QUEUE: { send: vi.fn(async () => {}) },
    } as unknown as ApiEnv['Bindings'];
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
          'x-void-deploy-idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(deployBody('two', customBindings)),
      }),
      queuedEnv,
    );
    await response.body?.cancel();
    const id = response.headers.get('x-void-deployment-id')!;
    return {
      id,
      candidate: `user-${project.slug}-${id}`,
      run: () =>
        processDeploymentBatch(
          {
            queue: 'void-deployments',
            messages: [{ body: { deploymentId: id }, ack: vi.fn(), retry: vi.fn() }],
          } as unknown as MessageBatch<unknown>,
          queuedEnv,
        ),
    };
  }

  it('releases the Durable Object host after an application upload that used most of the run', async () => {
    // A large application upload ended 30 seconds before the run's upload
    // deadline. The host move needs one upload attempt and the time to undo
    // it, so it used to fail before sending anything, and so did every retry.
    const first = await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const queued = await queuedDeploy();
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(
      () =>
        now() + (provider.state.hostScripts.has(queued.candidate) ? uploadWindowMs - 30_000 : 0),
    );

    await queued.run();

    expect((await getDeploymentOperation(env.db, queued.id))?.events.at(-1)?.event).toMatchObject({
      event: 'done',
      deployment: queued.id,
    });
    expect((await getDeployment(env.db, queued.id))?.status).toBe('live');
    expect(currentRelease(worker)).toBe(queued.id);
    expect(currentRelease(worker)).not.toBe(first.id);
  });

  it('releases every Durable Object host after an application upload that used most of the run', async () => {
    // Each class has its own host. One after another, the second host had to
    // keep time to move the first back as well as its own, so it ran out of
    // time once the first took 100 seconds. Hosts now move at once.
    const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
    const first = await deploy('one', [binding, counter]);
    const workers = await Promise.all(
      [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    const queued = await queuedDeploy([binding, counter]);
    // Each host upload waits until both have started, or half a second, and
    // then the move has taken 100 seconds.
    let arrived = 0;
    let moved = false;
    let bothStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const name = /\/scripts\/([^/?]+)$/.exec(url)?.[1];
      if (init?.method === 'PUT' && name && workers.includes(name)) {
        if (++arrived === workers.length) {
          bothStarted();
        }
        await Promise.race([
          started,
          new Promise((resolve) => {
            realSetTimeout(resolve, 500);
          }),
        ]);
        moved = true;
      }
      return stubbed(input, init);
    });
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(
      () =>
        now() +
        (provider.state.hostScripts.has(queued.candidate) ? uploadWindowMs - 30_000 : 0) +
        (moved ? 100_000 : 0),
    );

    await queued.run();

    expect((await getDeploymentOperation(env.db, queued.id))?.events.at(-1)?.event).toMatchObject({
      event: 'done',
      deployment: queued.id,
    });
    expect(workers.map(currentRelease)).toEqual([queued.id, queued.id]);
    expect(currentRelease(workers[0])).not.toBe(first.id);
  });

  it('leaves the routing switch time after a host move that ends past the run deadline, and keeps time to move it back', async () => {
    await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    // A Workflow whose settings the routing switch writes at cutover.
    await env.db.insert(resources).values({
      id: 'res_report_workflow',
      project_id: project.id,
      type: 'workflow',
      cf_id: 'void-wf-report',
      binding_name: 'ReportWorkflow',
      metadata: { configurable: true },
    });
    vi.spyOn(workflows, 'prepareManagedWorkflows').mockResolvedValue([]);
    const settingsWrites: Array<{ at: number; deadline: number | undefined }> = [];
    vi.spyOn(workflows, 'prepareWorkflowSettingsChange').mockImplementation(
      async (_env, _projectId, _resource, _settings, deadline) => {
        // As the Workflows API client does: no request once the deadline passed.
        if (deadline !== undefined && deadline <= Date.now()) {
          throw new Error('The deployment reached its time limit managing Workflows.');
        }
        return {
          scheduleDelta: 0,
          apply: async () => {
            settingsWrites.push({ at: Date.now(), deadline });
          },
        };
      },
    );
    const queued = await queuedDeploy();
    // The application upload ends 50 seconds before the run's deadline, and the
    // host move takes 70 seconds, so it ends 20 seconds past it.
    let moving = false;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'PUT' && url.endsWith(`/scripts/${worker}`)) {
        moving = true;
      }
      return stubbed(input, init);
    });
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(
      () =>
        now() +
        (provider.state.hostScripts.has(queued.candidate) ? uploadWindowMs - 50_000 : 0) +
        (moving ? 70_000 : 0),
    );
    const runStartedAt = Date.now();

    await queued.run();

    expect((await getDeployment(env.db, queued.id))?.status).toBe('live');
    expect(currentRelease(worker)).toBe(queued.id);
    expect(settingsWrites).toHaveLength(1);
    const [write] = settingsWrites;
    expect(write.at).toBeGreaterThan(runStartedAt + uploadWindowMs);
    // The Workflow step gets half of what the routing switch has left, and the
    // routing switch ends 70 seconds before the cutover deadline, so that a
    // failure there leaves compensation as long as the move took.
    const routingDeadline = 2 * write.deadline! - write.at;
    expect(routingDeadline).toBeLessThanOrEqual(
      runStartedAt + uploadWindowMs + DEPLOYMENT_CUTOVER_MS - 70_000 + 1000,
    );
  });

  it.each([
    {
      phase: 'application binding verification',
      at: 'application upload',
      elapsed: uploadWindowMs,
      readsBindings: false,
      message:
        'The deployment reached its time limit while verifying application Durable Object bindings.',
    },
    {
      // The host move keeps half of what is left of the cutover to undo it:
      // 50 seconds, less than one attempt.
      phase: 'Durable Object host upload',
      at: 'host read',
      elapsed: uploadWindowMs + DEPLOYMENT_CUTOVER_MS - 100_000,
      readsBindings: true,
      message: DURABLE_OBJECT_UPLOAD_OUT_OF_TIME,
    },
  ])(
    'enforces the queued deadline during $phase',
    async ({ at, elapsed, readsBindings, message }) => {
      const first = await deploy();
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const { id, candidate, run } = await queuedDeploy();
      // The clock jumps once the application Worker exists, or once the host
      // move reads the host.
      let hostRead = false;
      const now = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(
        () =>
          now() +
          (provider.state.hostScripts.has(candidate) && (at === 'application upload' || hostRead)
            ? elapsed
            : 0),
      );
      const stubbed = globalThis.fetch;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (
          url.endsWith(`/scripts/${worker}/bindings`) &&
          provider.state.hostScripts.has(candidate)
        ) {
          hostRead = true;
        }
        return stubbed(input, init);
      });
      vi.stubGlobal('fetch', fetchMock);
      const sent = writes.filter((write) => write.name === worker).length;

      await run();

      expect((await getDeployment(env.db, id))?.status).toBe('failed');
      expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toMatchObject({
        event: 'error',
        message,
      });
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith(`/scripts/${candidate}/bindings`),
        ),
      ).toBe(readsBindings);
      expect(provider.state.hostScripts.has(candidate)).toBe(false);
      expect(writes.filter((write) => write.name === worker)).toHaveLength(sent);
      expect(currentRelease(worker)).toBe(first.id);
    },
  );

  it('finishes a secret change on every class host when it is sent again', async () => {
    const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
    await deploy('one', [binding, counter]);
    const hosts = await Promise.all(
      [binding, counter].map(({ className }) => durableObjectWorkerName(project.id, className)),
    );
    const updated = new Set<string>();
    let failed = false;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const host = hosts.find((name) => url.endsWith(`/scripts/${name}/secrets`));
      if (host === hosts[1] && !failed) {
        failed = true;
        return Response.json({ success: false, errors: [] }, { status: 500 });
      }
      const response = await stubbed(input, init);
      if (host && response.ok) {
        updated.add(host);
      }
      return response;
    });
    const change = () =>
      app.fetch(
        new Request(`http://localhost/projects/${project.id}/secrets/API_KEY`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: 'changed' }),
        }),
        env,
      );

    const first = await change();
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ error: 'secret_propagation_failed' });
    expect((await change()).status).toBe(200);
    expect([...updated].sort()).toEqual([...hosts].sort());
  });

  it('stops when a class host that held storage is gone', async () => {
    const first = await deploy();
    provider.state.hostScripts.delete(await durableObjectWorkerName(project.id, binding.className));
    const next = await deploy('removed', []);
    expect(next.id).toBeUndefined();
    expect((await getDeployment(env.db, first.id!))?.status).toBe('live');
  });

  it('gives class hosts a changed secret, and keeps it when a failed deploy moves them back', async () => {
    const first = await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const change = (name: string, method: 'PUT' | 'DELETE', value?: string) =>
      app.fetch(
        new Request(`http://localhost/projects/${project.id}/secrets/${name}`, {
          method,
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          ...(value !== undefined && { body: JSON.stringify({ value }) }),
        }),
        env,
      );
    const secret = async (method: 'PUT' | 'DELETE', value?: string) => {
      const response = await change('API_KEY', method, value);
      expect(response.status, await response.clone().text()).toBe(200);
    };
    const secretCalls = () =>
      provider.mock.calls.flatMap(([url, init]) =>
        String(url).includes(`/scripts/${worker}/secrets`)
          ? [[init?.method, typeof init?.body === 'string' ? JSON.parse(init.body) : undefined]]
          : [],
      );
    const restoredSecrets = async () => {
      failPublication = true;
      const failed = await deploy('two');
      expect(failed.events.some((event) => event.event === 'error')).toBe(true);
      expect(currentRelease(worker)).toBe(first.id);
      return provider.state.hostScripts
        .get(worker)!
        .bindings.filter(({ name }) => name === 'API_KEY');
    };

    // One failed R2 write must not leave the classes on the old value.
    const put = env.STATIC_ASSETS_R2.put.bind(env.STATIC_ASSETS_R2);
    let failedWrites = 0;
    vi.spyOn(env.STATIC_ASSETS_R2, 'put').mockImplementation(async (key, value, options) => {
      if (key.endsWith(`${first.id}/durable/snapshot.json`) && failedWrites++ === 0) {
        throw new Error('put: internal error (10001)');
      }
      return put(key, value, options);
    });
    await secret('PUT', 'changed');
    expect(failedWrites).toBe(2);
    expect(secretCalls()).toEqual([
      ['PUT', { name: 'API_KEY', text: 'changed', type: 'secret_text' }],
    ]);
    expect(await restoredSecrets()).toEqual([
      { type: 'secret_text', name: 'API_KEY', text: 'changed' },
    ]);

    await secret('DELETE');
    expect(secretCalls().at(-1)).toEqual(['DELETE', undefined]);
    expect(await restoredSecrets()).toEqual([]);

    // A secret with a binding's name would take its place in the release snapshot.
    const refused = await change(binding.bindingName, 'PUT', 'value');
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'reserved_binding_name' });
  });

  it('adds another class without migrating or replacing the existing namespace', async () => {
    const first = await deploy();
    const next = await deploy('two-classes', [
      binding,
      { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' },
    ]);
    expect(next.id).toBeDefined();
    expect(
      (await stored(next.id!)).durableObjects!.runtime!.namespaces.WorkspaceDurableObject,
    ).toBe((await stored(first.id!)).durableObjects!.runtime!.namespaces.WorkspaceDurableObject);
    expect(
      (await getProjectResources(env.db, project.id)).filter(
        (value) => value.type === 'durable-object',
      ),
    ).toHaveLength(2);
  });

  it('restores active class code when removing it fails before the routing write', async () => {
    const first = await deploy();
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === project.slug && !failed) {
        failed = true;
        throw new Error('routing publication failed');
      }
      return put(key, value, options);
    });
    const result = await deploy('removed', []);
    expect(result.events.some((event) => event.event === 'error')).toBe(true);
    expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
      first.id,
    );
  });

  it('moves class hosts back before locking the project to compensate a failed deploy', async () => {
    // Moving a host back replays every module of the live release onto it,
    // which takes minutes for a large app. A transaction held open that long
    // loses its connection, leaving the host on the failed release.
    const locks = trackProjectLocks();
    const first = await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const restores: Array<number> = [];
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== 'PUT' || !url.endsWith(`/scripts/${worker}`)) {
        return stubbed(input, init);
      }
      const held = locks.held;
      const response = await stubbed(input, init);
      if (currentRelease(worker) === first.id) {
        restores.push(held);
      }
      return response;
    });
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === project.slug && !failed && currentRelease(worker) !== first.id) {
        failed = true;
        throw new Error('routing publication failed');
      }
      return put(key, value, options);
    });

    const result = await deploy('two');

    expect(failed).toBe(true);
    expect(result.events.at(-1)).toMatchObject({ event: 'error' });
    expect(currentRelease(worker)).toBe(first.id);
    expect(restores).toEqual([0]);
  });

  it('keeps other deploys out while compensation moves class hosts outside the lock', async () => {
    const first = await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === project.slug && !failed && currentRelease(worker) !== first.id) {
        failed = true;
        throw new Error('routing publication failed');
      }
      return put(key, value, options);
    });
    // Hold the first restore of the failed deploy while another deploy runs.
    // Cloudflare then applies the restore, but its response is lost.
    let competing: Response | undefined;
    let held = false;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!failed || held || init?.method !== 'PUT' || !url.endsWith(`/scripts/${worker}`)) {
        return stubbed(input, init);
      }
      held = true;
      competing = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(deployBody('three')),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      await readAllEvents(competing);
      await stubbed(input, init);
      throw new Error('connection lost after Durable Object publication');
    });

    const result = await deploy('two');

    expect(held).toBe(true);
    expect(result.events.at(-1)).toMatchObject({ event: 'error' });
    expect(competing?.status).toBe(409);
    const active = (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
      .active_deployment_id;
    expect(active).toBe(first.id);
    expect(currentRelease(worker)).toBe(active);
  });

  it('lets the next deploy recover a compensation that could not restore class hosts', async () => {
    const first = await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === project.slug && !failed && currentRelease(worker) !== first.id) {
        failed = true;
        throw new Error('routing publication failed');
      }
      return put(key, value, options);
    });
    let restoring = true;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (failed && restoring && init?.method === 'PUT' && url.endsWith(`/scripts/${worker}`)) {
        throw new Error('Cloudflare is unavailable');
      }
      return stubbed(input, init);
    });

    const broken = await deploy('two');
    expect(broken.events.at(-1)).toMatchObject({ event: 'error' });
    restoring = false;
    const next = await deploy('three');

    expect(next.response.status).toBe(200);
    expect(next.id).toBeDefined();
    expect(currentRelease(worker)).toBe(next.id);
  });

  it('fails a compensated deploy without a compensated marker', async () => {
    const first = await deploy();
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    let markerWrites = 0;
    const routingPut = vi
      .spyOn(env.ROUTING, 'put')
      .mockImplementation(async (key, value, options) => {
        if (key === project.slug && !failed && currentRelease(worker) !== first.id) {
          failed = true;
          throw new Error('routing publication failed');
        }
        if (key.startsWith('cutover-compensated:')) {
          markerWrites++;
        }
        return put(key, value, options);
      });

    const broken = await deploy('two');
    expect(broken.events.at(-1)).toMatchObject({ event: 'error' });
    const [abandoned] = (
      await env.db.select().from(deployments).where(eq(deployments.project_id, project.id))
    ).filter(({ id }) => id !== first.id);
    expect(abandoned.status).toBe('failed');
    expect(markerWrites).toBe(0);
    expect(await env.ROUTING.get(`cutover-compensated:${abandoned.id}`)).toBeNull();
    expect(currentRelease(worker)).toBe(first.id);
    routingPut.mockRestore();
    const next = await deploy('three');

    expect(next.response.status).toBe(200);
    expect(next.id).toBeDefined();
    expect(currentRelease(worker)).toBe(next.id);
  });

  it.each(['inline', 'queued'])(
    'admits a new %s deploy after a failed cutover has restored the project',
    async (mode) => {
      const first = await deploy();
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const put = env.ROUTING.put.bind(env.ROUTING);
      let failed = false;
      vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
        if (key === project.slug && !failed && currentRelease(worker) !== first.id) {
          failed = true;
          throw new Error('routing publication failed');
        }
        return put(key, value, options);
      });
      // A transient KV error during cleanup must not hold the project's deployment lease.
      const remove = env.ROUTING.delete.bind(env.ROUTING);
      let failedMarker: string | undefined;
      vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
        if (failed && !failedMarker && key.startsWith('cutover-intent:')) {
          failedMarker = key;
          throw new Error('temporary KV delete failure');
        }
        return remove(key);
      });
      // The isolate is evicted while deleting the failed Worker after the restore commits.
      let dead = false;
      let reachedCleanup!: () => void;
      const cleanupReached = new Promise<void>((resolve) => {
        reachedCleanup = resolve;
      });
      let evict!: (error: Error) => void;
      const evicted = new Promise<never>((_, reject) => {
        evict = reject;
      });
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (
          failed &&
          !dead &&
          init?.method === 'DELETE' &&
          url.includes('/dispatch/namespaces/') &&
          !url.includes('/scripts/void-do-')
        ) {
          dead = true;
          reachedCleanup();
          return evicted;
        }
        return stubbed(input, init);
      });

      const queuedEnv = {
        ...env,
        DEPLOYMENTS_QUEUE: { send: vi.fn(async () => {}) },
      } as unknown as ApiEnv['Bindings'];
      const deliver = (id: string) =>
        processDeploymentBatch(
          {
            queue: 'void-deployments',
            messages: [{ body: { deploymentId: id }, ack: vi.fn(), retry: vi.fn() }],
          } as unknown as MessageBatch<unknown>,
          queuedEnv,
        );
      const deployInMode = async (code: string) => {
        if (mode === 'inline') {
          return deploy(code);
        }
        const response = await app.fetch(
          new Request(`http://localhost/projects/${project.id}/deploy`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(deployBody(code)),
          }),
          queuedEnv,
        );
        await response.body?.cancel();
        const id = response.headers.get('x-void-deployment-id');
        if (id) {
          await deliver(id);
        }
        const event = id && (await getDeploymentOperation(env.db, id))?.events.at(-1)?.event;
        return { response, id: event && event.event === 'done' ? event.deployment : undefined };
      };
      const broken = deployInMode('two');
      await Promise.race([
        cleanupReached,
        broken.then(() => {
          throw new Error('Failed deployment never reached candidate cleanup');
        }),
      ]);
      const [abandoned] = (
        await env.db.select().from(deployments).where(eq(deployments.project_id, project.id))
      ).filter(({ id }) => id !== first.id);
      expect(abandoned.status).toBe('failed');
      expect(currentRelease(worker)).toBe(first.id);
      const next = await deployInMode('three');
      try {
        // Permanent eviction here must leave no cutover markers for the failed deployment.
        expect(failedMarker).toBe(cutoverIntentKey(abandoned.id));
        expect(await env.ROUTING.get(cutoverIntentKey(abandoned.id))).toBeNull();
        expect(await env.ROUTING.get(cutoverReadyKey(abandoned.id))).toBeNull();
        if (mode === 'queued') {
          expect((await getDeploymentOperation(env.db, abandoned.id))?.status).toBe('cleaning');
          // Redelivery after eviction must still clean this candidate's Worker.
          await env.db
            .update(deploymentOperations)
            .set({ lease_expires_at: new Date(0).toISOString() })
            .where(eq(deploymentOperations.id, abandoned.id));
          await deliver(abandoned.id);
          expect((await getDeploymentOperation(env.db, abandoned.id))?.status).toBe('terminal');
          expect(provider.state.hostScripts.has(`user-${project.slug}-${abandoned.id}`)).toBe(
            false,
          );
        }
      } finally {
        evict(new Error('isolate evicted'));
        await broken;
      }

      expect(next.response.status).toBe(200);
      expect(next.id).toBeDefined();
      expect(currentRelease(worker)).toBe(next.id);
      expect((await getDeployment(env.db, abandoned.id))?.status).toBe('failed');
      expect(await env.ROUTING.get(`cutover-compensated:${abandoned.id}`)).toBeNull();
      expect(await env.ROUTING.get(`cutover-intent:${abandoned.id}`)).toBeNull();
    },
  );

  it('moves class hosts for a rollback, and back after it fails, without locking the project', async () => {
    const first = await deploy();
    const second = await deploy('two');
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const locks = trackProjectLocks();
    const uploads: Array<{ release: unknown; locks: number }> = [];
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== 'PUT' || !url.endsWith(`/scripts/${worker}`)) {
        return stubbed(input, init);
      }
      const held = locks.held;
      const response = await stubbed(input, init);
      uploads.push({ release: currentRelease(worker), locks: held });
      return response;
    });
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === project.slug && !failed) {
        failed = true;
        throw new Error('routing publication failed');
      }
      return put(key, value, options);
    });

    const failedRollback = await rollback(first.id!);
    expect(failedRollback.status).toBe(500);
    expect(currentRelease(worker)).toBe(second.id);
    expect(uploads).toEqual([
      { release: first.id, locks: 0 },
      { release: second.id, locks: 0 },
    ]);

    uploads.length = 0;
    const rolledBack = await rollback(first.id!);
    expect(rolledBack.status).toBe(200);
    expect(currentRelease(worker)).toBe(first.id);
    expect(uploads).toEqual([{ release: first.id, locks: 0 }]);
  });

  /**
   * Class hosts in two batches on the second of two deployments, and a hook
   * that runs after each rollback upload that moves a host to the first.
   */
  async function rollbackTwoBatches(afterMove: (moved: number) => Promise<void>) {
    const first = await deploy('one', twoBatches);
    const second = await deploy('two', twoBatches);
    const workers = await Promise.all(
      twoBatches.map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    let moved = 0;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await stubbed(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const worker = workers.find((value) => url.endsWith(`/scripts/${value}`));
      if (init?.method === 'PUT' && worker && currentRelease(worker) === first.id) {
        await afterMove(++moved);
      }
      return response;
    });
    const response = await rollback(first.id!);
    return { first, second, workers, response, moved: () => moved };
  }
  const leaseRow = async () =>
    (await env.db.select().from(deployments).where(eq(deployments.source, 'rollback-lease')))[0];

  it('stops moving class hosts for a rollback once its lease is taken over', async () => {
    const result = await rollbackTwoBatches(async (moved) => {
      if (moved !== 1) {
        return;
      }
      // A same-target retry adopts a lease it finds stale.
      const lease = await leaseRow();
      const manifest = JSON.parse(lease.manifest!) as Record<string, unknown>;
      await env.db
        .update(deployments)
        .set({ manifest: JSON.stringify({ ...manifest, ownerId: 'another-rollback' }) })
        .where(eq(deployments.id, lease.id));
    });

    expect(result.response.status).toBe(409);
    expect(result.moved()).toBe(HOST_MOVES_AT_ONCE);
    expect(result.workers.map(currentRelease)).toEqual(
      expect.arrayContaining([result.first.id, result.second.id]),
    );
    expect(JSON.parse((await leaseRow()).manifest!)).toMatchObject({ ownerId: 'another-rollback' });
  });

  it('keeps its rollback lease fresh between batches of class host moves', async () => {
    const ages: Array<number> = [];
    const result = await rollbackTwoBatches(async (moved) => {
      const lease = await leaseRow();
      ages.push(Date.now() - databaseTimestampMs(lease.updated_at)!);
      if (moved === 1) {
        // The first batch took longer than a running lease stays unadoptable.
        await env.db
          .update(deployments)
          .set({ updated_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
          .where(eq(deployments.id, lease.id));
      }
    });

    expect(result.response.status).toBe(200);
    expect(result.moved()).toBe(twoBatches.length);
    expect(ages).toHaveLength(twoBatches.length);
    expect(ages.at(-1)).toBeLessThan(60_000);
    expect(result.workers.map(currentRelease)).toEqual(result.workers.map(() => result.first.id));
  });

  it.each([
    { target: 'has both classes', targetHasCounter: true },
    { target: 'lacks the second class', targetHasCounter: false },
  ])(
    'puts back every host it can after a failed rollback whose target $target',
    async ({ targetHasCounter }) => {
      // Hosts move together, so one that fails leaves the others moved. The
      // undo must not stop at the failed host and leave the others on the
      // target's code, or serving 503 when the target has no such class.
      const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
      const first = await deploy('one', targetHasCounter ? [binding, counter] : [binding]);
      const second = await deploy('two', [binding, counter]);
      const [workspace, counterWorker] = await Promise.all(
        [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
      );
      // The workspace host's bindings read after the rollback's check fails.
      let workspaceReads = 0;
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (
          (init?.method ?? 'GET') === 'GET' &&
          url.endsWith(`/scripts/${workspace}/bindings`) &&
          ++workspaceReads > 1
        ) {
          return Response.json(
            { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
            { status: 404 },
          );
        }
        return stubbed(input, init);
      });
      const errors = vi.spyOn(console, 'error');

      const response = await rollback(first.id!);

      expect(response.status).toBe(500);
      expect(currentRelease(counterWorker)).toBe(second.id);
      expect(currentRelease(workspace)).toBe(second.id);
      const reported = errors.mock.calls
        .flat()
        .flatMap((value): Array<unknown> =>
          value instanceof AggregateError ? (value.errors as Array<unknown>) : [],
        )
        .filter((value): value is Error => value instanceof Error)
        .map((value) => value.message);
      expect(reported).toContain(
        'Durable Object hosts could not be restored: WorkspaceDurableObject.',
      );
    },
  );

  it('puts back every host it can when compensating a failed deploy', async () => {
    const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
    const first = await deploy('one', [binding, counter]);
    const [workspace, counterWorker] = await Promise.all(
      [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    // Once the application Worker is uploaded, the workspace host's bindings
    // read after the host check fails.
    let uploaded = false;
    let workspaceReads = 0;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'PUT' && url.includes(`/scripts/user-${project.slug}-`)) {
        uploaded = true;
      }
      if (
        uploaded &&
        (init?.method ?? 'GET') === 'GET' &&
        url.endsWith(`/scripts/${workspace}/bindings`) &&
        ++workspaceReads > 1
      ) {
        return Response.json(
          { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
          { status: 404 },
        );
      }
      return stubbed(input, init);
    });

    const result = await deploy('two', [binding, counter]);

    expect(result.id).toBeUndefined();
    expect(currentRelease(counterWorker)).toBe(first.id);
    expect(currentRelease(workspace)).toBe(first.id);
  });

  it('rejects an unconfirmed destructive rollback before moving any class host', async () => {
    const first = await deploy();
    const second = await deploy('two');
    await env.db
      .update(deployments)
      .set({ applied_migrations: JSON.stringify(['002_drop_column.sql']) })
      .where(eq(deployments.id, second.id!));
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const sent = writes.filter((write) => write.name === worker).length;

    const response = await rollback(first.id!);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      destructiveMigrations: ['002_drop_column.sql'],
    });
    expect(writes.filter((write) => write.name === worker)).toHaveLength(sent);
    expect(currentRelease(worker)).toBe(second.id);
  });

  it('rejects a rollback over the current schedule limit before moving its class host', async () => {
    const target = await deploy('one');
    const active = await deploy('two');
    const manifest = await stored(target.id!);
    manifest.workflows = [
      {
        bindingName: 'WORKFLOW_REPORT',
        className: 'ReportWorkflow',
        settings: { schedules: [{ cron: '0 0 * * 1' }, { cron: '0 0 * * 2' }] },
      },
    ];
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify(manifest) })
      .where(eq(deployments.id, target.id!));
    await env.db.update(users).set({ plan: 'free' }).where(eq(users.id, user.id));
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const priorWrites = writes.filter((write) => write.name === worker).length;

    const response = await rollback(target.id!);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'workflow_schedule_limit_exceeded' });
    expect(writes.filter((write) => write.name === worker)).toHaveLength(priorWrites);
    expect(currentRelease(worker)).toBe(active.id);
  });

  it('idles a first release after a lost publication acknowledgement without deleting storage', async () => {
    failPublication = true;
    const failed = await deploy();
    expect(failed.events.some((event) => event.event === 'error')).toBe(true);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const namespaceId = provider.state.hostScripts.get(worker)!.classes.get(binding.className);
    expect(currentRelease(worker)).toBe('');
    const next = await deploy();
    expect(next.id).toBeDefined();
    expect(
      (await stored(next.id!)).durableObjects!.runtime!.namespaces.WorkspaceDurableObject,
    ).toBe(namespaceId);
  });

  it('cleans up project-owned namespaces through the project deletion workflow', async () => {
    skipOrphanSweepDelay();
    await deploy();
    await env.STATIC_ASSETS_R2.put(`worker-modules/${project.id}/${'d'.repeat(64)}`, 'stored');
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
    expect(response.status).toBe(200);
    expect(provider.state.hostScripts.has(worker)).toBe(false);
    expect(await getProjectResources(env.db, project.id)).toHaveLength(0);
    expect(
      (await env.STATIC_ASSETS_R2.list({ prefix: `worker-modules/${project.id}/` })).objects,
    ).toEqual([]);
  });

  it('refreshes script-scoped assets when publishing and rolling back class code', async () => {
    const hash = assetHash(new Uint8Array([1]), '/app.js');
    await stageUploadedAsset(env, project.id, hash, new Uint8Array([1]));
    const assetManifest = { '/app.js': { blake3: hash, md5: 'b'.repeat(32), size: 1 } };
    const first = await deploy('one', [binding], {}, assetManifest);
    expect(first.id).toBeDefined();
    const second = await deploy('two', [binding], {}, assetManifest);
    expect(second.id).toBeDefined();
    expect((await rollback(first.id!)).status).toBe(200);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const published = writes.filter((write) => write.name === worker && write.metadata.assets);
    expect(published).toHaveLength(3);
    for (const write of published) {
      expect(write.metadata.bindings).toContainEqual({ type: 'assets', name: 'ASSETS' });
    }
    const sessions = provider.mock.calls.filter(([url]) =>
      String(url).includes(`/scripts/${worker}/assets-upload-session`),
    );
    expect(sessions).toHaveLength(3);
  });

  it('shares three asset uploads across the hosts that move together', async () => {
    // Each host move uploads its assets. Moving four hosts at once with three
    // uploads each held twelve buckets of asset bytes at a time.
    const classes = twoBatches.slice(0, HOST_MOVES_AT_ONCE);
    const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
    for (let index = 0; index < 4; index++) {
      const bytes = new Uint8Array([index]);
      const hash = assetHash(bytes, `/asset-${index}.js`);
      await stageUploadedAsset(env, project.id, hash, bytes);
      assetManifest[`/asset-${index}.js`] = { blake3: hash, md5: 'b'.repeat(32), size: 1 };
    }
    const first = await deploy('one', classes, {}, assetManifest);
    expect(first.id).toBeDefined();
    // Each host's session asks for every asset, one per bucket, and each
    // upload stays open briefly so the uploads of different hosts overlap.
    const buckets = new Map<string, number>();
    const uploaded = new Map<string, number>();
    let active = 0;
    let peak = 0;
    const stubbed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const host = /\/scripts\/(void-do-[^/]+)\/assets-upload-session/.exec(url)?.[1];
      if (host) {
        const response = await stubbed(input, init);
        const body = await response.json<{ result: { buckets: Array<Array<string>> } }>();
        const hashes = body.result.buckets.flat();
        buckets.set(host, hashes.length);
        return cfSuccess({ jwt: host, buckets: hashes.map((hash) => [hash]) });
      }
      const session = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '');
      if (init?.method !== 'POST' || !url.includes('/workers/assets/upload') || !session) {
        return stubbed(input, init);
      }
      if (!buckets.has(session)) {
        return stubbed(input, init);
      }
      active++;
      peak = Math.max(peak, active);
      try {
        await new Response(init.body).arrayBuffer();
        await new Promise((resolve) => {
          realSetTimeout(resolve, 50);
        });
        const count = (uploaded.get(session) ?? 0) + 1;
        uploaded.set(session, count);
        return cfSuccess(count === buckets.get(session) ? { jwt: `${session}-done` } : {});
      } finally {
        active--;
      }
    });

    const second = await deploy('two', classes, {}, assetManifest);

    expect(second.id).toBeDefined();
    const workers = await Promise.all(
      classes.map((value) => durableObjectWorkerName(project.id, value.className)),
    );
    expect(workers.map(currentRelease)).toEqual(workers.map(() => second.id));
    expect([...buckets.keys()].sort()).toEqual([...workers].sort());
    expect(peak).toBe(3);
  });

  it('reads a restored host’s assets a few at a time', async () => {
    const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
    const keys: Array<string> = [];
    // More assets than the pool runs at once, so it refills several times.
    for (let index = 0; index < 4 * R2_CALLS_AWAITING_HEADERS; index++) {
      const hash = assetHash(new Uint8Array([index]), `/asset-${index}.js`);
      keys.push(`assets/${project.id}/${hash}`);
      await stageUploadedAsset(env, project.id, hash, new Uint8Array([index]));
      assetManifest[`/asset-${index}.js`] = { blake3: hash, md5: 'b'.repeat(32), size: 1 };
    }
    const first = await deploy('one', [binding], {}, assetManifest);
    expect(first.id).toBeDefined();
    const second = await deploy('two', [binding], {}, assetManifest);
    expect(second.id).toBeDefined();

    const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
    const read = new Set<string>();
    let active = 0;
    let peak = 0;
    vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(
      async (key: string, options?: R2GetOptions) => {
        if (!key.startsWith(`assets/${project.id}/`)) {
          return get(key, options);
        }
        active++;
        peak = Math.max(peak, active);
        try {
          read.add(key);
          return await get(key, options);
        } finally {
          active--;
        }
      },
    );

    await reconcileManagedDurableObjects(
      env as unknown as ApiEnv['Bindings'],
      env.db,
      project.id,
      first.id!,
      await stored(first.id!),
    );
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect(currentRelease(worker)).toBe(first.id);
    // The deploy cache buster is read too.
    expect([...read]).toEqual(expect.arrayContaining(keys));
    expect(peak).toBe(R2_CALLS_AWAITING_HEADERS);
  });

  it.each([false, true])(
    'holds only the restored host’s asset buckets being sent, with failed first uploads=%s',
    async (failFirstUpload) => {
      const assetSize = 16 * 1024;
      // Three buckets upload at once, each holding one asset.
      const budget = 3 * assetSize;
      const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
      for (let index = 0; index < 10; index++) {
        const bytes = new Uint8Array(assetSize).fill(index);
        const hash = assetHash(bytes, `/asset-${index}.js`);
        await stageUploadedAsset(env, project.id, hash, bytes);
        assetManifest[`/asset-${index}.js`] = {
          blake3: hash,
          md5: 'b'.repeat(32),
          size: assetSize,
        };
      }
      const first = await deploy('one', [binding], {}, assetManifest);
      expect(first.id).toBeDefined();
      await deploy('two', [binding], {}, assetManifest);

      retryAssetUploadsAtOnce();
      const held = trackHeldAssetBytes(env.STATIC_ASSETS_R2, project.id, { failFirstUpload });
      await reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        await stored(first.id!),
      );
      const worker = await durableObjectWorkerName(project.id, binding.className);
      expect(currentRelease(worker)).toBe(first.id);
      expect(held.read).toBeGreaterThanOrEqual(10 * assetSize);
      expect(held.held).toBe(0);
      expect(held.peak).toBeLessThanOrEqual(budget);
    },
  );

  it('fails a host restore on an asset that differs from its hash and keeps the object', async () => {
    const hash = assetHash(new Uint8Array([1]), '/app.js');
    const key = `assets/${project.id}/${hash}`;
    await stageUploadedAsset(env, project.id, hash, new Uint8Array([1]));
    const assetManifest = { '/app.js': { blake3: hash, md5: 'b'.repeat(32), size: 1 } };
    const first = await deploy('one', [binding], {}, assetManifest);
    await deploy('two', [binding], {}, assetManifest);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    await env.STATIC_ASSETS_R2.put(key, new Uint8Array([2]));

    await expect(
      reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        await stored(first.id!),
      ),
    ).rejects.toThrow(new AssetDigestError(hash));
    // A restore replays a saved release, so it fails closed without deleting.
    expect([...new Uint8Array(await (await env.STATIC_ASSETS_R2.get(key))!.arrayBuffer())]).toEqual(
      [2],
    );
    expect(currentRelease(worker)).not.toBe(first.id);
  });

  it('ends a restored host’s asset reads at the release deadline', async () => {
    const hash = assetHash(new Uint8Array([1]), '/app.js');
    await stageUploadedAsset(env, project.id, hash, new Uint8Array([1]));
    const assetManifest = { '/app.js': { blake3: hash, md5: 'b'.repeat(32), size: 1 } };
    const first = await deploy('one', [binding], {}, assetManifest);
    await deploy('two', [binding], {}, assetManifest);
    const worker = await durableObjectWorkerName(project.id, binding.className);

    const reads = holdAssetReads();
    const manifest = await stored(first.id!);
    const sent = writes.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let outcome: unknown = 'pending';
      void reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        manifest,
        { budget: new InvocationBudget(WORKER_UPLOAD_BUDGET_MS) },
      ).then(
        () => (outcome = 'published'),
        (error: unknown) => (outcome = error),
      );
      await vi.waitFor(() => expect(reads.held.size).toBeGreaterThan(0));
      // The host may use half of what is left of the run.
      await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_BUDGET_MS / 2);
      await vi.waitFor(() => expect(outcome).not.toBe('pending'));
      expect(outcome).toMatchObject({
        message: 'The deployment reached its time limit while reading Durable Object assets.',
      });
    } finally {
      vi.useRealTimers();
    }
    await reads.settleLate();
    expect(reads.late).toEqual({ fallbacks: 0, bodies: 0 });
    expect(writes).toHaveLength(sent);
    expect(currentRelease(worker)).not.toBe(first.id);
  });

  it('aborts an asset body that stalls after R2 returns its headers', async () => {
    const hash = assetHash(new Uint8Array([1]), '/asset.js');
    const key = `assets/${project.id}/${hash}`;
    const manifest = { '/asset.js': { blake3: hash, md5: 'b'.repeat(32), size: 1 } };
    await stageUploadedAsset(env, project.id, hash, new Uint8Array([1]));
    const first = await deploy('first', [binding], {}, manifest);
    await deploy('two', [binding], {}, manifest);
    const r2 = env.STATIC_ASSETS_R2;
    const get = r2.get.bind(r2);
    const pulling = vi.fn();
    const cancel = vi.fn();
    vi.spyOn(r2, 'get').mockImplementation(async (requested, options) => {
      const object = await get(requested, options);
      if (object && requested === key) {
        const body = new ReadableStream<Uint8Array>(
          { pull: pulling, cancel },
          { highWaterMark: 0 },
        );
        return Object.assign(object, { body, arrayBuffer: () => new Response(body).arrayBuffer() });
      }
      return object;
    });
    const release = await stored(first.id!);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const restore = reconcileManagedDurableObjects(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        project.id,
        first.id!,
        release,
        { budget: new InvocationBudget(WORKER_UPLOAD_BUDGET_MS) },
      );
      const rejected = expect(restore).rejects.toThrow('time limit while reading');
      await vi.waitFor(() => expect(pulling).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_BUDGET_MS / 2);
      await rejected;
      expect(cancel).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a restored host’s other asset reads when one fails', async () => {
    const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
    // Fill the pool, so every other read is in flight when one fails.
    for (let index = 0; index < R2_CALLS_AWAITING_HEADERS; index++) {
      const hash = assetHash(new Uint8Array([index]), `/asset-${index}.js`);
      await stageUploadedAsset(env, project.id, hash, new Uint8Array([index]));
      assetManifest[`/asset-${index}.js`] = { blake3: hash, md5: 'b'.repeat(32), size: 1 };
    }
    const first = await deploy('one', [binding], {}, assetManifest);
    await deploy('two', [binding], {}, assetManifest);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    // Half the assets are only in the release, so their reads fall back.
    for (const [index, { blake3: hash }] of Object.values(assetManifest).entries()) {
      if (index % 2) {
        await env.STATIC_ASSETS_R2.put(
          `worker-bundles/${project.id}/${first.id}/durable/assets/${hash}`,
          new Uint8Array([index]),
        );
        await env.STATIC_ASSETS_R2.delete(`assets/${project.id}/${hash}`);
      }
    }

    const reads = holdAssetReads();
    let outcome: unknown = 'pending';
    void reconcileManagedDurableObjects(
      env as unknown as ApiEnv['Bindings'],
      env.db,
      project.id,
      first.id!,
      await stored(first.id!),
    ).then(
      () => (outcome = 'published'),
      (error: unknown) => (outcome = error),
    );
    await vi.waitFor(() => expect(reads.held.size).toBe(R2_CALLS_AWAITING_HEADERS));
    const [failing] = reads.held.values();
    failing.reject(new Error('R2 read failed'));
    await vi.waitFor(() => expect(outcome).toMatchObject({ message: 'R2 read failed' }));

    await reads.settleLate();
    expect(reads.late).toEqual({ fallbacks: 0, bodies: 0 });
    // The asset the pool had not reached is never read.
    expect(reads.held.size).toBe(R2_CALLS_AWAITING_HEADERS);
    expect(currentRelease(worker)).not.toBe(first.id);
  });

  it('restores the rotated application token when rolling back encrypted class snapshots', async () => {
    const first = await deploy();
    await deploy('two');
    await requestProxyTokenRotation(env.db, project.id, 'operator', 'operator');
    const result = await advanceProxyTokenRotation(
      env.db,
      env,
      project.id,
      { cfCallsRemaining: 100, deadline: Date.now() + 60_000 },
      { waitMs: 0 },
    );
    expect(result.status).toBe('done');
    expect((await rollback(first.id!)).status).toBe(200);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    const appToken = provider.state.hostScripts
      .get(`user-${project.slug}-${first.id}`)!
      .bindings.find((value) => value.name === '__VOID_PROXY_TOKEN')!.text;
    expect(
      provider.state.hostScripts
        .get(worker)!
        .bindings.find((value) => value.name === '__VOID_PROXY_TOKEN')!.text,
    ).toBe(appToken);
    expect(appToken).toMatch(/^2\./);
  });

  it('rejects client namespace authority before provisioning', async () => {
    const result = await deploy('unsafe', [binding], {
      durableObjects: {
        bindings: [binding],
        runtime: { protocol: 1, namespaces: { WorkspaceDurableObject: 'foreign' } },
      },
    });
    expect(result.response.status).toBe(400);
    expect(JSON.stringify(result.events)).toContain('reserved for the platform');
    expect(writes).toHaveLength(0);
    expect(await getProjectResources(env.db, project.id)).toHaveLength(0);
  });

  it('does not create custom DO resources for an ordinary app', async () => {
    const plain = await deploy('plain', []);
    expect(plain.id).toBeDefined();
    expect(await getProjectResources(env.db, project.id)).toHaveLength(0);
    expect(writes.every((write) => !write.name.startsWith('void-do-'))).toBe(true);
    expect(provider.mock.calls.every(([input]) => !String(input).includes('/containers/'))).toBe(
      true,
    );
  });

  it('isolates the same class name between projects', async () => {
    const first = await deploy();
    const firstProject = project;
    project = await createTestProject(env.db, user.id);
    const second = await deploy();
    const firstManifest = JSON.parse(
      (await getDeployment(env.db, first.id!))!.manifest!,
    ) as DeployManifest;
    const secondManifest = await stored(second.id!);
    expect(firstManifest.durableObjects!.runtime!.namespaces.WorkspaceDurableObject).not.toBe(
      secondManifest.durableObjects!.runtime!.namespaces.WorkspaceDurableObject,
    );
    expect(await durableObjectWorkerName(firstProject.id, binding.className)).not.toBe(
      await durableObjectWorkerName(project.id, binding.className),
    );
  });

  it('replaces a stored module of the wrong size when an inline deploy promotes it', async () => {
    const code = atob(deployBody().workerFiles['index.js']);
    await env.STATIC_ASSETS_R2.put(storeKey(code), 'truncated');
    const result = await deploy();
    expect(result.id).toBeDefined();
    expect((await getDeployment(env.db, result.id!))?.status).toBe('live');
    expect(await (await env.STATIC_ASSETS_R2.get(storeKey(code)))!.text()).toBe(code);
  });

  it('replaces a stored module of the same size with other bytes when an inline deploy promotes it', async () => {
    const code = atob(deployBody().workerFiles['index.js']);
    const first = await deploy();
    await deploy('two');
    // Same length, different bytes: only the ETag (MD5) can tell.
    await env.STATIC_ASSETS_R2.put(storeKey(code), code.replace('DurableObject', 'DurableObjecT'));
    const third = await deploy();
    expect((await getDeployment(env.db, third.id!))?.status).toBe('live');
    expect(await (await env.STATIC_ASSETS_R2.get(storeKey(code)))!.text()).toBe(code);
    // Without its pack, the first release replays from the repaired store.
    await env.STATIC_ASSETS_R2.delete(
      `worker-bundles/${project.id}/${first.id}/durable/modules.pack`,
    );
    expect((await rollback(first.id!)).status).toBe(200);
    const worker = await durableObjectWorkerName(project.id, binding.className);
    expect(currentRelease(worker)).toBe(first.id);
    expect(writes.filter((write) => write.name === worker).at(-1)!.modules['index.js']).toBe(code);
  });

  it('fails closed if stored rollback code changed', async () => {
    const first = await deploy();
    const second = await deploy('two');
    // Without its pack, the release replays from the store.
    await env.STATIC_ASSETS_R2.delete(
      `worker-bundles/${project.id}/${first.id}/durable/modules.pack`,
    );
    await env.STATIC_ASSETS_R2.put(
      storeKey(atob(deployBody().workerFiles['index.js'])),
      'modified',
    );
    const response = await rollback(first.id!);
    expect(response.status).toBe(500);
    expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
      second.id,
    );
    expect(
      (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
        .active_deployment_id,
    ).toBe(second.id);
  });

  it('encrypts snapshot bindings and binds the ciphertext to the project and release', async () => {
    const first = await deploy('secret', [binding], {
      vars: { PRIVATE_VALUE: 'sensitive-snapshot-value' },
    });
    const object = await env.STATIC_ASSETS_R2.get(
      `worker-bundles/${project.id}/${first.id}/durable/snapshot.json`,
    );
    const raw = await object!.text();
    expect(raw).not.toContain('sensitive-snapshot-value');
    const second = await deploy('next');
    const secondObject = await env.STATIC_ASSETS_R2.get(
      `worker-bundles/${project.id}/${second.id}/durable/snapshot.json`,
    );
    await env.STATIC_ASSETS_R2.put(
      `worker-bundles/${project.id}/${first.id}/durable/snapshot.json`,
      await secondObject!.text(),
    );
    expect((await rollback(first.id!)).status).toBe(500);
    expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
      second.id,
    );
  });

  it('verifies ownership before deleting the namespace', async () => {
    await deploy();
    const resource = (await getProjectResources(env.db, project.id)).find(
      (value) => value.type === 'durable-object',
    )!;
    const host = provider.state.hostScripts.get(resource.cf_id)!;
    const owner = host.bindings.find((value) => value.name === '__VOID_DURABLE_OWNER')!;
    const original = owner.text;
    owner.text = 'foreign-project';
    await expect(
      deleteManagedDurableObject(env as unknown as ApiEnv['Bindings'], project.id, resource),
    ).rejects.toThrow('ownership');
    expect(provider.state.hostScripts.has(resource.cf_id)).toBe(true);
    owner.text = original;
    await deleteManagedDurableObject(env as unknown as ApiEnv['Bindings'], project.id, resource);
    expect(provider.state.hostScripts.has(resource.cf_id)).toBe(false);
  });

  describe('host restores', () => {
    const urlOf = (input: RequestInfo | URL) =>
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    /** The release of each class host upload so far. */
    const releasesWritten = () =>
      writes.flatMap((write) =>
        write.name.startsWith('void-do-')
          ? [
              ((write.metadata.bindings ?? []) as Array<{ name: string; text?: string }>).find(
                (value) => value.name === '__VOID_DURABLE_DEPLOYMENT',
              )?.text,
            ]
          : [],
      );
    const activeDeploymentId = async () =>
      (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
        .active_deployment_id;
    const cutoverDeploymentId = async () =>
      (await env.db.select().from(deployments).where(eq(deployments.status, 'cutover')))[0]?.id;
    const makeStale = (id: string) =>
      env.db
        .update(deployments)
        .set({ updated_at: new Date(Date.now() - CUTOVER_RECOVERY_STALE_MS - 1).toISOString() })
        .where(eq(deployments.id, id));
    /** Hold the first upload to `worker`, before or after Cloudflare takes it. */
    function holdHostUpload(worker: string, when: 'before' | 'after') {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const state = { reached: false, release };
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const hold =
          !state.reached && init?.method === 'PUT' && urlOf(input).endsWith(`/scripts/${worker}`);
        if (hold && when === 'before') {
          state.reached = true;
          await held;
        }
        const response = await stubbed(input, init);
        if (hold && when === 'after') {
          state.reached = true;
          await held;
        }
        return response;
      });
      return state;
    }
    /**
     * Fail the next read of `deploymentId`'s release snapshot once `armed`,
     * as one transient R2 error.
     */
    function failSnapshotReadOnce(deploymentId: string) {
      const key = `worker-bundles/${project.id}/${deploymentId}/durable/snapshot.json`;
      const state = { armed: true, failed: false };
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(
        (...args: Parameters<R2Bucket['get']>) => {
          if (state.armed && !state.failed && args[0] === key) {
            state.failed = true;
            return Promise.reject(new Error('get: internal error (10001)'));
          }
          return get(...args);
        },
      );
      return state;
    }
    /** How many project locks were held at each upload to `worker`. */
    function recordHostUploadLocks(worker: string, beforeTransaction?: () => void) {
      const locks = trackProjectLocks(beforeTransaction);
      const uploadLocks: Array<number> = [];
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT' && urlOf(input).endsWith(`/scripts/${worker}`)) {
          uploadLocks.push(locks.held);
        }
        return stubbed(input, init);
      });
      return uploadLocks;
    }
    /** Admit a queued deployment and return how to run it as the queue would. */
    async function queueDeploy(...args: Parameters<typeof deployBody>) {
      const queuedEnv = {
        ...env,
        DEPLOYMENTS_QUEUE: { send: vi.fn(async () => {}) },
      } as unknown as ApiEnv['Bindings'];
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
            'x-void-deploy-idempotency-key': crypto.randomUUID(),
          },
          body: JSON.stringify(deployBody(...args)),
        }),
        queuedEnv,
      );
      await response.body?.cancel();
      const id = response.headers.get('x-void-deployment-id')!;
      return {
        id,
        run: () =>
          processDeploymentBatch(
            {
              queue: 'void-deployments',
              messages: [{ body: { deploymentId: id }, ack: vi.fn(), retry: vi.fn() }],
            } as unknown as MessageBatch<unknown>,
            queuedEnv,
          ),
      };
    }

    describe('admission takeovers', () => {
      const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
      /**
       * Start a deploy of both classes that stops answering with its first
       * host on the new release and its second, which moves in the same batch,
       * not yet written. `release` lets both uploads finish.
       */
      async function abandonHalfMoved(workers: ReadonlyArray<string>) {
        const moved = holdHostUpload(workers[0], 'after');
        const unmoved = holdHostUpload(workers[1], 'before');
        const abandoned = deploy('two', [binding, counter]);
        await vi.waitFor(() => expect(moved.reached && unmoved.reached).toBe(true));
        return {
          abandonedId: String(await cutoverDeploymentId()),
          release: async () => {
            moved.release();
            unmoved.release();
            await abandoned;
          },
        };
      }
      /** Count the writes of `deploymentId`'s cutover intent marker from now on. */
      function countIntentWrites(deploymentId: string) {
        const writes = { count: 0 };
        const put = env.ROUTING.put.bind(env.ROUTING);
        vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
          if (key === cutoverIntentKey(deploymentId)) {
            writes.count++;
          }
          return put(key, value, options);
        });
        return writes;
      }
      /** Record each class host upload: the release it left and the project locks held. */
      function recordHostUploads(workers: ReadonlyArray<string>) {
        const locks = trackProjectLocks();
        const uploads: Array<{ release: unknown; locks: number }> = [];
        const stubbed = globalThis.fetch;
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const worker = workers.find((value) => urlOf(input).endsWith(`/scripts/${value}`));
          if (init?.method !== 'PUT' || !worker) {
            return stubbed(input, init);
          }
          const held = locks.held;
          const response = await stubbed(input, init);
          uploads.push({ release: currentRelease(worker), locks: held });
          return response;
        });
        return uploads;
      }

      it('moves class hosts back outside the lock when it compensates an abandoned cutover', async () => {
        const worker = await durableObjectWorkerName(project.id, binding.className);
        const first = await deploy();
        // The next release lands on the host, then its runner stops answering
        // during its compensation.
        const upload = holdHostUpload(worker, 'after');
        const abandoned = deploy('two');
        await vi.waitFor(() => expect(upload.reached).toBe(true));
        const abandonedId = String(currentRelease(worker));
        await env.db
          .update(deployments)
          .set({
            status: 'compensating',
            updated_at: new Date(Date.now() - CUTOVER_RECOVERY_STALE_MS - 1).toISOString(),
          })
          .where(eq(deployments.id, abandonedId));
        const uploads = recordHostUploads([worker]);
        // The takeover's first read of the committed snapshot fails once.
        const read = failSnapshotReadOnce(first.id!);
        const intentWrites = countIntentWrites(abandonedId);

        const winner = await deploy('three');

        expect(read.failed).toBe(true);
        expect(intentWrites.count).toBe(1);
        expect(winner.id).toBeDefined();
        expect(uploads).toEqual([
          { release: first.id, locks: 0 },
          { release: winner.id, locks: 0 },
        ]);
        expect((await getDeployment(env.db, abandonedId))?.status).toBe('failed');
        upload.release();
        await abandoned;
        expect(currentRelease(worker)).toBe(winner.id);
      });

      /**
       * Abandon a deploy of one class with its host on the new release and its
       * compensation stale, so the next deploy takes it over. `onMovedBack`
       * runs once the takeover has moved the host back to the first release.
       */
      async function abandonCompensation(onMovedBack: () => Promise<void> | void) {
        const worker = await durableObjectWorkerName(project.id, binding.className);
        const first = await deploy();
        const upload = holdHostUpload(worker, 'after');
        const abandoned = deploy('two');
        await vi.waitFor(() => expect(upload.reached).toBe(true));
        const abandonedId = String(currentRelease(worker));
        await env.db
          .update(deployments)
          .set({
            status: 'compensating',
            updated_at: new Date(Date.now() - CUTOVER_RECOVERY_STALE_MS - 1).toISOString(),
          })
          .where(eq(deployments.id, abandonedId));
        const stubbed = globalThis.fetch;
        let movedBack = false;
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await stubbed(input, init);
          if (
            !movedBack &&
            init?.method === 'PUT' &&
            urlOf(input).endsWith(`/scripts/${worker}`) &&
            currentRelease(worker) === first.id
          ) {
            movedBack = true;
            await onMovedBack();
          }
          return response;
        });
        return {
          worker,
          abandonedId,
          finish: async () => {
            upload.release();
            await abandoned;
          },
        };
      }

      it('lets an immediate retry take over a cutover whose admission failed after the host moves', async () => {
        // One Workers KV read fails in the admission after the moves settle.
        let failRead = false;
        const abandoned = await abandonCompensation(() => {
          failRead = true;
        });
        const get = env.ROUTING.get.bind(env.ROUTING) as (...args: Array<unknown>) => unknown;
        vi.spyOn(env.ROUTING, 'get').mockImplementation(((...args: Array<unknown>) => {
          if (failRead) {
            failRead = false;
            return Promise.reject(new Error('KV GET failed: 503 Service Unavailable'));
          }
          return get(...args);
        }) as never);

        const failed = await deploy('three');

        expect(failed.response.status).toBe(500);
        vi.mocked(env.ROUTING.get).mockRestore();
        const retried = await deploy('four');
        expect(retried.response.status).toBe(200);
        expect(retried.id).toBeDefined();
        expect((await getDeployment(env.db, abandoned.abandonedId))?.status).toBe('failed');
        expect(currentRelease(abandoned.worker)).toBe(retried.id);
        await abandoned.finish();
        // Four deploys, one more than the tests around it.
      }, 20_000);

      it('lets an immediate retry take over a cutover once its suspended owner is reinstated', async () => {
        // The owner is suspended while the takeover moves hosts back.
        const abandoned = await abandonCompensation(async () => {
          await env.db
            .update(users)
            .set({ suspended_reason: 'operator_review' })
            .where(eq(users.id, user.id));
        });

        const denied = await deploy('three');

        expect(denied.response.status).toBe(403);
        await env.db.update(users).set({ suspended_reason: null }).where(eq(users.id, user.id));
        const retried = await deploy('four');
        expect(retried.response.status).toBe(200);
        expect(retried.id).toBeDefined();
        expect((await getDeployment(env.db, abandoned.abandonedId))?.status).toBe('failed');
        expect(currentRelease(abandoned.worker)).toBe(retried.id);
        await abandoned.finish();
        // Four deploys, one more than the tests around it.
      }, 20_000);

      it('compensates an abandoned cutover whose hosts never reach it after the last attempt', async () => {
        const first = await deploy('one', [binding, counter]);
        const workers = await Promise.all(
          [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
        );
        // The next release lands on its first host, then its runner stops
        // answering with the other host still on the first release.
        const half = await abandonHalfMoved(workers);
        const { abandonedId } = half;
        expect(workers.map(currentRelease)).toEqual([abandonedId, first.id]);
        await makeStale(abandonedId);
        // The cutover's snapshot can no longer be read, so no move puts the
        // second host on it.
        const abandonedSnapshot = `worker-bundles/${project.id}/${abandonedId}/durable/snapshot.json`;
        const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
        vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(
          (...args: Parameters<R2Bucket['get']>) =>
            args[0] === abandonedSnapshot
              ? Promise.reject(new Error('get: internal error (10001)'))
              : get(...args),
        );
        const warnings = vi.spyOn(console, 'warn');
        const uploads = recordHostUploads(workers);

        const winner = await deploy('three', [binding, counter]);

        expect(winner.id).toBeDefined();
        const warned: Array<Array<unknown>> = warnings.mock.calls;
        expect(
          warned.flatMap((call) =>
            call[0] === '[durable-objects] class hosts not in place; moving them again'
              ? [call[1]]
              : [],
          ),
        ).toEqual([
          expect.objectContaining({ deploymentId: abandonedId, attempt: 1 }),
          expect.objectContaining({ deploymentId: abandonedId, attempt: 2 }),
        ]);
        // After the promote's last attempt the takeover moved the first host
        // back and compensated, all outside the lock.
        expect(uploads[0]).toEqual({ release: first.id, locks: 0 });
        expect(uploads.map((entry) => entry.locks)).toEqual([0, 0, 0]);
        expect((await getDeployment(env.db, abandonedId))?.status).toBe('failed');
        expect(workers.map(currentRelease)).toEqual([winner.id, winner.id]);
        await half.release();
      });

      it('moves class hosts outside the lock when it promotes an abandoned cutover', async () => {
        const first = await deploy('one', [binding, counter]);
        const workers = await Promise.all(
          [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
        );
        // The next release lands on its first host, then its runner stops
        // answering with the other host still on the first release.
        const half = await abandonHalfMoved(workers);
        const { abandonedId } = half;
        expect(workers.map(currentRelease)).toEqual([abandonedId, first.id]);
        await makeStale(abandonedId);
        // Workers KV takes one write per key each second.
        const intentWrites = countIntentWrites(abandonedId);
        const uploads = recordHostUploads(workers);

        const winner = await deploy('three', [binding, counter]);

        expect(winner.id).toBeDefined();
        expect(intentWrites.count).toBe(1);
        expect(uploads[0]).toEqual({ release: abandonedId, locks: 0 });
        expect(uploads.map((entry) => entry.locks)).toEqual([0, 0, 0]);
        expect(workers.map(currentRelease)).toEqual([winner.id, winner.id]);
        await half.release();
        expect(workers.map(currentRelease)).toEqual([winner.id, winner.id]);
      });

      it('moves class hosts back outside the lock when an abandoned cutover fails to promote', async () => {
        const first = await deploy('one', [binding, counter]);
        const workers = await Promise.all(
          [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
        );
        // The next release lands on its first host, then its runner stops
        // answering with the other host still on the first release.
        const half = await abandonHalfMoved(workers);
        const { abandonedId } = half;
        await makeStale(abandonedId);
        const uploads = recordHostUploads(workers);
        // Publishing the abandoned cutover's route fails once its hosts moved.
        const put = env.ROUTING.put.bind(env.ROUTING);
        let failed = false;
        vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
          if (key === project.slug && !failed) {
            failed = true;
            throw new Error('routing publication failed');
          }
          return put(key, value, options);
        });

        const winner = await deploy('three', [binding, counter]);

        expect(failed).toBe(true);
        expect(winner.id).toBeDefined();
        expect(uploads.slice(0, 3)).toEqual([
          { release: abandonedId, locks: 0 },
          { release: first.id, locks: 0 },
          { release: first.id, locks: 0 },
        ]);
        expect(uploads.every((entry) => entry.locks === 0)).toBe(true);
        expect((await getDeployment(env.db, abandonedId))?.status).toBe('failed');
        expect(workers.map(currentRelease)).toEqual([winner.id, winner.id]);
        await half.release();
      });
    });

    it('moves a host a superseded upload reaches after the takeover fence onto the takeover', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      await deploy();
      // The next release's upload reaches Cloudflare only once a later
      // deployment has taken over its cutover and passed its fence.
      const upload = holdHostUpload(worker, 'before');
      const superseded = deploy('two');
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const supersededId = await cutoverDeploymentId();

      // The takeover writes its ready marker after its fence commits and before
      // it goes live. The held upload lands there, so the superseded runner
      // finds its own release on the host when it restores.
      const put = env.ROUTING.put.bind(env.ROUTING) as (...args: Array<unknown>) => Promise<void>;
      let restoredBeforeLive = false;
      vi.spyOn(env.ROUTING, 'put').mockImplementation((async (
        key: string,
        ...rest: Array<unknown>
      ) => {
        await put(key, ...rest);
        const takeover =
          key.startsWith(cutoverReadyKey('')) && key.slice(cutoverReadyKey('').length);
        if (takeover && takeover !== supersededId) {
          expect(currentRelease(worker)).toBe(takeover);
          upload.release();
          await superseded;
          restoredBeforeLive = true;
        }
      }) as never);
      const winner = await makeStale(supersededId).then(() => deploy('three'));

      expect((await superseded).id).toBeUndefined();
      expect(restoredBeforeLive).toBe(true);
      expect(winner.id).toBeDefined();
      expect(await activeDeploymentId()).toBe(winner.id);
      expect(currentRelease(worker)).toBe(winner.id);
    });

    it('leaves class hosts alone when a superseded deployment finds its project deleting', async () => {
      const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
      const first = await deploy('one', [binding, counter]);
      const workers = await Promise.all(
        [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
      );
      // Once the next release lands on its hosts, which move in one batch,
      // another deployment takes over the cutover and the project starts
      // deleting.
      let superseded: string | undefined;
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await stubbed(input, init);
        const release = workers
          .filter((worker) => urlOf(input).endsWith(`/scripts/${worker}`))
          .map(currentRelease)[0];
        if (
          init?.method === 'PUT' &&
          !superseded &&
          typeof release === 'string' &&
          release &&
          release !== first.id
        ) {
          superseded = release;
          await env.ROUTING.put(
            cutoverIntentKey(release),
            JSON.stringify({ projectId: project.id, ownerId: 'another-deploy', buildId: null }),
          );
          await env.db
            .update(projects)
            .set({ status: 'deleting' })
            .where(eq(projects.id, project.id));
        }
        return response;
      });
      const hostWritesBefore = releasesWritten().length;

      const result = await deploy('two', [binding, counter]);

      expect(superseded).toBeDefined();
      expect(result.id).toBeUndefined();
      // Project deletion removes the hosts; the restore leaves them to it.
      expect(releasesWritten().slice(hostWritesBefore)).toEqual([superseded, superseded]);
      expect(workers.map(currentRelease)).toEqual([superseded, superseded]);
    });

    it('starts no superseded restore upload that would outlive the queued invocation', async () => {
      const counter = { ...binding, bindingName: 'COUNTER', className: 'CounterDurableObject' };
      await deploy('one', [binding, counter]);
      const workers = await Promise.all(
        [binding, counter].map((value) => durableObjectWorkerName(project.id, value.className)),
      );
      const queued = await queueDeploy('two', [binding, counter]);
      const startedAt = Date.now();
      const now = Date.now.bind(Date);
      let elapsed = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
      // Once the next release lands on both hosts, which move in one batch,
      // another deployment takes over the cutover with 90 seconds of the
      // invocation left. Waiting for both keeps the second host's upload from
      // depending on whether it started before the first one answered.
      let superseded: string | undefined;
      const landed = new Set<string>();
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await stubbed(input, init);
        const worker = workers.find((name) => urlOf(input).endsWith(`/scripts/${name}`));
        if (init?.method === 'PUT' && worker && currentRelease(worker) === queued.id) {
          landed.add(worker);
        }
        if (!superseded && landed.size === workers.length) {
          superseded = queued.id;
          await env.ROUTING.put(
            cutoverIntentKey(queued.id),
            JSON.stringify({ projectId: project.id, ownerId: 'another-deploy', buildId: null }),
          );
          elapsed = startedAt + DEPLOYMENT_INVOCATION_MS - 90_000 - now();
        }
        return response;
      });
      const hostWritesBefore = releasesWritten().length;

      await queued.run();

      expect(superseded).toBe(queued.id);
      expect(releasesWritten().slice(hostWritesBefore)).toEqual([queued.id, queued.id]);
      expect(workers.map(currentRelease)).toEqual([queued.id, queued.id]);
    });

    it('ends compensation host moves before the queued invocation does and lets the next deploy recover', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const queued = await queueDeploy('two');
      const startedAt = Date.now();
      const now = Date.now.bind(Date);
      let elapsed = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
      // The release lands on the host but its acknowledgement is lost with 90
      // seconds of the invocation left, too little to move the host back.
      failPublication = true;
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const armed = failPublication;
        try {
          return await stubbed(input, init);
        } finally {
          if (armed && !failPublication) {
            elapsed = startedAt + DEPLOYMENT_INVOCATION_MS - 90_000 - now();
          }
        }
      });
      const hostWritesBefore = releasesWritten().length;

      await queued.run();

      expect(releasesWritten().slice(hostWritesBefore)).toEqual([queued.id]);
      expect(currentRelease(worker)).toBe(queued.id);
      // The compensation released its claim, so nothing waits for it to go stale.
      const failed = await getDeployment(env.db, queued.id);
      expect(failed?.status).toBe('compensating');
      expect(databaseTimestampMs(failed!.updated_at)).toBe(0);
      expect(first.id).toBeDefined();
    });

    it('moves class hosts back outside the project lock when recovery settles an abandoned cutover', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      // The next release lands on the host, then its runner stops answering.
      const upload = holdHostUpload(worker, 'after');
      const abandoned = deploy('two');
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const abandonedId = String(currentRelease(worker));
      expect(abandonedId).not.toBe(first.id);
      const locks = trackProjectLocks();
      const uploadLocks: Array<number> = [];
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT' && urlOf(input).endsWith(`/scripts/${worker}`)) {
          uploadLocks.push(locks.held);
        }
        return stubbed(input, init);
      });

      const settlement = await settleDeploymentForSandboxDrain(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        abandonedId,
        { expiredInvocation: true, reason: 'interrupted' },
      );

      expect(settlement.state).toBe('terminal');
      expect(uploadLocks).toEqual([0]);
      expect(currentRelease(worker)).toBe(first.id);
      expect((await getDeployment(env.db, abandonedId))?.status).toBe('canceling');
      upload.release();
      expect((await abandoned).id).toBeUndefined();
      expect(currentRelease(worker)).toBe(first.id);
    });

    it('lets the next deploy recover an abandoned cutover at once when the drain fails after moving hosts back', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const upload = holdHostUpload(worker, 'after');
      const abandoned = deploy('two');
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const abandonedId = String(currentRelease(worker));
      // The hosts go back, then the locked finish fails to start.
      let failedFinish = false;
      trackProjectLocks(() => {
        if (!failedFinish && currentRelease(worker) === first.id) {
          failedFinish = true;
          throw new Error('connection reset');
        }
      });

      await expect(
        settleDeploymentForSandboxDrain(env as unknown as ApiEnv['Bindings'], env.db, abandonedId, {
          expiredInvocation: true,
          reason: 'interrupted',
        }),
      ).rejects.toThrow('connection reset');

      expect(failedFinish).toBe(true);
      const released = await getDeployment(env.db, abandonedId);
      expect(released?.status).toBe('compensating');
      expect(databaseTimestampMs(released!.updated_at)).toBe(0);
      vi.mocked(env.db.transaction).mockRestore();
      upload.release();
      await abandoned;
      const retried = await deploy('three');
      expect(retried.response.status).toBe(200);
      expect(retried.id).toBeDefined();
      expect(await activeDeploymentId()).toBe(retried.id);
    });

    it('moves class hosts again outside the project lock when a recovery move fails once', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const upload = holdHostUpload(worker, 'after');
      const abandoned = deploy('two');
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const abandonedId = String(currentRelease(worker));
      const uploadLocks = recordHostUploadLocks(worker);
      const read = failSnapshotReadOnce(first.id!);

      const settlement = await settleDeploymentForSandboxDrain(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        abandonedId,
        { expiredInvocation: true, reason: 'interrupted' },
      );

      expect(read.failed).toBe(true);
      expect(settlement.state).toBe('terminal');
      expect(uploadLocks).toEqual([0]);
      expect(currentRelease(worker)).toBe(first.id);
      upload.release();
      await abandoned;
    });

    it('moves class hosts again outside the project lock when a compensation move fails once', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const hostWritesBefore = releasesWritten().length;
      // The next release lands on the host but its acknowledgement is lost, so
      // the deployment compensates. Its first read of the committed snapshot
      // then fails once.
      failPublication = true;
      const read = failSnapshotReadOnce(first.id!);
      read.armed = false;
      const uploadLocks = recordHostUploadLocks(worker);
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        try {
          return await stubbed(input, init);
        } finally {
          read.armed ||= !failPublication;
        }
      });

      const failed = await deploy('two');

      expect(failed.id).toBeUndefined();
      expect(read.failed).toBe(true);
      const written = releasesWritten().slice(hostWritesBefore);
      expect(written.at(-1)).toBe(first.id);
      // Only the deployment's own release went up under the lock.
      expect(uploadLocks.filter((_, index) => written[index] === first.id)).toEqual(
        written.filter((release) => release === first.id).map(() => 0),
      );
      expect(currentRelease(worker)).toBe(first.id);
      expect(await activeDeploymentId()).toBe(first.id);
    });

    it('fails a rollback that finds a host off its target under the lock without writing it there', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const second = await deploy('two');
      const secondHost = structuredClone(provider.state.hostScripts.get(worker)!);
      // Once the rollback has moved the host to its target outside the lock,
      // something else puts the second release back before the lock is taken,
      // as a superseded deployment's restore would.
      let moved = false;
      const uploadLocks = recordHostUploadLocks(worker, () => {
        if (!moved && currentRelease(worker) === first.id) {
          moved = true;
          provider.state.hostScripts.set(worker, structuredClone(secondHost));
        }
      });

      const response = await rollback(first.id!);
      await response.body?.cancel();

      expect(moved).toBe(true);
      expect(uploadLocks).toEqual([0]);
      expect(response.status).not.toBe(200);
      expect(await activeDeploymentId()).toBe(second.id);
      expect(currentRelease(worker)).toBe(second.id);
    });

    it('logs a failed recovery restore and releases its claim', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const upload = holdHostUpload(worker, 'after');
      const abandoned = deploy('two');
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const abandonedId = String(currentRelease(worker));
      // The committed release can no longer be replayed.
      await env.STATIC_ASSETS_R2.delete(
        `worker-bundles/${project.id}/${first.id}/durable/snapshot.json`,
      );
      const warnings = vi.spyOn(console, 'warn');
      const errors = vi.spyOn(console, 'error');

      const settlement = await settleDeploymentForSandboxDrain(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        abandonedId,
        { expiredInvocation: true, reason: 'interrupted' },
      );

      expect(settlement.state).toBe('recovery_incomplete');
      expect(warnings).toHaveBeenCalledWith(
        '[deploy-recovery] durable object host restore failed',
        expect.objectContaining({
          deploymentId: abandonedId,
          err: `Durable Object hosts could not be restored: ${binding.className}.`,
        }),
      );
      // Each move failed, so the locked finish found the host still on the
      // abandoned release, and sent it back to the mover until the last try.
      const warned: Array<Array<unknown>> = warnings.mock.calls;
      const retries = warned.flatMap((call) =>
        call[0] === '[durable-objects] class hosts not in place; moving them again'
          ? [call[1]]
          : [],
      );
      expect(retries).toEqual([
        expect.objectContaining({ deploymentId: abandonedId, attempt: 1 }),
        expect.objectContaining({ deploymentId: abandonedId, attempt: 2 }),
      ]);
      expect(errors).toHaveBeenCalledWith(
        '[deploy-recovery] cutover restore failed',
        expect.objectContaining({
          deploymentId: abandonedId,
          err: expect.stringContaining(`runs ${abandonedId}, not ${first.id}`),
        }),
      );
      const incomplete = await getDeployment(env.db, abandonedId);
      expect(incomplete?.status).toBe('compensating');
      expect(databaseTimestampMs(incomplete!.updated_at)).toBe(0);
      upload.release();
      await abandoned;
    });

    it('moves class hosts back outside the project lock when recovery adopts an abandoned rollback', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const second = await deploy('two');
      // The rollback moves the host to the first release, then stops answering.
      const upload = holdHostUpload(worker, 'after');
      const abandoned = rollback(first.id!);
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      expect(currentRelease(worker)).toBe(first.id);
      const lease = (
        await env.db.select().from(deployments).where(eq(deployments.source, 'rollback-lease'))
      )[0];
      await env.db
        .update(deployments)
        .set({ updated_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
        .where(eq(deployments.id, lease.id));
      const locks = trackProjectLocks();
      const uploadLocks: Array<number> = [];
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT' && urlOf(input).endsWith(`/scripts/${worker}`)) {
          uploadLocks.push(locks.held);
        }
        return stubbed(input, init);
      });

      const settlement = await settleDeploymentForSandboxDrain(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        lease.id,
      );

      expect(settlement.state).toBe('terminal');
      expect(uploadLocks).toEqual([0]);
      expect(currentRelease(worker)).toBe(second.id);
      upload.release();
      await abandoned;
      expect(await activeDeploymentId()).toBe(second.id);
      expect(currentRelease(worker)).toBe(second.id);
    });

    it('lets a retried rollback adopt its lease at once when the drain fails after moving hosts back', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      const second = await deploy('two');
      // The rollback moves the host to the first release, then stops answering.
      const upload = holdHostUpload(worker, 'after');
      const abandoned = rollback(first.id!);
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const lease = (
        await env.db.select().from(deployments).where(eq(deployments.source, 'rollback-lease'))
      )[0];
      await env.db
        .update(deployments)
        .set({ updated_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
        .where(eq(deployments.id, lease.id));
      // The host goes back, then the locked finish fails to start.
      let failedFinish = false;
      trackProjectLocks(() => {
        if (!failedFinish && currentRelease(worker) === second.id) {
          failedFinish = true;
          throw new Error('connection reset');
        }
      });

      await expect(
        settleDeploymentForSandboxDrain(env as unknown as ApiEnv['Bindings'], env.db, lease.id),
      ).rejects.toThrow('connection reset');

      expect(failedFinish).toBe(true);
      const [released] = await env.db
        .select()
        .from(deployments)
        .where(eq(deployments.id, lease.id));
      expect(JSON.parse(released.manifest!)).toMatchObject({ state: 'retryable' });
      vi.mocked(env.db.transaction).mockRestore();
      upload.release();
      await abandoned;
      // A retry of the rollback adopts the lease at once, not once it is stale.
      const retried = await rollback(first.id!);
      expect(retried.status).toBe(200);
      expect(await activeDeploymentId()).toBe(first.id);
      expect(currentRelease(worker)).toBe(first.id);
    }, 20_000);

    it('writes nothing under the lock once another request adopts the rollback lease it recovers', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      await deploy('two');
      const upload = holdHostUpload(worker, 'after');
      const abandoned = rollback(first.id!);
      await vi.waitFor(() => expect(upload.reached).toBe(true));
      const lease = (
        await env.db.select().from(deployments).where(eq(deployments.source, 'rollback-lease'))
      )[0];
      await env.db
        .update(deployments)
        .set({ updated_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
        .where(eq(deployments.id, lease.id));
      // While this recovery moves the host back, its lease looks abandoned
      // again and another request adopts it.
      let tookOver = false;
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await stubbed(input, init);
        if (!tookOver && init?.method === 'PUT' && urlOf(input).endsWith(`/scripts/${worker}`)) {
          tookOver = true;
          const [current] = await env.db
            .select()
            .from(deployments)
            .where(eq(deployments.id, lease.id));
          await env.db
            .update(deployments)
            .set({
              manifest: JSON.stringify({
                ...(JSON.parse(current.manifest!) as object),
                ownerId: 'another-request',
              }),
              updated_at: new Date().toISOString(),
            })
            .where(eq(deployments.id, lease.id));
        }
        return response;
      });
      const routingWrites: Array<string> = [];
      const put = env.ROUTING.put.bind(env.ROUTING);
      vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
        if (tookOver) {
          routingWrites.push(`put ${key}`);
        }
        return put(key, value, options);
      });
      const remove = env.ROUTING.delete.bind(env.ROUTING);
      vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
        if (tookOver) {
          routingWrites.push(`delete ${key}`);
        }
        return remove(key);
      });

      const settlement = await settleDeploymentForSandboxDrain(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        lease.id,
      );

      expect(tookOver).toBe(true);
      expect(settlement.state).toBe('waiting');
      expect(routingWrites).toEqual([]);
      const [adopted] = await env.db.select().from(deployments).where(eq(deployments.id, lease.id));
      expect(JSON.parse(adopted.manifest!)).toMatchObject({
        ownerId: 'another-request',
        state: 'running',
      });
      upload.release();
      await abandoned;
    });

    it('writes no routing once another recovery takes over the deployment it compensates', async () => {
      const worker = await durableObjectWorkerName(project.id, binding.className);
      const first = await deploy();
      // The next release lands on the host but its acknowledgement is lost, so
      // the deployment compensates. While it moves the host back, another
      // recovery claims the deployment.
      failPublication = true;
      let compensating: string | undefined;
      const takenAt = new Date(Date.now() + 1000).toISOString();
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await stubbed(input, init);
        if (
          !compensating &&
          init?.method === 'PUT' &&
          urlOf(input).endsWith(`/scripts/${worker}`) &&
          currentRelease(worker) === first.id
        ) {
          const [row] = await env.db
            .select()
            .from(deployments)
            .where(eq(deployments.status, 'compensating'));
          compensating = row.id;
          await env.db
            .update(deployments)
            .set({ updated_at: takenAt })
            .where(eq(deployments.id, row.id));
        }
        return response;
      });
      const routingWrites: Array<string> = [];
      const put = env.ROUTING.put.bind(env.ROUTING);
      vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
        if (compensating) {
          routingWrites.push(`put ${key}`);
        }
        return put(key, value, options);
      });
      const remove = env.ROUTING.delete.bind(env.ROUTING);
      vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
        if (compensating) {
          routingWrites.push(`delete ${key}`);
        }
        return remove(key);
      });

      const failed = await deploy('two');

      expect(failed.id).toBeUndefined();
      expect(compensating).toBeDefined();
      expect(routingWrites).toEqual([]);
      // The recovery that took over settles the deployment: this one neither
      // finished it nor released the other's claim.
      const takenOver = await getDeployment(env.db, compensating!);
      expect(takenOver?.status).toBe('compensating');
      expect(databaseTimestampMs(takenOver!.updated_at)).toBe(Date.parse(takenAt));
      expect(await activeDeploymentId()).toBe(first.id);
    });

    it('clears the pages a failed protected cutover prerendered', async () => {
      await deploy();
      // The next deployment prerendered a page before its cutover failed.
      const isr = createIsrStore(env.STATIC_ASSETS_R2);
      let page: string | undefined;
      const stubbed = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!page && init?.method === 'PUT' && /\/scripts\/void-do-[^/]+$/.test(urlOf(input))) {
          page = `${project.id}/isr/v3/${await cutoverDeploymentId()}/${project.slug}.void.app/about`;
          await isr.put(page, new TextEncoder().encode('<html>about</html>').buffer, {
            metadata: { s: 200, c: Date.now(), t: 3600, p: SHARED_CACHE_POLICY_VERSION },
          });
        }
        return stubbed(input, init);
      });
      failPublication = true;

      const failed = await deploy('broken-ack');

      expect(failed.events.at(-1)).toMatchObject({ event: 'error', step: 'durable_objects' });
      expect(page).toBeDefined();
      expect(await isr.has(page!)).toBe(false);
    });

    it('gives the store replay a full attempt after a release pack fails late', async () => {
      const first = await deploy('one', [binding], {}, {}, chunks(3));
      await deploy('two');
      const packKey = `worker-bundles/${project.id}/${first.id}/durable/modules.pack`;
      const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      let readingPack = false;
      vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(async (key, options) => {
        if (key !== packKey) {
          return get(key, options);
        }
        readingPack = true;
        const object = (await get(key, options))!;
        const bytes = new Uint8Array(await object.arrayBuffer());
        let sent = 0;
        // One byte every 10 seconds, never idle, then the pack ends early once
        // all but 50 seconds of the replay's time is gone.
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => {
              setTimeout(resolve, 10_000);
            });
            if (sent === 43) {
              controller.close();
              return;
            }
            controller.enqueue(bytes.slice(sent, ++sent));
          },
        });
        return Object.assign(object, { body }) as R2ObjectBody;
      });
      const providerFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        untilAborted(providerFetch(input, init), init?.signal ?? undefined),
      );
      const warnings = vi.spyOn(console, 'warn');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let settled = false;
        const response = rollback(first.id!).finally(() => {
          settled = true;
        });
        await vi.waitFor(() => expect(readingPack).toBe(true), { timeout: 30_000 });
        await advanceUntilSettled(() => settled);
        expect((await response).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
      expect(currentRelease(await durableObjectWorkerName(project.id, binding.className))).toBe(
        first.id,
      );
      expect(warnings).toHaveBeenCalledWith(
        '[durable-objects] release pack failed; replaying from the store',
        expect.objectContaining({ deploymentId: first.id, corrupt: true }),
      );
    }, 60_000);
  });
});
