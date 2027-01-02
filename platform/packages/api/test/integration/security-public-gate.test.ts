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
import { app } from '../../src/index.ts';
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
import { clearTables, createTestDeployment, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  freshEntitlement,
  insertRunningScan,
  insertSecurityScan,
  saveSecurityPolicy,
  scanResult,
  schedulerStub,
  securityBindings,
  securityOff,
  setProjectType,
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

  it("holds a request when this isolate doesn't have security audits on yet", async () => {
    const s = await setup();
    const zeroTrust = (init?: RequestInit) =>
      app.fetch(
        new Request(`https://api.test/projects/${s.project.id}/zero-trust`, {
          headers: { Authorization: `Bearer ${s.user.jwt}`, 'Content-Type': 'application/json' },
          ...init,
        }),
        { ...s.platform, PLATFORM_CAPABILITIES: securityOff(env).PLATFORM_CAPABILITIES },
      );
    const asked = await zeroTrust({ method: 'PUT', body: JSON.stringify({ protected: false }) });
    expect(asked.status).toBe(202);
    expect(await asked.json()).toMatchObject({ publicRequest: { state: 'needs_deploy' } });
    expect((await ztRow(s)).desired_protected).toBe(true);
    const shown = await zeroTrust();
    expect(await shown.json()).toMatchObject({ publicGate: true });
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

  it('a static or SPA site goes public with no scan: it has no source code', async () => {
    const s = await setup();
    await setProjectType(env, s.project.id, 'static');
    const asked = await ask(s);
    expect(asked.held).toBe(false);
    expect((await ztRow(s)).desired_protected).toBe(false);
    expect(await gateScans(s)).toEqual([]);
  });

  it('a static site that is deploying waits until the deploy settles', async () => {
    const s = await setup();
    await setProjectType(env, s.project.id, 'static');
    // The deploy may make it a Worker app: its route can switch before the type does.
    const next = await createTestDeployment(env.db, s.project.id, 'pending');
    await env.db.update(deployments).set({ status: 'cutover' }).where(eq(deployments.id, next.id));
    expect((await ask(s)).publicRequest).toMatchObject({
      state: 'waiting_scan',
      held_reason: 'deployment_moving',
    });
    expect((await ztRow(s)).desired_protected).toBe(true);
    // It went live as a static site again: the request passes with no scan.
    await env.db.update(deployments).set({ status: 'live' }).where(eq(deployments.id, next.id));
    expect((await recheckPublicRequest(s.platform, env.db, s.project.id))?.state).toBe('passed');
    expect(await gateScans(s)).toEqual([]);
  });

  it('a static site with admin approval waits for the approval only', async () => {
    const s = await setupGate(env, { zeroTrust: { publicApproval: 'admin' } });
    await setProjectType(env, s.project.id, 'spa');
    expect((await ask(s)).publicRequest).toMatchObject({
      state: 'waiting_approval',
      held_reason: 'approval',
    });
    expect(await gateScans(s)).toEqual([]);
    expect((await ztRow(s)).desired_protected).toBe(true);
  });

  it('an open request of a project that turned static passes at the next re-check', async () => {
    const s = await setup();
    expect((await ask(s)).publicRequest?.state).toBe('needs_deploy');
    await setProjectType(env, s.project.id, 'static');
    expect((await recheckPublicRequest(s.platform, env.db, s.project.id))?.state).toBe('passed');
    expect((await ztRow(s)).desired_protected).toBe(false);
    expect(await gateScans(s)).toEqual([]);
  });

  it('a Worker scan that ended input_missing still needs a deploy', async () => {
    const s = await setup();
    await env.db
      .update(deployments)
      .set({ bundle_stored: true })
      .where(eq(deployments.id, s.deployment.id));
    await endedScan(s, 'ss_missing', { failure_cause: 'project', status_reason: 'input_missing' });
    expect((await ask(s)).publicRequest?.state).toBe('needs_deploy');
    expect((await ask(s)).publicRequest?.state).toBe('needs_deploy');
    expect((await gateScans(s)).filter((scan) => scan.status === 'queued')).toEqual([]);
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
