/**
 * The scan input of a Worker with many modules: a real app deploys 1,303, about half of
 * them source maps. Reads and copies run `R2_CALLS_AWAITING_HEADERS` at a time, keep the snapshot in
 * module order, and stop when the caller's deadline passes. A large app's first review
 * runs in batches until nothing is left.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { R2_CALLS_AWAITING_HEADERS } from '../../src/concurrency.ts';
import { deployments, securityScans } from '../../src/schema.ts';
import { securityScanInputPrefix } from '../../src/security/enqueue.ts';
import { ingestSecurityScanResult } from '../../src/security/ingest.ts';
import {
  prepareSecurityScanInput,
  prepareSecurityScanInputFiles,
} from '../../src/security/input/prepare.ts';
import { sha256Hex } from '../../src/security/input/t2.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { insertRunningScan, scanResult, securityBindings } from './security-fixtures.ts';
import {
  appModules,
  manyFileModules,
  stageDeploymentInput,
  withoutSourcesContent,
} from './security-input-fixtures.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
});

const MODULE_COUNT = 1303;
const MAP_URL = `//# sourceMapping${''}URL=`;

/** `index.js`, then chunks that each come with a source map: `count` modules in all. */
function manyModules(count: number): Record<string, string> {
  const modules: Record<string, string> = { 'index.js': 'export default {}' };
  for (let index = 0; Object.keys(modules).length < count; index++) {
    modules[`chunks/c${index}.js`] =
      `export const c${index} = ${index};\n${MAP_URL}c${index}.js.map`;
    if (Object.keys(modules).length < count) {
      modules[`chunks/c${index}.js.map`] = JSON.stringify({
        version: 3,
        sources: [`../../src/c${index}.ts`],
        sourcesContent: [`export const c${index} = ${index};`],
        mappings: '',
      });
    }
  }
  return modules;
}

/** Counts R2 calls, how many run at once, and delays each by `delayMs`. */
function trackedR2(r2: R2Bucket, delayMs: number) {
  const stats = { calls: 0, inFlight: 0, peak: 0 };
  async function tracked<Result>(call: () => Promise<Result>): Promise<Result> {
    stats.calls++;
    stats.inFlight++;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    try {
      await sleep(delayMs);
      return await call();
    } finally {
      stats.inFlight--;
    }
  }
  const bucket = {
    head: (key: string) => tracked(() => r2.head(key)),
    get: (key: string) => tracked(() => r2.get(key)),
    put: (key: string, value: Parameters<R2Bucket['put']>[1]) => tracked(() => r2.put(key, value)),
    list: (options?: R2ListOptions) => tracked(() => r2.list(options)),
  } as unknown as R2Bucket;
  return { bucket, stats };
}

async function stagedScan(modules: Record<string, string>, originalSources?: string) {
  const user = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
  const project = await createTestProject(env.db, user.id);
  const deployment = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({ manifest: JSON.stringify({ type: 'void', workerMain: 'index.js' }) })
    .where(eq(deployments.id, deployment.id));
  const prefix = await stageDeploymentInput(
    env,
    project.id,
    deployment.id,
    modules,
    originalSources,
  );
  await insertRunningScan(env, 'ss_many', project.id, deployment.id, { input_prefix: prefix });
  return { projectId: project.id, deploymentId: deployment.id };
}

/** The app files a scan read, without the deploy config it adds. */
function sourcePaths(index: ReadonlyMap<string, string>): Array<string> {
  return [...index.keys()].filter((path) => !path.startsWith('_deploy/')).sort();
}

describe('scan input of maps built without their text', () => {
  it('reads the original files from the original sources and keeps them with the snapshot', async () => {
    const full = appModules('export default function Users() {}');
    const { modules, originalSources } = withoutSourcesContent(full);
    const { projectId, deploymentId } = await stagedScan(modules, originalSources);
    const scanEnv = securityBindings(env);

    const first = await prepareSecurityScanInputFiles(scanEnv, env.db, 'ss_many', 1);
    expect(sourcePaths(first!.built.sourceIndex)).toEqual(['src/routes/users.ts', 'src/server.ts']);
    expect(first!.built.notes.join(' ')).not.toContain('source map');
    const snapshot = `security-scans/${projectId}/${deploymentId}/`;
    expect(await (await env.STATIC_ASSETS_R2.get(`${snapshot}original-sources.json`))?.text()).toBe(
      originalSources,
    );

    // A retry reads the snapshot, after the staged input and store object are gone.
    await env.STATIC_ASSETS_R2.delete(`worker-modules/${projectId}/${sha256Hex(originalSources)}`);
    const retry = await prepareSecurityScanInputFiles(scanEnv, env.db, 'ss_many', 1);
    expect(sourcePaths(retry!.built.sourceIndex)).toEqual(['src/routes/users.ts', 'src/server.ts']);
  });

  it.each([
    { edit: '// edited', focus: ['src/routes/users.ts'] },
    { edit: '', focus: [] },
  ])('diffs identical Worker modules with a "$edit" source edit', async ({ edit, focus }) => {
    const source = 'export default function Users() {}';
    const { modules, originalSources } = withoutSourcesContent(appModules(source));
    const { projectId } = await stagedScan(modules, originalSources);
    const scanEnv = securityBindings(env);
    await prepareSecurityScanInputFiles(scanEnv, env.db, 'ss_many', 1);
    await env.db
      .update(securityScans)
      .set({ status: 'succeeded' })
      .where(eq(securityScans.id, 'ss_many'));

    const deployment = await createTestDeployment(env.db, projectId);
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify({ type: 'void', workerMain: 'index.js' }) })
      .where(eq(deployments.id, deployment.id));
    const updated = withoutSourcesContent(appModules(source + edit));
    expect(updated.modules).toEqual(modules);
    const prefix = await stageDeploymentInput(
      env,
      projectId,
      deployment.id,
      modules,
      updated.originalSources,
    );
    await insertRunningScan(env, 'ss_diff', projectId, deployment.id, { input_prefix: prefix });
    const scan = await prepareSecurityScanInputFiles(scanEnv, env.db, 'ss_diff', 1);
    expect(scan?.built.tier).toBe('built_diff');
    expect(scan?.built.focus).toEqual(focus);
    expect(scan?.built.noChanges).toBe(focus.length === 0);
  });

  it.each([
    ['gone', null],
    ['changed', '{"version":1,"maps":{}}'],
  ])(
    'ends the scan input_missing, with no complete snapshot, when the original sources are %s',
    async (_, replacement) => {
      const { modules, originalSources } = withoutSourcesContent(appModules('export {}'));
      const { projectId, deploymentId } = await stagedScan(modules, originalSources);
      const key = `worker-modules/${projectId}/${sha256Hex(originalSources)}`;
      await (replacement === null
        ? env.STATIC_ASSETS_R2.delete(key)
        : env.STATIC_ASSETS_R2.put(key, replacement));

      expect(
        await prepareSecurityScanInputFiles(securityBindings(env), env.db, 'ss_many', 1),
      ).toBeNull();
      const [row] = await env.db
        .select()
        .from(securityScans)
        .where(eq(securityScans.id, 'ss_many'));
      expect(row).toMatchObject({ status: 'failed', status_reason: 'input_missing' });
      // `modules.json` marks a snapshot complete: a later scan must not read this one.
      const snapshot = securityScanInputPrefix(projectId, deploymentId);
      expect(await env.STATIC_ASSETS_R2.head(`${snapshot}modules.json`)).toBeNull();
    },
  );
});

describe('scan input of a Worker with many modules', () => {
  it(`copies ${MODULE_COUNT} modules ${R2_CALLS_AWAITING_HEADERS} at a time, in module order`, async () => {
    const modules = manyModules(MODULE_COUNT);
    const { projectId, deploymentId } = await stagedScan(modules);
    const { bucket, stats } = trackedR2(env.STATIC_ASSETS_R2, 1);
    const scanEnv = { ...securityBindings(env), STATIC_ASSETS_R2: bucket };

    expect(await prepareSecurityScanInput(scanEnv, env.db, 'ss_many', 1)).not.toBeNull();

    expect(stats.peak).toBe(R2_CALLS_AWAITING_HEADERS);
    const snapshot = `security-scans/${projectId}/${deploymentId}/`;
    const stored = await env.STATIC_ASSETS_R2.get(`${snapshot}modules.json`);
    const listed = (JSON.parse(await stored!.text()) as { modules: Array<Record<string, unknown>> })
      .modules;
    expect(listed).toHaveLength(MODULE_COUNT);
    const texts = Object.entries(modules);
    for (const [index, entry] of listed.entries()) {
      const [name, text] = texts[index];
      expect(entry).toMatchObject({
        name,
        key: `${snapshot}modules/${index}`,
        size: new TextEncoder().encode(text).length,
        sha256: sha256Hex(text),
      });
    }
    // Spot-check the copied bytes at both ends and in the middle.
    for (const index of [0, 651, MODULE_COUNT - 1]) {
      const copy = await env.STATIC_ASSETS_R2.get(`${snapshot}modules/${index}`);
      expect(await copy!.text()).toBe(texts[index][1]);
    }
    const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, 'ss_many'));
    expect(row).toMatchObject({ input_r2_key: snapshot, input_prefix: null });
  });

  it("stops reading and copying when the caller's deadline passes", async () => {
    await stagedScan(manyModules(MODULE_COUNT));
    const { bucket, stats } = trackedR2(env.STATIC_ASSETS_R2, 5);
    const scanEnv = { ...securityBindings(env), STATIC_ASSETS_R2: bucket };

    const signal = AbortSignal.timeout(100);
    await expect(prepareSecurityScanInput(scanEnv, env.db, 'ss_many', 1, signal)).rejects.toThrow(
      signal.reason as Error,
    );
    // Calls already sent finish; nothing new starts after the deadline.
    await sleep(50);
    const calls = stats.calls;
    await sleep(100);
    expect(stats.calls).toBe(calls);
    expect(stats.inFlight).toBe(0);
    expect(calls).toBeLessThan(MODULE_COUNT);
    // The snapshot was not released to the scan: a retry copies it again.
    const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, 'ss_many'));
    expect(row).toMatchObject({ input_r2_key: null });
  });
});

describe('scan input reads stopped by the caller', () => {
  it.each([
    ['a module', '', /^deployment-inputs\/.*\/0$/],
    ['the original sources', '{"version":3}', /^worker-modules\//],
  ])(
    'cancels %s body that holds its next bytes when the deadline passes',
    async (_, sources, held) => {
      await stagedScan({ 'index.js': 'export default {}' }, sources || undefined);
      const r2 = env.STATIC_ASSETS_R2;
      let cancelled = false;
      const bucket = {
        head: (key: string) => r2.head(key),
        put: (key: string, value: Parameters<R2Bucket['put']>[1]) => r2.put(key, value),
        list: (options?: R2ListOptions) => r2.list(options),
        get: async (key: string) => {
          const object = await r2.get(key);
          if (!object || !held.test(key)) {
            return object;
          }
          // The first bytes arrive, then nothing more.
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('export'));
            },
            cancel() {
              cancelled = true;
            },
          });
          return Object.assign(object, { body });
        },
      } as unknown as R2Bucket;
      const scanEnv = { ...securityBindings(env), STATIC_ASSETS_R2: bucket };

      const signal = AbortSignal.timeout(100);
      await expect(prepareSecurityScanInput(scanEnv, env.db, 'ss_many', 1, signal)).rejects.toThrow(
        signal.reason as Error,
      );
      expect(cancelled).toBe(true);
    },
  );
});

describe('first review of a large app', () => {
  it('reviews 194 files and the deploy config in 8 scans of at most 25 files', async () => {
    const { projectId, deploymentId } = await stagedScan(manyFileModules(194));
    const scanEnv = securityBindings(env, { scheduler: { forgetModelCalls: async () => 0 } });
    const reviewed: Array<number> = [];
    for (let index = 1; index <= 9; index++) {
      const id = index === 1 ? 'ss_many' : `ss_next${index}`;
      if (index > 1) {
        await insertRunningScan(env, id, projectId, deploymentId, {
          input_r2_key: securityScanInputPrefix(projectId, deploymentId),
          model_calls: 3,
        });
      }
      if ((await prepareSecurityScanInput(scanEnv, env.db, id, 1)) === null) {
        break;
      }
      await ingestSecurityScanResult(scanEnv, env.db, id, 1, scanResult(id, []));
      const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, id));
      expect(row.status).toBe('succeeded');
      reviewed.push(row.files_scanned);
      if (row.backlog_files === 0) {
        break;
      }
    }
    expect(reviewed).toEqual([25, 25, 25, 25, 25, 25, 25, 20]);
  });
});
