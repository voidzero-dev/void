import type { SecurityPolicy } from '@void/platform/security-policy';
import { eq, sql } from 'drizzle-orm';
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
import { getDeploymentOperation, processDeploymentBatch } from '../../src/deployment-execution.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import {
  deploymentOperations,
  deployments,
  securityPublicRequests,
  securityScans,
} from '../../src/schema.ts';
import {
  enqueueSecurityScanInTx,
  finishSecurityScanEnqueue,
  SECURITY_SCAN_COPY_MAX_BYTES,
  securityScanInputPrefix,
} from '../../src/security/enqueue.ts';
import { prepareSecurityScanInputFiles } from '../../src/security/input/prepare.ts';
import { readSecurityPolicyLenient } from '../../src/security/policy.ts';
import { requeueSecurityScan } from '../../src/security/queue.ts';
import { runSecurityScanQueue, securityScanQueueStore } from '../../src/security/scheduler.ts';
import { blobWorkerModule } from '../../src/worker-upload.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  insertRunningScan,
  saveSecurityPolicy,
  securityBindings,
  securityOff,
  seedProtectedProject,
  setProjectRule,
} from './security-fixtures.ts';
import { stageDeploymentInput } from './security-input-fixtures.ts';

let env: TestEnv;
let onEnv: TestEnv;
let pokes: number;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  pokes = 0;
  onEnv = securityBindings(env, {
    scheduler: {
      fetch: async (input: string | Request) => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.pathname === '/poke') {
          pokes++;
        }
        return Response.json({ ok: true });
      },
    },
  });
  mockCfApi();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function savePolicy(mode: SecurityPolicy['mode'], publicGate = false) {
  return saveSecurityPolicy(env, { mode, publicGate });
}

async function setup() {
  const user = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
  const project = await createTestProject(env.db, user.id);
  return { user, project };
}

/** The enqueue as `commitCutoverLive` runs it, in its own transaction. */
async function enqueue(projectId: string, deploymentId: string, bindings: TestEnv = onEnv) {
  return env.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    return enqueueSecurityScanInTx(tx, bindings, { projectId, deploymentId, trigger: 'deploy' });
  });
}

async function scans(projectId: string) {
  return env.db
    .select()
    .from(securityScans)
    .where(eq(securityScans.project_id, projectId))
    .orderBy(securityScans.created_at, securityScans.id);
}

async function scan(id: string) {
  const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, id));
  return row;
}

describe('enqueue in the go-live transaction (I1)', () => {
  it('writes the row in the tx only; a failed write never stops the deploy', async () => {
    await savePolicy('all');
    const { project } = await setup();
    const deployment = await createTestDeployment(env.db, project.id, 'pending');
    // A rollback of the go-live tx leaves no row.
    await expect(
      env.db.transaction(async (tx) => {
        await enqueueSecurityScanInTx(tx, onEnv, {
          projectId: project.id,
          deploymentId: deployment.id,
          trigger: 'deploy',
        });
        throw new Error('cutover failed after the enqueue');
      }),
    ).rejects.toThrow('cutover failed after the enqueue');
    expect(await scans(project.id)).toEqual([]);

    // A refused insert leaves no row, and the go-live write after it still commits.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await env.db.execute(sql`
      CREATE OR REPLACE FUNCTION test_refuse_security_scan() RETURNS trigger AS $refuse$
      BEGIN RAISE EXCEPTION 'scan insert refused'; END $refuse$ LANGUAGE plpgsql`);
    await env.db.execute(sql`
      CREATE TRIGGER test_refuse_security_scan BEFORE INSERT ON security_scans
      FOR EACH ROW EXECUTE FUNCTION test_refuse_security_scan()`);
    try {
      const row = await env.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE`);
        const enqueued = await enqueueSecurityScanInTx(tx, onEnv, {
          projectId: project.id,
          deploymentId: deployment.id,
          trigger: 'deploy',
        });
        await tx
          .update(deployments)
          .set({ status: 'live' })
          .where(eq(deployments.id, deployment.id));
        return enqueued;
      });
      expect(row).toBeNull();
    } finally {
      await env.db.execute(sql`DROP TRIGGER test_refuse_security_scan ON security_scans`);
      await env.db.execute(sql`DROP FUNCTION test_refuse_security_scan()`);
    }
    expect(
      await env.db.select().from(deployments).where(eq(deployments.id, deployment.id)),
    ).toMatchObject([{ status: 'live' }]);
    expect(await scans(project.id)).toEqual([]);

    // The plain write: one waiting row, which the commit moves to queued with one poke.
    const row = await enqueue(project.id, deployment.id);
    expect(await scans(project.id)).toMatchObject([
      {
        id: row!.scanId,
        status: 'pending_input',
        trigger: 'deploy',
        policy_mode_at_enqueue: 'all',
      },
    ]);
    await finishSecurityScanEnqueue(onEnv, env.db, row);
    expect(await scan(row!.scanId)).toMatchObject({ status: 'queued' });
    expect(pokes).toBe(1);
  });

  it.each([
    ['capability off', 'off'],
    ['policy Off', 'policy'],
  ] as const)('writes no row: %s', async (_name, kind) => {
    await savePolicy(kind === 'policy' ? 'disabled' : 'all');
    const { project } = await setup();
    const deployment = await createTestDeployment(env.db, project.id);
    expect(
      await enqueue(project.id, deployment.id, kind === 'off' ? securityOff(env) : onEnv),
    ).toBeNull();
    expect(await scans(project.id)).toEqual([]);
  });

  it('skips a protected project under public, and coalesces waiting scans', async () => {
    await savePolicy('public');
    const { project } = await setup();
    const one = await createTestDeployment(env.db, project.id);
    const two = await createTestDeployment(env.db, project.id);
    const first = await enqueue(project.id, one.id);
    const second = await enqueue(project.id, two.id);
    expect(await scan(first!.scanId)).toMatchObject({
      status: 'superseded',
      superseded_by_scan_id: second!.scanId,
    });
    await seedProtectedProject(env, project.id);
    const three = await createTestDeployment(env.db, project.id);
    const skipped = await enqueue(project.id, three.id);
    expect(await scan(skipped!.scanId)).toMatchObject({
      status: 'skipped',
      status_reason: 'protected',
    });
    expect(await scan(second!.scanId)).toMatchObject({ status: 'superseded' });
  });

  it('scans only projects with the Always rule under Selected projects only (R1)', async () => {
    await savePolicy('selected');
    const chosen = await setup();
    const other = await setup();
    await setProjectRule(env, chosen.project.id, 'always');
    const chosenDeployment = await createTestDeployment(env.db, chosen.project.id);
    const otherDeployment = await createTestDeployment(env.db, other.project.id);
    const row = await enqueue(chosen.project.id, chosenDeployment.id);
    expect(await scans(chosen.project.id)).toMatchObject([
      {
        id: row!.scanId,
        status: 'pending_input',
        trigger: 'deploy',
        policy_mode_at_enqueue: 'selected',
      },
    ]);
    // An inherit project is skipped, and its row keeps a copy of the code so a gate scan
    // or a rescan after choosing it can read this deployment. It never queues.
    const skipped = await enqueue(other.project.id, otherDeployment.id);
    expect(await scans(other.project.id)).toMatchObject([
      { id: skipped!.scanId, status: 'skipped', status_reason: 'not_selected' },
    ]);
    // Until the copy lands, a second call gets the row back to finish it.
    expect(await enqueue(other.project.id, otherDeployment.id)).toMatchObject({
      scanId: skipped!.scanId,
      status: 'skipped',
    });
    await finishSecurityScanEnqueue(onEnv, env.db, skipped, [
      blobWorkerModule('index.js', new Blob(['export default {}'])),
    ]);
    expect(await scan(skipped!.scanId)).toMatchObject({
      status: 'skipped',
      input_r2_key: securityScanInputPrefix(other.project.id, otherDeployment.id),
    });
    expect(await enqueue(other.project.id, otherDeployment.id)).toBeNull();
    expect(pokes).toBe(0);

    // Always also scans while Zero Trust protects the project.
    await seedProtectedProject(env, chosen.project.id);
    const protectedDeployment = await createTestDeployment(env.db, chosen.project.id);
    const protectedRow = await enqueue(chosen.project.id, protectedDeployment.id);
    expect(await scan(protectedRow!.scanId)).toMatchObject({
      status: 'pending_input',
      public_at_enqueue: false,
    });
  });

  it('skips never and gate-scans an open public request under Selected projects only', async () => {
    await savePolicy('selected', true);
    const skipped = await setup();
    await setProjectRule(env, skipped.project.id, 'never');
    const never = await createTestDeployment(env.db, skipped.project.id);
    const row = await enqueue(skipped.project.id, never.id);
    expect(await scan(row!.scanId)).toMatchObject({
      status: 'skipped',
      status_reason: 'project_policy',
    });

    // D46: an inherit project that asked to go public gets its gate scan.
    const asking = await setup();
    await seedProtectedProject(env, asking.project.id);
    const live = await createTestDeployment(env.db, asking.project.id, 'live');
    await env.db.insert(securityPublicRequests).values({
      id: 'spr_selected',
      project_id: asking.project.id,
      requested_by_user_id: asking.user.id,
      requested_via: 'project',
      target_deployment_id: live.id,
      state: 'waiting_scan',
    });
    const next = await createTestDeployment(env.db, asking.project.id);
    const gate = await enqueue(asking.project.id, next.id);
    expect(await scan(gate!.scanId)).toMatchObject({
      status: 'pending_input',
      trigger: 'gate',
      public_request_id: 'spr_selected',
    });
  });

  it('writes no row under Off, even for a project with the Always rule', async () => {
    await savePolicy('disabled');
    const { project } = await setup();
    await setProjectRule(env, project.id, 'always');
    const deployment = await createTestDeployment(env.db, project.id);
    expect(await enqueue(project.id, deployment.id)).toBeNull();
    expect(await scans(project.id)).toEqual([]);
  });

  it('a copy over 50 MB fails the scan (input_missing), not the deploy', async () => {
    await savePolicy('all');
    const { project } = await setup();
    const deployment = await createTestDeployment(env.db, project.id);
    const row = await enqueue(project.id, deployment.id);
    const huge = {
      name: 'index.js',
      type: 'application/javascript+module',
      size: SECURITY_SCAN_COPY_MAX_BYTES + 1,
      open: async () => {
        throw new Error('must not be read');
      },
    };
    await finishSecurityScanEnqueue(onEnv, env.db, row, [huge]);
    expect(await scan(row!.scanId)).toMatchObject({
      status: 'failed',
      status_reason: 'input_missing',
    });
    expect(pokes).toBe(0);

    // A normal copy lands in R2 under the scan prefix.
    const next = await createTestDeployment(env.db, project.id);
    const copied = await enqueue(project.id, next.id);
    await finishSecurityScanEnqueue(onEnv, env.db, copied, [
      blobWorkerModule('index.js', new Blob(['export default {}'])),
    ]);
    const prefix = securityScanInputPrefix(project.id, next.id);
    expect(await scan(copied!.scanId)).toMatchObject({ status: 'queued', input_r2_key: prefix });
    expect(await (await env.STATIC_ASSETS_R2.get(`${prefix}modules/0`))!.text()).toBe(
      'export default {}',
    );
  });
});

describe('real deploys', () => {
  const hash = 'a'.repeat(32);
  const bytes = new TextEncoder().encode('<h1>scan me</h1>');

  function sitePayload(type: 'spa' | 'static') {
    return {
      manifest: {
        version: 3,
        assetManifestVersion: 2,
        bindings: {},
        type,
        ...(type === 'spa'
          ? { assetConfig: { not_found_handling: 'single-page-application' } }
          : {}),
      },
      assetManifest: {
        '/index.html': { blake3: hash, md5: 'b'.repeat(32), size: bytes.byteLength },
      },
      source: 'manual',
      commit: null,
      preflight: null,
    };
  }

  /** A site deploy sent to the API: through the deployments queue, or inline without it. */
  async function deploySite(
    base: TestEnv,
    options: { type?: 'spa' | 'static'; queued?: boolean; rule?: 'always' } = {},
  ) {
    const { type = 'spa', queued = true } = options;
    const { user, project } = await setup();
    if (options.rule) {
      await setProjectRule(env, project.id, options.rule);
    }
    await env.STATIC_ASSETS_R2.put(`assets/${project.id}/${hash}`, bytes.buffer);
    const bindings = {
      ...base,
      SECURITY_SCAN_SCHEDULER: onEnv.SECURITY_SCAN_SCHEDULER,
      ...(queued ? { DEPLOYMENTS_QUEUE: { send: vi.fn(async () => {}) } } : {}),
    } as unknown as ApiEnv['Bindings'];
    const admitted = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'content-type': 'application/json',
          'x-void-deploy-idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(sitePayload(type)),
      }),
      bindings,
    );
    if (queued) {
      await admitted.body?.cancel();
      await processDeploymentBatch(
        {
          queue: 'void-deployments',
          messages: [
            {
              body: { deploymentId: admitted.headers.get('x-void-deployment-id')! },
              ack: vi.fn(),
              retry: vi.fn(),
            },
          ],
        } as unknown as MessageBatch<unknown>,
        bindings,
      );
    } else {
      await admitted.text();
    }
    const [deployment] = await env.db.select().from(deployments);
    expect(deployment).toMatchObject({ project_id: project.id, status: 'live' });
    const id = deployment.id;
    return { user, project, id, operation: await getDeploymentOperation(env.db, id) };
  }

  /** The scheduler claims the queued scan; the stub container starts it. */
  async function claim(scanId: string) {
    const started: Array<string> = [];
    await runSecurityScanQueue({
      now: () => Date.now(),
      storage: memoryDurableStorage().storage,
      readPolicy: () => readSecurityPolicyLenient(env.db),
      store: securityScanQueueStore(env.db),
      controller: {
        start: async (request) => {
          started.push(request.scanId);
          return { ok: true };
        },
        cancel: async () => {},
      },
    });
    expect(started).toEqual([scanId]);
  }

  /** The attempt reads the site's assets and keeps an empty module snapshot for the next one. */
  async function expectAssetScan(projectId: string, deploymentId: string, scanId: string) {
    const [{ attempt }] = await env.db
      .select({ attempt: securityScans.attempt })
      .from(securityScans)
      .where(eq(securityScans.id, scanId));
    const prepared = await prepareSecurityScanInputFiles(onEnv, env.db, scanId, attempt);
    const prefix = securityScanInputPrefix(projectId, deploymentId);
    expect(await scan(scanId)).toMatchObject({
      status: 'running',
      status_reason: null,
      input_prefix: null,
      input_r2_key: prefix,
    });
    expect(prepared?.built.entries.map((entry) => entry.path)).toContain(
      'input/_assets/index.html',
    );
    const snapshot = await env.STATIC_ASSETS_R2.get(`${prefix}modules.json`);
    expect(JSON.parse(await snapshot!.text())).toEqual({ version: 1, modules: [] });
  }

  it('a queued deploy goes live, queues its scan and holds its staged input', async () => {
    await savePolicy('all');
    const { project, id, operation } = await deploySite(onEnv);
    expect(await scans(project.id)).toMatchObject([
      { deployment_id: id, status: 'queued', input_prefix: operation.input_prefix },
    ]);
    expect(pokes).toBe(1);
    expect(operation).toMatchObject({ status: 'terminal', inputs_deleted: false });
  });

  it('nothing changes with the capability off (I13)', async () => {
    await savePolicy('all');
    const { project, operation } = await deploySite(securityOff(env));
    expect(operation).toMatchObject({ inputs_deleted: true });
    expect(await scans(project.id)).toEqual([]);
    expect(pokes).toBe(0);
  });

  it.each([
    ['a queued static', 'static', true],
    ['a queued SPA', 'spa', true],
    ['an inline static', 'static', false],
  ] as const)(
    '%s deploy has no Worker modules: its scan reads the assets',
    async (_name, type, queued) => {
      await savePolicy('selected');
      const { project, id } = await deploySite(onEnv, { type, queued, rule: 'always' });
      const [row] = await scans(project.id);
      expect(row).toMatchObject({ status: 'queued', input_r2_key: null });
      expect(row.input_prefix === null).toBe(!queued);
      await claim(row.id);
      await expectAssetScan(project.id, id, row.id);
      // A second attempt reads the snapshot the first one left.
      expect(await requeueSecurityScan(env.db, row.id, 1)).toBe(true);
      await claim(row.id);
      expect(await scan(row.id)).toMatchObject({ status: 'running', attempt: 2 });
      await expectAssetScan(project.id, id, row.id);
    },
  );

  it('rescans a static deployment whose deploy scan never read it', async () => {
    await savePolicy('selected');
    const { user, project, id } = await deploySite(onEnv, { type: 'static' });
    expect(await scans(project.id)).toMatchObject([
      { status: 'skipped', status_reason: 'not_selected', input_r2_key: null },
    ]);
    await setProjectRule(env, project.id, 'always');
    const queued = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/security/scans`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'content-type': 'application/json' },
        body: '{}',
      }),
      onEnv,
    );
    const body = await queued.json<{ scanId: string; message?: string }>();
    expect({ status: queued.status, message: body.message }).toEqual({
      status: 202,
      message: undefined,
    });
    expect(await scan(body.scanId)).toMatchObject({
      trigger: 'rescan',
      status: 'queued',
      input_r2_key: null,
      input_prefix: null,
    });
    await claim(body.scanId);
    await expectAssetScan(project.id, id, body.scanId);
  });
});

describe('a scan whose Worker input is missing', () => {
  const gone = 'the staged deploy input is gone';
  const none = 'the deployment has no stored Worker input';
  it.each([
    ['a Worker deploy whose staged input is gone', { type: 'void', workerMain: 'index.js' }, gone],
    ['a Worker app with the legacy static field', { static: 'ssg', type: 'void' }, none],
    ['no manifest', null, none],
  ])('still fails it (input_missing): %s', async (_name, manifest, reason) => {
    await savePolicy('all');
    const { project } = await setup();
    const deployment = await createTestDeployment(env.db, project.id);
    await env.db
      .update(deployments)
      .set({ manifest: manifest && JSON.stringify(manifest), bundle_stored: false })
      .where(eq(deployments.id, deployment.id));
    let inputPrefix: string | null = null;
    if (reason === gone) {
      inputPrefix = await stageDeploymentInput(env, project.id, deployment.id, {
        'index.js': 'export default {}',
      });
      await env.db
        .update(deploymentOperations)
        .set({ inputs_deleted: true, payload: { body: {}, modules: [] } })
        .where(eq(deploymentOperations.id, deployment.id));
    }
    await insertRunningScan(env, 'scan_missing', project.id, deployment.id, {
      input_prefix: inputPrefix,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await prepareSecurityScanInputFiles(onEnv, env.db, 'scan_missing', 1)).toBeNull();
    expect(warn).toHaveBeenCalledWith('[security-scan] scan input missing', {
      scanId: 'scan_missing',
      reason,
    });
    expect(await scan('scan_missing')).toMatchObject({
      status: 'failed',
      status_reason: 'input_missing',
      failure_cause: 'project',
      input_r2_key: null,
    });
  });
});
