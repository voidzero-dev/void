import { defaultSecurityPolicy } from '@void/platform/security-policy';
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
  operatorEvents,
  projects,
  projectSecuritySettings,
  projectZeroTrust,
  securityFindingEvents,
  securityFindings,
  securityPlatformSpend,
  securityPublicRequests,
  securityScanBypasses,
  securityScans,
} from '../../src/schema.ts';
import { enqueueSecurityScanInTx, finishSecurityScanEnqueue } from '../../src/security/enqueue.ts';
import { securityRawOutputPrefix } from '../../src/security/maintenance.ts';
import { securitySpendMonth } from '../../src/security/policy.ts';
import { cancelSecurityScanRows } from '../../src/security/queue.ts';
import { blobWorkerModule } from '../../src/worker-upload.ts';
import { operatorFetch } from './ai-logging-helpers.ts';
import {
  clearTables,
  createOperatorToken,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createInstallationTable,
  freshEntitlement,
  insertSecurityFinding,
  insertSecurityScan,
  liveProject,
  saveSecurityPolicy,
  securityBindings,
  securityOff,
  setProjectRule,
  setProjectType,
  storedLiveProject,
  storedSecurityPolicy,
} from './security-fixtures.ts';
import { askPublic, setupGate } from './security-gate-fixtures.ts';

let env: TestEnv;
let onEnv: TestEnv;
let token: string;
let adminId: string;

beforeAll(async () => {
  env = await setupEnv();
  await createInstallationTable(env);
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  onEnv = {
    // The scheduler Worker: cancel runs the same row update the real one does.
    ...securityBindings(env, {
      scheduler: {
        cancelScans: async (scanIds: Array<string>, reason: string) =>
          (await cancelSecurityScanRows(env.db, { scanIds }, reason)).length,
      },
    }),
    SITE_DOMAIN: 'apps.example.com',
    PLATFORM_INSTALLATION_ID: 'installation-test',
  };
  const admin = await createTestUser(
    env.db,
    'security-admin',
    'github',
    undefined,
    'free',
    'admin',
  );
  adminId = admin.id;
  token = await createOperatorToken(env.db, admin);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Replies are checked field by field below, so the body is read loosely.
// oxlint-disable-next-line typescript/no-explicit-any
type Json = any;

async function call(
  path: string,
  options: { body?: Record<string, unknown>; bindings?: TestEnv } = {},
): Promise<{ status: number; body: Json; headers: Headers }> {
  const response = await operatorFetch(options.bindings ?? onEnv, token, path, options.body);
  return { status: response.status, body: await response.json(), headers: response.headers };
}

describe('operator security routes', () => {
  it('counts a pick saved under a renamed model when previewing its block', async () => {
    await saveSecurityPolicy(env, { mode: 'all', entitlement: freshEntitlement() });
    const { project } = await liveProject(env);
    await env.db
      .insert(projectSecuritySettings)
      .values({ project_id: project.id, model: 'openai/gpt-6.1-sol' });
    const block = ['openai/gpt-6.2-sol'];
    const preview = await call('/security/policy', { body: { dryRun: true, block } });
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toContainEqual(
      expect.stringContaining('Block openai/gpt-6.2-sol: 1 project picked it.'),
    );
  });

  it('previews and applies input-token and spend limits by revision', async () => {
    await saveSecurityPolicy(env, {
      revision: 4,
      limits: { ...defaultSecurityPolicy().limits, maxInputTokens: 2_000_000 },
    });
    const setAmount = await call('/security/policy', {
      body: { expectedRevision: 4, limits: { maxScanUsd: 2.58 } },
    });
    expect(setAmount.status).toBe(200);
    expect(setAmount.body.policy.limits.maxScanUsd).toBe(2.58);
    const partial = await call('/security/policy', {
      body: { expectedRevision: 5, limits: { timeoutMinutes: 30 } },
    });
    expect(partial.status).toBe(200);
    const savedLimits = { maxInputTokens: 2_000_000, maxScanUsd: 2.58, timeoutMinutes: 30 };
    expect(partial.body.policy.limits).toMatchObject(savedLimits);
    const limits = { maxInputTokens: 10_000_000, maxScanUsd: null };
    const previewBody = { dryRun: true, limits };
    const preview = await call('/security/policy', { body: previewBody });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      expectedRevision: 6,
      policy: { limits },
      changes: {
        limits: [
          { key: 'maxInputTokens', from: 2_000_000, to: 10_000_000 },
          { key: 'maxScanUsd', from: 2.58, to: null },
        ],
      },
    });
    expect(preview.body.preview).toContainEqual(
      expect.stringContaining('maxScanUsd $2.58 → automatic'),
    );
    expect((await storedSecurityPolicy(env))?.limits).toMatchObject(savedLimits);
    const applyBody = { expectedRevision: preview.body.expectedRevision, limits };
    const applied = await call('/security/policy', { body: applyBody });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ ok: true, policy: { revision: 7, limits } });
    expect((await call('/security/policy', { body: applyBody })).status).toBe(409);
    const events = await env.db.select().from(operatorEvents);
    for (const amount of [2.58, null]) {
      expect(events.some(({ target }) => JSON.parse(target).limits?.maxScanUsd === amount)).toBe(
        true,
      );
    }
  });

  it('clamps a saved spend limit and preserves audits, the gate and monthly caps on edit', async () => {
    const budgets = {
      platformCapOn: true,
      platformMonthlyUsd: 55,
      projectCapsOn: true,
      projectDefaultMonthlyUsd: 24,
    };
    await saveSecurityPolicy(env, {
      mode: 'all',
      revision: 4,
      publicGate: true,
      entitlement: freshEntitlement(),
      budgets,
      limits: { ...defaultSecurityPolicy().limits, maxInputTokens: 2_000_000, maxScanUsd: 12.01 },
    });
    const limits = { concurrency: 3 };
    const preview = await call('/security/policy', { body: { dryRun: true, limits } });
    expect(preview.status).toBe(200);
    const applied = await call('/security/policy', {
      body: { expectedRevision: preview.body.expectedRevision, limits },
    });
    expect(applied.status).toBe(200);
    expect(await storedSecurityPolicy(env)).toMatchObject({
      mode: 'all',
      revision: 5,
      publicGate: true,
      budgets,
      limits: { concurrency: 3, maxInputTokens: 2_000_000, maxScanUsd: 12 },
    });
  });

  it('writes the budget by revision after a preview; writes answer 501 with the capability off', async () => {
    const limits = {
      ...defaultSecurityPolicy().limits,
      maxInputTokens: 2_000_000,
      maxScanUsd: 2.58,
    };
    await saveSecurityPolicy(env, { revision: 4, limits });
    const body = { expectedRevision: 4, platformMonthlyUsd: 250 };
    const preview = await call('/security/budget', { body: { ...body, dryRun: true } });
    expect(preview.body).toMatchObject({ dryRun: true, to: { platformMonthlyUsd: 250 } });
    expect((await call('/security/budget')).body.platform.capOn).toBe(false);
    expect(
      (await call('/security/budget', { body: { ...body, expectedRevision: 3 } })).status,
    ).toBe(409);
    const written = await call('/security/budget', { body });
    expect(written.body).toMatchObject({ ok: true, revision: 5 });
    expect((await storedSecurityPolicy(env))?.limits).toEqual(limits);
    expect((await call('/security/budget', { body, bindings: securityOff(env) })).status).toBe(501);
  });

  it('takes the month spend from the ledger, so a deleted project still counts', async () => {
    await saveSecurityPolicy(env);
    const owner = await createTestUser(env.db, 'owner-spend');
    const project = await createTestProject(env.db, owner.id, 'spend-gone');
    await insertSecurityScan(env, project.id, null, {
      trigger: 'local',
      metered_nano_usd: 120_000_000,
    });
    await env.db.insert(securityPlatformSpend).values({
      month: securitySpendMonth(Date.now()),
      spent_nano_usd: 290_000_000,
    });
    expect((await call('/security/scans')).body.month).toMatchObject({
      scans: 1,
      meteredUsd: 0.29,
    });
    // Its scan rows go with the project; what was spent stays.
    await env.db.delete(projects).where(eq(projects.id, project.id));
    expect((await call('/security/scans')).body.month).toMatchObject({
      scans: 0,
      meteredUsd: 0.29,
    });
  });

  it('shows one scan with its notes, runner sessions and input files', async () => {
    const { project, deployment } = await liveProject(env);
    const id = await insertSecurityScan(env, project.id, deployment.id, {
      status: 'incomplete',
      status_reason: 'run_incomplete',
      tier: 'full',
      coverage_notes: ['first-scan', 'no-source-maps'],
      files_scanned: 2,
      model_used: '@cf/test/model',
      engine: 'void_loop',
      model_calls: 9,
    });
    const prefix = securityRawOutputPrefix(project.id, id);
    await onEnv.STATIC_ASSETS_R2.put(
      `${prefix}status.json`,
      JSON.stringify({
        status: 'incomplete',
        reason: 'run_incomplete',
        engine_version: 'runner/1 void-loop/1',
        message: null,
        model_calls: 9,
        tokens_in: 900,
        tokens_out: 90,
        findings: { confirmed: 0, needs_validation: 0, rejected: 0 },
        sessions: [
          { phase: 'hunt', index: 0, outcome: 'submitted', detail: null, turns: 6, model_calls: 6 },
          // A label the runner never writes, and an entry that is not a session.
          {
            phase: 'verify',
            index: 1,
            outcome: 'bad_output',
            detail: 'x\ny',
            turns: 3,
            model_calls: 3,
          },
          { phase: 'other', index: 2, outcome: 'submitted' },
        ],
      }),
    );
    await onEnv.STATIC_ASSETS_R2.put(
      `${prefix}scope.json`,
      JSON.stringify({
        version: 1,
        full: true,
        paths: ['_worker/index.js', '_worker/assets/search-B1.js', '../x'],
        hashes: {},
      }),
    );
    const res = await call(`/security/scans/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.scan).toMatchObject({
      id,
      project: 'acme-web',
      status: 'incomplete',
      statusReason: 'run_incomplete',
      errorClass: null,
      coverageNotes: ['first-scan', 'no-source-maps'],
      modelCalls: 9,
    });
    expect(res.body.runner).toMatchObject({ engineVersion: 'runner/1 void-loop/1', tokensIn: 900 });
    expect(res.body.runner.sessions).toEqual([
      { phase: 'hunt', index: 0, outcome: 'submitted', detail: null, turns: 6, modelCalls: 6 },
      { phase: 'verify', index: 1, outcome: 'bad_output', detail: null, turns: 3, modelCalls: 3 },
    ]);
    expect(res.body.input).toEqual({
      full: true,
      files: ['_worker/assets/search-B1.js', '_worker/index.js'],
      total: 2,
    });

    // A scan with no raw output (swept, or never ran): the row only.
    const bare = await insertSecurityScan(env, project.id, deployment.id);
    expect((await call(`/security/scans/${bare}`)).body).toMatchObject({
      scan: { id: bare, coverageNotes: [] },
      runner: null,
      input: null,
    });
    expect((await call('/security/scans/ss_missing')).status).toBe(404);
  });

  it.each([
    { failing: 'status.json', part: 'runner' },
    { failing: 'scope.json', part: 'input' },
  ])('still shows a scan when its $failing read fails', async ({ failing, part }) => {
    const { project, deployment } = await liveProject(env);
    const id = await insertSecurityScan(env, project.id, deployment.id, {
      status: 'succeeded',
      tier: 'full',
      coverage_notes: ['no-source-maps'],
      model_calls: 4,
    });
    const prefix = securityRawOutputPrefix(project.id, id);
    const r2 = onEnv.STATIC_ASSETS_R2;
    await r2.put(
      `${prefix}status.json`,
      JSON.stringify({
        engine_version: 'runner/1',
        sessions: [
          { phase: 'hunt', index: 0, outcome: 'submitted', detail: null, turns: 2, model_calls: 2 },
        ],
      }),
    );
    await r2.put(
      `${prefix}scope.json`,
      JSON.stringify({ version: 1, full: true, paths: ['_worker/index.js'], hashes: {} }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bindings = {
      ...onEnv,
      STATIC_ASSETS_R2: {
        get: (key: string) =>
          key === `${prefix}${failing}` ? Promise.reject(new Error('R2 unavailable')) : r2.get(key),
      } as unknown as R2Bucket,
    };
    const res = await call(`/security/scans/${id}`, { bindings });
    expect(res.status).toBe(200);
    expect(res.body.scan).toMatchObject({
      id,
      status: 'succeeded',
      coverageNotes: ['no-source-maps'],
      modelCalls: 4,
    });
    expect(res.body.unreadable).toEqual([part]);
    expect(res.body[part]).toBeNull();
    if (part === 'runner') {
      expect(res.body.input).toEqual({ full: true, files: ['_worker/index.js'], total: 1 });
    } else {
      expect(res.body.runner).toMatchObject({ engineVersion: 'runner/1' });
    }
    expect(warn).toHaveBeenCalledWith(
      '[security-scan] raw output read failed',
      expect.objectContaining({ scanId: id, part, error: 'R2 unavailable' }),
    );
    // Both read: nothing is unreadable.
    expect((await call(`/security/scans/${id}`)).body.unreadable).toEqual([]);
  });

  it('names the Off mode in one sentence when it refuses a rescan', async () => {
    await saveSecurityPolicy(env, { mode: 'disabled' });
    const { project } = await liveProject(env);
    // The Always rule has no effect while the mode is Off.
    await setProjectRule(env, project.id, 'always');
    const res = await call(`/projects/${project.id}/security/scans`, { body: { dryRun: true } });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(
      'acme-web is not scanned: security audits are off on this platform.',
    );
  });

  it('switches to Selected projects only and rescans only a chosen project (R2)', async () => {
    await saveSecurityPolicy(env, { mode: 'all', revision: 3, entitlement: freshEntitlement() });
    const chosen = await storedLiveProject(env, 'chosen-app');
    const other = await storedLiveProject(env, 'other-app');
    const rule = await call(`/projects/${chosen.project.id}/security/policy`, {
      body: { override: 'always' },
    });
    expect(rule.status).toBe(200);
    const preview = await call('/security/policy', { body: { mode: 'selected', dryRun: true } });
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toContainEqual(
      'Change policy: All projects → Selected projects only',
    );
    expect(preview.body.preview).toContainEqual(
      expect.stringContaining('1 project without the Always rule is no longer scanned at deploy'),
    );
    const applied = await call('/security/policy', {
      body: { mode: 'selected', expectedRevision: preview.body.expectedRevision },
    });
    expect(applied.status).toBe(200);
    expect(applied.body.policy.mode).toBe('selected');

    const queued = await call(`/projects/${chosen.project.id}/security/scans`, { body: {} });
    expect(queued.status).toBe(202);
    expect(queued.body.scanId).toEqual(expect.any(String));
    const refused = await call(`/projects/${other.project.id}/security/scans`, {
      body: { dryRun: true },
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: 'security_not_in_scope',
      message: 'other-app is not scanned: the platform scans selected projects only.',
    });
  });

  it('refuses the Always rule and a rescan for a static or SPA site', async () => {
    await saveSecurityPolicy(env, {
      mode: 'selected',
      revision: 3,
      entitlement: freshEntitlement(),
    });
    const { project } = await storedLiveProject(env, 'docs-site');
    await setProjectType(env, project.id, 'spa');
    const reason = 'docs-site is not scanned: a static or SPA site has no source code to scan.';
    for (const body of [{ override: 'always' }, { override: 'always', dryRun: true }]) {
      const rule = await call(`/projects/${project.id}/security/policy`, { body });
      expect(rule).toMatchObject({
        status: 409,
        body: {
          error: 'security_not_in_scope',
          message:
            'docs-site is a static or SPA site with no source code to scan, so its rule cannot be Always.',
        },
      });
    }
    expect(
      await call(`/projects/${project.id}/security/policy`, { body: { override: 'never' } }),
    ).toMatchObject({ status: 200 });
    // An Always rule saved earlier does not make it scanned either.
    await setProjectRule(env, project.id, 'always');
    const rescan = await call(`/projects/${project.id}/security/scans`, { body: {} });
    expect(rescan).toMatchObject({
      status: 409,
      body: { error: 'security_not_in_scope', message: reason },
    });
    expect(await env.db.select().from(securityScans)).toEqual([]);
  });

  it('rescans a project chosen after it deployed under Selected projects only', async () => {
    await saveSecurityPolicy(env, {
      mode: 'selected',
      revision: 3,
      entitlement: freshEntitlement(),
    });
    const { project, deployment } = await liveProject(env, 'late-app');
    // The real deploy of the inherit project: no scan, but a copy of the code is kept.
    const deployScan = await env.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE`);
      return enqueueSecurityScanInTx(tx, onEnv, {
        projectId: project.id,
        deploymentId: deployment.id,
        trigger: 'deploy',
      });
    });
    await finishSecurityScanEnqueue(onEnv, env.db, deployScan, [
      blobWorkerModule('index.js', new Blob(['export default {}'])),
    ]);
    const rule = await call(`/projects/${project.id}/security/policy`, {
      body: { override: 'always' },
    });
    expect(rule.status).toBe(200);
    const queued = await call(`/projects/${project.id}/security/scans`, { body: {} });
    expect(queued.status).toBe(202);
    const [row] = await env.db
      .select()
      .from(securityScans)
      .where(eq(securityScans.id, queued.body.scanId));
    expect(row).toMatchObject({ status: 'queued', deployment_id: deployment.id });
  });

  it('previews mode changes to and from Selected projects only with the projects that move', async () => {
    await saveSecurityPolicy(env, {
      mode: 'disabled',
      revision: 3,
      entitlement: freshEntitlement(),
    });
    for (const slug of ['one-app', 'two-app']) {
      const { project } = await liveProject(env, slug);
      await setProjectRule(env, project.id, 'always');
    }
    await liveProject(env, 'inherit-app');
    const skipped = await liveProject(env, 'never-app');
    await setProjectRule(env, skipped.project.id, 'never');
    const preview = async (mode: string) => {
      const { body } = await call('/security/policy', { body: { mode, dryRun: true } });
      const lines: Array<string> = body.preview;
      return lines;
    };
    expect(await preview('selected')).toEqual(
      expect.arrayContaining([
        'Change policy: Off → Selected projects only',
        '  2 projects will be scanned at their next deploy.',
        '  The first scan of each project reviews the whole app, in parts of up to 25 files if it is large (no earlier scan to compare to).',
      ]),
    );

    // Between on modes: `never` stays out, so only the inherit project moves.
    await saveSecurityPolicy(env, {
      mode: 'selected',
      revision: 4,
      entitlement: freshEntitlement(),
    });
    expect(await preview('all')).toEqual([
      'Change policy: Selected projects only → All projects',
      '  1 more project will be scanned at their next deploy.',
    ]);
    await saveSecurityPolicy(env, {
      mode: 'all',
      revision: 5,
      entitlement: freshEntitlement(),
      publicGate: true,
    });
    expect(await preview('selected')).toEqual([
      'Change policy: All projects → Selected projects only',
      '  1 project without the Always rule is no longer scanned at deploy; its queued scans end when they would start.',
      '  The scan before going public still runs for any project.',
    ]);
  });

  it('cancels queued scans when Selected projects only turns Off', async () => {
    await saveSecurityPolicy(env, { mode: 'selected', revision: 2 });
    const { project, deployment } = await liveProject(env);
    await setProjectRule(env, project.id, 'always');
    const scanId = await insertSecurityScan(env, project.id, deployment.id, {
      status: 'queued',
      finished_at: null,
      first_queued_at: new Date().toISOString(),
    });
    const preview = await call('/security/policy', { body: { mode: 'disabled', dryRun: true } });
    expect(preview.body.preview).toContainEqual('  1 queued scan is canceled.');
    const applied = await call('/security/policy', {
      body: { mode: 'disabled', expectedRevision: preview.body.expectedRevision },
    });
    expect(applied.status).toBe(200);
    const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, scanId));
    expect(row).toMatchObject({ status: 'canceled', status_reason: 'policy_off' });
  });

  it('resolves and reopens a finding as the installation admin, with a preview first', async () => {
    await saveSecurityPolicy(env);
    const { project } = await liveProject(env);
    await insertSecurityFinding(env, project.id, { number: 1 });
    const base = `/projects/${project.id}/security/findings/F-1`;
    const resolve = { reason: 'accepted_risk', comment: 'internal tool', expectedRevision: 1 };
    const preview = await call(`${base}/resolve`, { body: { ...resolve, dryRun: true } });
    expect(preview.body).toMatchObject({ dryRun: true, action: 'security.finding-resolve' });
    expect(await env.db.select().from(securityFindingEvents)).toHaveLength(0);

    const resolved = await call(`${base}/resolve`, { body: resolve });
    expect(resolved.body).toMatchObject({ state: 'resolved', revision: 2 });
    const reopened = await call(`${base}/reopen`, {
      body: { comment: 'owner changed their mind', expectedRevision: 2 },
    });
    expect(reopened.body).toMatchObject({ state: 'open', revision: 3 });
    const events = await env.db.select().from(securityFindingEvents);
    expect(events.map((event) => [event.action, event.actor_kind])).toEqual(
      expect.arrayContaining([
        ['resolved', 'installation_admin'],
        ['reopened', 'installation_admin'],
      ]),
    );
    expect(events.every((event) => event.actor_user_id === adminId)).toBe(true);
  });

  it('bypasses an open request with a reason, never while an urgent finding blocks it (I6)', async () => {
    const s = await setupGate(env);
    await askPublic(s);
    const path = `/projects/${s.project.id}/security/public-request/bypass`;

    // Held by an urgent finding: refused, nothing recorded.
    await insertSecurityScan(env, s.project.id, s.deployment.id);
    await insertSecurityFinding(env, s.project.id, { number: 7 });
    await env.db
      .update(securityPublicRequests)
      .set({ state: 'held_findings', blockers: 1, blocker_ids: ['F-7'] })
      .where(eq(securityPublicRequests.project_id, s.project.id));
    const refused = await call(path, { body: { reason: 'ship it' } });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('security_public_request_has_urgent_findings');
    expect(await env.db.select().from(securityScanBypasses)).toHaveLength(0);

    // The finding closed: the bypass goes through and is recorded.
    await env.db
      .update(securityPublicRequests)
      .set({ state: 'needs_deploy', blockers: 0, blocker_ids: [] })
      .where(eq(securityPublicRequests.project_id, s.project.id));
    await env.db.delete(securityFindings);
    const done = await call(path, { body: { reason: 'launch day' } });
    expect(done.body).toMatchObject({ ok: true, publicRequest: { state: 'bypassed' } });
    const [row] = await env.db
      .select()
      .from(projectZeroTrust)
      .where(eq(projectZeroTrust.project_id, s.project.id));
    expect(row?.desired_protected).toBe(false);
    expect(await env.db.select().from(securityScanBypasses)).toMatchObject([
      { actor_kind: 'installation_admin', reason: 'launch day' },
    ]);
  });
});
