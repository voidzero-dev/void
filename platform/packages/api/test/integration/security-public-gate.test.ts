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
import {
  deployments,
  securityFindings,
  securityScanBypasses,
  securityScans,
} from '../../src/schema.ts';
import {
  enqueueSecurityScanInTx,
  finishSecurityScanEnqueue,
  securityScanInputPrefix,
} from '../../src/security/enqueue.ts';
import { SecurityApiError } from '../../src/security/errors.ts';
import { ingestSecurityScanResult } from '../../src/security/ingest.ts';
import { prepareSecurityScanInput } from '../../src/security/input/prepare.ts';
import { resolveSecurityFinding } from '../../src/security/project-findings.ts';
import { bypassPublicRequest, recheckPublicRequest } from '../../src/security/public-gate-flow.ts';
import { blobWorkerModule } from '../../src/worker-upload.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  freshEntitlement,
  insertRunningScan,
  insertSecurityScan,
  saveSecurityPolicy,
  scanResult,
  schedulerStub,
  securityBindings,
} from './security-fixtures.ts';
import {
  askPublic as ask,
  gateOwner,
  setupGate,
  succeededScan,
  urgentFinding,
  ztRow,
} from './security-gate-fixtures.ts';
import type { GateSetup as Setup } from './security-gate-fixtures.ts';
import { manyFileModules, stageDeploymentInput } from './security-input-fixtures.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const setup = () => setupGate(env);

function endedScan(s: Setup, id: string, values: Partial<typeof securityScans.$inferInsert>) {
  return insertSecurityScan(env, s.project.id, s.deployment.id, {
    id,
    trigger: 'gate',
    status: 'failed',
    ...values,
  });
}

/** Keeps the deployment's input for a later gate scan, as a skipped deploy scan does. */
async function keepInput(s: Setup) {
  const key = securityScanInputPrefix(s.project.id, s.deployment.id);
  await env.STATIC_ASSETS_R2.put(`${key}modules.json`, '{"version":1,"modules":[]}');
  return key;
}

async function gateScans(s: Setup) {
  return env.db.select().from(securityScans).where(eq(securityScans.project_id, s.project.id));
}

describe('public gate (I6)', () => {
  it('keeps a public request protected after a spend stop', async () => {
    const s = await setup();
    await keepInput(s);
    const scanId = 'ss_partial';
    await insertRunningScan(env, scanId, s.project.id, s.deployment.id, { trigger: 'gate' });
    expect((await ask(s)).publicRequest?.state).toBe('waiting_scan');
    const bindings = {
      ...s.platform,
      SECURITY_SCAN_SCHEDULER: schedulerStub({
        modelCallFailure: async () => ({ reason: 'spend', httpStatus: 429, at: Date.now() }),
        forgetModelCalls: async () => {},
      }),
    };
    await expect(
      ingestSecurityScanResult(
        bindings,
        env.db,
        scanId,
        1,
        scanResult(scanId, [], {
          status: 'incomplete',
          reason: 'token_cap',
        }),
      ),
    ).resolves.toMatchObject({ status: 'incomplete' });
    expect(await gateScans(s)).toMatchObject([
      {
        status: 'incomplete',
        status_reason: 'spend_cap',
      },
    ]);
    const rechecked = await recheckPublicRequest(s.platform, env.db, s.project.id);
    expect(rechecked?.state).toBe('held_no_result');
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it('holds a request with no scan, then goes public once a scan passes', async () => {
    const s = await setup();
    const asked = await ask(s);
    expect(asked.held).toBe(true);
    expect(asked.publicRequest?.state).toBe('needs_deploy');
    expect((await ztRow(s)).desired_protected).toBe(true);

    await succeededScan(s);
    const rechecked = await recheckPublicRequest(s.platform, env.db, s.project.id);
    expect(rechecked?.state).toBe('passed');
    expect((await ztRow(s)).desired_protected).toBe(false);
  });

  it('keeps the project protected while an urgent finding is open', async () => {
    const s = await setup();
    await succeededScan(s);
    await urgentFinding(s);
    expect((await ask(s)).publicRequest?.state).toBe('held_findings');
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it('bypasses with a reason and records it; protecting again cancels a request', async () => {
    const s = await setup();
    await ask(s);
    expect((await ask(s, true)).publicRequest?.state).toBe('canceled');
    expect((await ztRow(s)).desired_protected).toBe(true);

    await ask(s);
    const bypass = (reason: string) =>
      bypassPublicRequest(s.platform, env.db, {
        projectId: s.project.id,
        reason,
        actor: gateOwner(s),
      });
    await expect(bypass('  ')).rejects.toBeInstanceOf(SecurityApiError);
    expect((await bypass('launch day')).publicRequest?.state).toBe('bypassed');
    expect((await ztRow(s)).desired_protected).toBe(false);
    expect(await env.db.select().from(securityScanBypasses)).toMatchObject([
      { project_id: s.project.id, reason: 'launch day' },
    ]);
  });

  it('gate-scans a project of any rule under Selected projects only (D46)', async () => {
    const s = await setup();
    await saveSecurityPolicy(env, {
      mode: 'selected',
      publicGate: true,
      entitlement: freshEntitlement(),
    });
    // The real deploy of the inherit project: skipped as not selected, with a copy of its
    // code, which is no result but lets the gate scan read the deployment.
    const bindings = securityBindings(env);
    const deployScan = await env.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${s.project.id} FOR UPDATE`);
      return enqueueSecurityScanInTx(tx, bindings, {
        projectId: s.project.id,
        deploymentId: s.deployment.id,
        trigger: 'deploy',
      });
    });
    await finishSecurityScanEnqueue(bindings, env.db, deployScan, [
      blobWorkerModule('index.js', new Blob(['export default {}'])),
    ]);
    const key = securityScanInputPrefix(s.project.id, s.deployment.id);
    expect(await gateScans(s)).toMatchObject([
      { status: 'skipped', status_reason: 'not_selected', input_r2_key: key },
    ]);
    expect((await ask(s)).publicRequest).toMatchObject({ state: 'waiting_scan' });
    expect((await gateScans(s)).filter((scan) => scan.status === 'queued')).toMatchObject([
      { trigger: 'gate', input_r2_key: key, policy_mode_at_enqueue: 'selected' },
    ]);
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it('gate-scans a static site with no scan yet: its code is its assets', async () => {
    const s = await setup();
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify({ version: 3, type: 'static', bindings: {} }) })
      .where(eq(deployments.id, s.deployment.id));
    expect((await ask(s)).publicRequest?.state).toBe('waiting_scan');
    expect(await gateScans(s)).toMatchObject([
      { trigger: 'gate', status: 'queued', input_r2_key: null, input_prefix: null },
    ]);
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it.each([
    ['a static site scans its assets again', true],
    ['a Worker with its bundle still needs a deploy', false],
  ])('a scan that ended input_missing before the fix: %s', async (_name, assetsOnly) => {
    const s = await setup();
    await env.db
      .update(deployments)
      .set(
        assetsOnly
          ? { manifest: JSON.stringify({ version: 3, type: 'static', bindings: {} }) }
          : { bundle_stored: true },
      )
      .where(eq(deployments.id, s.deployment.id));
    await endedScan(s, 'ss_missing', { failure_cause: 'project', status_reason: 'input_missing' });
    const held = assetsOnly ? 'held_no_result' : 'needs_deploy';
    expect((await ask(s)).publicRequest?.state).toBe(held);
    expect((await ask(s)).publicRequest?.state).toBe(assetsOnly ? 'waiting_scan' : held);
    expect((await gateScans(s)).filter((scan) => scan.status === 'queued')).toMatchObject(
      assetsOnly ? [{ trigger: 'gate', input_r2_key: null, input_prefix: null }] : [],
    );
  });

  it('a static site whose open request holds its staged input scans its assets again', async () => {
    const s = await setup();
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify({ version: 3, type: 'static', bindings: {} }) })
      .where(eq(deployments.id, s.deployment.id));
    // A queued static deploy keeps a staged input with no modules.
    const prefix = await stageDeploymentInput(env, s.project.id, s.deployment.id, {});
    await insertRunningScan(env, 'ss_deploy', s.project.id, s.deployment.id, {
      input_prefix: prefix,
    });
    expect((await ask(s)).publicRequest?.state).toBe('waiting_scan');
    // The deploy scan then ends as it did before static sites were read.
    await env.db
      .update(securityScans)
      .set({ status: 'failed', status_reason: 'input_missing', failure_cause: 'project' })
      .where(eq(securityScans.id, 'ss_deploy'));
    expect((await recheckPublicRequest(s.platform, env.db, s.project.id))?.state).toBe(
      'held_no_result',
    );
    expect((await ask(s)).publicRequest?.state).toBe('waiting_scan');
    const [retry] = (await gateScans(s)).filter((scan) => scan.status === 'queued');
    expect(retry).toMatchObject({ trigger: 'gate', input_prefix: prefix });
    await env.db
      .update(securityScans)
      .set({
        status: 'running',
        attempt: 1,
        engine: 'void_loop',
        model_used: '@cf/test/model',
        lease_until: new Date(Date.now() + 60 * 60_000).toISOString(),
        started_at: new Date().toISOString(),
      })
      .where(eq(securityScans.id, retry.id));
    expect(await prepareSecurityScanInput(s.platform, env.db, retry.id, 1)).not.toBeNull();
    expect(await gateScans(s)).toContainEqual(
      expect.objectContaining({
        id: retry.id,
        status: 'running',
        input_prefix: null,
        input_r2_key: securityScanInputPrefix(s.project.id, s.deployment.id),
      }),
    );
  });

  it('a failed scan is no pass: asking again queues one new gate scan (I10)', async () => {
    const s = await setup();
    const key = await keepInput(s);
    await endedScan(s, 'ss_bad', { failure_cause: 'project', status_reason: 'bad_output' });
    expect((await ask(s)).publicRequest).toMatchObject({
      state: 'held_no_result',
      gate_scan_id: 'ss_bad',
    });
    expect((await ask(s)).publicRequest).toMatchObject({ state: 'waiting_scan' });
    expect((await gateScans(s)).filter((scan) => scan.status === 'queued')).toMatchObject([
      { trigger: 'gate', input_r2_key: key },
    ]);
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it('a scan that left files unread is no pass (I10)', async () => {
    const s = await setup();
    await keepInput(s);
    await endedScan(s, 'ss_unread', {
      status: 'succeeded',
      coverage: 'partial',
      coverage_notes: ['dropped-binary 1 files'],
    });
    expect((await ask(s)).publicRequest).toMatchObject({
      state: 'held_no_result',
      held_reason: 'unread_files',
    });
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it('a finding marked fixed holds until a newer deploy passes; a rescan of the same one never unlocks', async () => {
    const s = await setup();
    await succeededScan(s);
    await urgentFinding(s, 1);
    expect((await ask(s)).publicRequest?.state).toBe('held_findings');

    const [row] = await env.db
      .select({ revision: securityFindings.revision })
      .from(securityFindings);
    await resolveSecurityFinding(env.db, {
      projectId: s.project.id,
      ref: 'F-1',
      userId: s.user.id,
      comment: 'patched',
      expectedRevision: row.revision,
      resolution: 'fixed',
    });
    expect(await recheckPublicRequest(s.platform, env.db, s.project.id)).toMatchObject({
      state: 'needs_deploy',
      held_reason: 'unproven_fix',
    });

    // A clean rescan of the deployment admitted before the resolve proves nothing.
    const cf = '@cf/zai-org/glm-5.3';
    await insertRunningScan(env, 'ss_rescan', s.project.id, s.deployment.id, {
      model_requested: cf,
      model_used: cf,
      model_calls: 3,
    });
    const ingestEnv = {
      ...s.platform,
      SECURITY_SCAN_SCHEDULER: schedulerStub({ forgetModelCalls: async () => 0 }),
    } as unknown as Parameters<typeof ingestSecurityScanResult>[0];
    const stored = await ingestSecurityScanResult(
      ingestEnv,
      env.db,
      'ss_rescan',
      1,
      scanResult('ss_rescan', [], { model: cf }),
    );
    expect(stored).toMatchObject({ ok: true });
    expect((await recheckPublicRequest(s.platform, env.db, s.project.id))?.state).toBe(
      'needs_deploy',
    );
    expect((await ztRow(s)).desired_protected).toBe(true);
  });
});

describe('public gate of a large app reviewed in parts', () => {
  const cf = '@cf/zai-org/glm-5.3';

  /** Runs a scan the scheduler claimed (or a new deploy scan), then judges the request. */
  async function runScan(s: Setup, id: string, status: Record<string, unknown> = {}) {
    await env.db
      .update(securityScans)
      .set({
        status: 'running',
        attempt: 1,
        engine: 'void_loop',
        model_requested: cf,
        model_used: cf,
        model_calls: 3,
        lease_until: new Date(Date.now() + 60 * 60_000).toISOString(),
        started_at: new Date().toISOString(),
      })
      .where(eq(securityScans.id, id));
    const scanEnv = {
      ...s.platform,
      SECURITY_SCAN_SCHEDULER: schedulerStub({ forgetModelCalls: async () => 0 }),
    };
    expect(await prepareSecurityScanInput(scanEnv, env.db, id, 1)).not.toBeNull();
    await ingestSecurityScanResult(
      scanEnv,
      env.db,
      id,
      1,
      scanResult(id, [], { model: cf, ...status }),
    );
    const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, id));
    return row;
  }

  it('queues one gate scan per batch and passes only once nothing is left', async () => {
    const s = await setup();
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify({ type: 'void', workerMain: 'index.js' }) })
      .where(eq(deployments.id, s.deployment.id));
    // 80 project files and the deploy config: 81 to review.
    const prefix = await stageDeploymentInput(
      env,
      s.project.id,
      s.deployment.id,
      manyFileModules(80),
    );
    await insertRunningScan(env, 'ss_first', s.project.id, s.deployment.id, {
      input_prefix: prefix,
    });
    expect(await runScan(s, 'ss_first')).toMatchObject({ files_scanned: 25, backlog_files: 56 });

    const asked = (await ask(s)).publicRequest;
    expect(asked).toMatchObject({ state: 'waiting_scan', held_reason: 'backlog' });
    expect((await ztRow(s)).desired_protected).toBe(true);
    expect(await runScan(s, asked!.gate_scan_id!)).toMatchObject({
      trigger: 'gate',
      tier: 'built_diff',
      files_scanned: 25,
      backlog_files: 31,
    });
    const next = await recheckPublicRequest(s.platform, env.db, s.project.id);
    expect(next).toMatchObject({ state: 'waiting_scan', held_reason: 'backlog' });

    // A gate scan that ran out of turns is no result; asking again queues a smaller batch.
    const ranOut = { status: 'incomplete', reason: 'run_incomplete' };
    expect(await runScan(s, next!.gate_scan_id!, ranOut)).toMatchObject({ files_scanned: 25 });
    expect(await recheckPublicRequest(s.platform, env.db, s.project.id)).toMatchObject({
      state: 'held_no_result',
    });
    const again = (await ask(s)).publicRequest;
    expect(again?.state).toBe('waiting_scan');
    expect(await runScan(s, again!.gate_scan_id!)).toMatchObject({
      files_scanned: 12,
      backlog_files: 19,
    });
    const last = await recheckPublicRequest(s.platform, env.db, s.project.id);
    expect(last).toMatchObject({ state: 'waiting_scan', held_reason: 'backlog' });
    expect((await ztRow(s)).desired_protected).toBe(true);

    expect(await runScan(s, last!.gate_scan_id!)).toMatchObject({
      files_scanned: 19,
      backlog_files: 0,
    });
    expect((await recheckPublicRequest(s.platform, env.db, s.project.id))?.state).toBe('passed');
    expect((await ztRow(s)).desired_protected).toBe(false);
  });
});
