import { asc, eq } from 'drizzle-orm';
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
  projects,
  securityFindingEvents,
  securityFindings,
  securityNotifications,
  securityScans,
  users,
} from '../../src/schema.ts';
import {
  forgetModelCalls,
  readModelCallFailure,
  recordModelCallFailure,
} from '../../src/security/call-ledger.ts';
import { securityScanInputPrefix, securityScanProjectPrefix } from '../../src/security/enqueue.ts';
import { ingestSecurityScanResult } from '../../src/security/ingest.ts';
import { prepareSecurityScanInput } from '../../src/security/input/prepare.ts';
import { securityCoverageLabel } from '../../src/security/input/tier.ts';
import { securityRawOutputPrefix } from '../../src/security/maintenance.ts';
import { runSecurityNotifications } from '../../src/security/notifications.ts';
import { readSecurityPolicyLenient } from '../../src/security/policy.ts';
import { reapExpiredSecurityScans } from '../../src/security/queue.ts';
import { readOperatorSecurityScan } from '../../src/security/scan-detail.ts';
import { runSecurityScanQueue, securityScanQueueStore } from '../../src/security/scheduler.ts';
import type { SchedulerStorage } from '../../src/security/scheduler.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  findingRecord,
  insertRunningScan,
  insertSecurityFinding,
  insertSecurityScan,
  saveSecurityPolicy,
  scanResult,
  securityBindings,
} from './security-fixtures.ts';
import {
  appModules,
  manyFileModules,
  manyFilePaths,
  stageDeploymentInput,
} from './security-input-fixtures.ts';

let env: TestEnv;
let onEnv: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  onEnv = securityBindings(env, {
    scheduler: {
      fetch: async () => Response.json({ ok: true }),
      forgetModelCalls: async () => 0,
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const CF = '@cf/zai-org/glm-5.3';

async function setup() {
  const user = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
  return createTestProject(env.db, user.id);
}

/** A live deployment admitted at `admittedAt` (default: now). */
async function deploy(projectId: string, admittedAt?: string) {
  const deployment = await createTestDeployment(env.db, projectId, 'live', undefined, undefined, {
    commit: 'abc123',
  });
  await env.db
    .update(deployments)
    .set({
      manifest: JSON.stringify({ type: 'void', workerMain: 'index.js' }),
      ...(admittedAt ? { created_at: admittedAt.replace('T', ' ').replace('Z', '') } : {}),
    })
    .where(eq(deployments.id, deployment.id));
  return deployment;
}

function runningScan(
  id: string,
  projectId: string,
  deploymentId: string,
  overrides: Partial<typeof securityScans.$inferInsert> = {},
) {
  return insertRunningScan(env, id, projectId, deploymentId, {
    model_requested: CF,
    model_used: CF,
    model_calls: 3,
    ...overrides,
  });
}

async function scan(id: string) {
  const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, id));
  return row;
}

async function findingsOf(projectId: string) {
  return env.db
    .select()
    .from(securityFindings)
    .where(eq(securityFindings.project_id, projectId))
    .orderBy(asc(securityFindings.number));
}

async function eventsOf(findingId: string) {
  return (
    await env.db
      .select({ action: securityFindingEvents.action })
      .from(securityFindingEvents)
      .where(eq(securityFindingEvents.finding_id, findingId))
      .orderBy(asc(securityFindingEvents.created_at))
  ).map((event) => event.action);
}

function ingest(scanId: string, report: ReturnType<typeof scanResult>, attempt = 1) {
  return ingestSecurityScanResult(onEnv, env.db, scanId, attempt, report);
}

describe('scan result ingest', () => {
  it.each([
    ['spend', 'spend_cap'],
    ['spend-then-upstream', 'spend_cap'],
    ['tokens', 'token_cap'],
    ['previous-attempt', 'token_cap'],
    ['unavailable', 'token_cap'],
  ] as const)(
    'labels a token stop from the current attempt ledger (%s)',
    async (latest, expected) => {
      const p = await setup();
      const deployment = await deploy(p.id);
      const id = 'ss_ledger';
      await runningScan(id, p.id, deployment.id, { attempt: 2 });
      const { storage } = memoryDurableStorage();
      const spend = { reason: 'spend', httpStatus: 429, at: 100 } as const;
      await recordModelCallFailure(storage, id, 1, spend);
      if (latest !== 'previous-attempt') {
        await recordModelCallFailure(storage, id, 2, spend);
      }
      if (latest === 'tokens') {
        await recordModelCallFailure(storage, id, 2, { ...spend, reason: 'tokens', at: 200 });
      }
      if (latest === 'spend-then-upstream') {
        // Another call fails after the refusal; the stop must still decide the result.
        await recordModelCallFailure(storage, id, 2, {
          reason: 'upstream',
          httpStatus: 503,
          at: 200,
        });
      }
      const keepsFindings = latest === 'spend' || latest === 'spend-then-upstream';
      const operations: Array<string> = [];
      onEnv = securityBindings(env, {
        scheduler: {
          modelCallFailure: async (scanId: string, attempt: number) => {
            operations.push('read:' + attempt);
            if (latest === 'unavailable') {
              throw new Error('fixture ledger unavailable');
            }
            return readModelCallFailure(storage, scanId, attempt);
          },
          forgetModelCalls: async (scanId: string, attempt: number) => {
            if (keepsFindings) {
              expect((await scan(id)).status_reason).toBe('spend_cap');
            }
            operations.push('forget:' + attempt);
            return forgetModelCalls(storage, scanId, attempt);
          },
        },
      });
      await expect(
        ingest(
          id,
          scanResult(id, keepsFindings ? [findingRecord()] : [], {
            attempt: 2,
            status: 'incomplete',
            reason: 'token_cap',
          }),
          2,
        ),
      ).resolves.toMatchObject({ kind: 'stored', status: 'incomplete' });
      expect(await scan(id)).toMatchObject({
        status: 'incomplete',
        status_reason: expected,
        attempt: 2,
      });
      if (keepsFindings) {
        expect(await findingsOf(p.id)).toMatchObject([{ verdict: 'confirmed' }]);
      }
      expect(operations).toEqual(['read:2', 'forget:2']);
      expect(await readModelCallFailure(storage, id, 2)).toBeNull();
      expect(await readModelCallFailure(storage, id, 1)).toMatchObject({ reason: 'spend' });
    },
  );

  it('drives a queued scan through claim, input and result to stored findings', async () => {
    await saveSecurityPolicy(env);
    const project = await setup();
    const deployment = await deploy(project.id);
    const prefix = await stageDeploymentInput(
      env,
      project.id,
      deployment.id,
      appModules('const q = db.prepare(`... ${id}`);'),
    );
    await env.db.insert(securityScans).values({
      id: 'scan_exit',
      project_id: project.id,
      deployment_id: deployment.id,
      status: 'queued',
      trigger: 'deploy',
      input_prefix: prefix,
      first_queued_at: new Date().toISOString(),
      queued_at: new Date().toISOString(),
    });
    const storage = new Map<string, unknown>();
    const starts: Array<string> = [];
    await runSecurityScanQueue({
      now: () => Date.now(),
      storage: {
        get: async (key: string) => storage.get(key),
        put: async (key: string, value: unknown) => void storage.set(key, value),
        delete: async (key: string) => storage.delete(key),
        list: async () => new Map(),
        getAlarm: async () => null,
        setAlarm: async () => {},
      } as unknown as SchedulerStorage,
      readPolicy: () => readSecurityPolicyLenient(env.db),
      store: securityScanQueueStore(env.db),
      controller: {
        start: async (request) => {
          starts.push(request.scanId);
          return { ok: true };
        },
        cancel: async () => {},
      },
    });
    expect(starts).toEqual(['scan_exit']);
    expect(await scan('scan_exit')).toMatchObject({ status: 'running' });

    expect(await prepareSecurityScanInput(onEnv, env.db, 'scan_exit', 1)).not.toBeNull();
    const report = scanResult('scan_exit', [findingRecord()]);
    expect(await ingest('scan_exit', report)).toMatchObject({
      ok: true,
      kind: 'stored',
      status: 'succeeded',
    });
    const [row] = await findingsOf(project.id);
    expect(row).toMatchObject({ number: 1, verdict: 'confirmed', severity: 'high', state: 'open' });
    expect(await scan('scan_exit')).toMatchObject({ status: 'succeeded', reserved_nano_usd: 0 });
    expect(await env.db.select().from(securityNotifications)).toMatchObject([
      { kind: 'findings', scan_ids: ['scan_exit'] },
    ]);
    // A second delivery of the same result is fenced off (I4).
    expect(await ingest('scan_exit', report)).toEqual({ ok: false });
  });

  it('refuses a write from a reaped or older attempt (I4)', async () => {
    const project = await setup();
    const deployment = await deploy(project.id);
    await runningScan('scan_late', project.id, deployment.id, {
      lease_until: new Date(Date.now() - 1000).toISOString(),
    });
    // Past the lease, even before the reaper runs.
    expect(await ingest('scan_late', scanResult('scan_late', [findingRecord()]))).toEqual({
      ok: false,
    });
    await reapExpiredSecurityScans(env.db, Date.now());
    expect(await ingest('scan_late', scanResult('scan_late', [findingRecord()]))).toEqual({
      ok: false,
    });
    expect(await scan('scan_late')).toMatchObject({ status: 'timed_out' });
    expect(await findingsOf(project.id)).toEqual([]);
    await runningScan('scan_two', project.id, deployment.id, { attempt: 2 });
    expect(await ingest('scan_two', scanResult('scan_two', [findingRecord()]), 1)).toEqual({
      ok: false,
    });
  });

  it('a scan never closes a finding or changes a human choice (I5)', async () => {
    const project = await setup();
    const deployment = await deploy(project.id, '2026-11-18T13:00:00.000Z');
    const other = { fingerprint: 'ssrf', category: 'ssrf', file: 'src/fetch.ts' };
    await runningScan('scan_1', project.id, deployment.id);
    await ingest('scan_1', scanResult('scan_1', [findingRecord(), findingRecord(other)]));
    const [sqli, ssrf] = await findingsOf(project.id);
    await env.db
      .update(securityFindings)
      .set({
        state: 'resolved',
        resolution: 'false_positive',
        resolved_at: '2026-11-18T12:00:00.000Z',
        resolved_severity: 'high',
        resolved_sink_hash: sqli.sink_content_hash,
      })
      .where(eq(securityFindings.id, sqli.id));
    await env.db
      .update(securityFindings)
      .set({ severity_override: 'low' })
      .where(eq(securityFindings.id, ssrf.id));

    // A later scan reports both, the second one as critical; and then one that finds nothing.
    await runningScan('scan_2', project.id, deployment.id);
    const raised = await ingest(
      'scan_2',
      scanResult('scan_2', [findingRecord(), findingRecord({ ...other, severity: 'critical' })]),
    );
    expect(raised).toMatchObject({ ok: true, news: [], reopened: [] });
    await runningScan('scan_3', project.id, deployment.id);
    await ingest('scan_3', scanResult('scan_3', []));

    const [fp, kept] = await findingsOf(project.id);
    expect(fp).toMatchObject({ state: 'resolved', resolution: 'false_positive' });
    expect(await eventsOf(fp.id)).toEqual(['created', 'seen_again']);
    expect(kept).toMatchObject({ state: 'open', severity: 'critical', severity_override: 'low' });
  });

  it('a stale scan cannot reopen a fixed finding; a scan of a newer deploy reopens it', async () => {
    const project = await setup();
    const first = await deploy(project.id, '2026-11-18T13:00:00.000Z');
    await runningScan('scan_1', project.id, first.id);
    await ingest('scan_1', scanResult('scan_1', [findingRecord()]));
    const [created] = await findingsOf(project.id);
    await env.db
      .update(securityFindings)
      .set({
        state: 'resolved',
        resolution: 'fixed',
        resolved_at: '2026-11-18T14:05:00.000Z',
        resolved_severity: 'high',
        resolved_sink_hash: created.sink_content_hash,
      })
      .where(eq(securityFindings.id, created.id));
    const older = await deploy(project.id, '2026-11-18T14:00:00.000Z');
    await runningScan('scan_stale', project.id, older.id);
    await ingest('scan_stale', scanResult('scan_stale', [findingRecord()]));
    expect((await findingsOf(project.id))[0]).toMatchObject({ state: 'resolved' });

    const newer = await deploy(project.id, '2026-11-18T14:10:00.000Z');
    await runningScan('scan_new', project.id, newer.id);
    await ingest('scan_new', scanResult('scan_new', [findingRecord()]));
    const [row] = await findingsOf(project.id);
    expect(row).toMatchObject({ state: 'open', resolution: null, reopen_count: 1 });
    expect(await eventsOf(row.id)).toEqual(['created', 'seen_again_stale', 'reopened']);
  });

  it('refused, timed out, failed and incomplete scans are never clean (I10)', async () => {
    const project = await setup();
    const cases = [
      [{ status: 'refused', refusal_category: 'cyber' }, 'refused', null],
      [{ status: 'failed', reason: 'bad_output', error_class: 'shape' }, 'failed', 'bad_output'],
      [{ status: 'timed_out', reason: 'wall_clock' }, 'timed_out', 'wall_clock'],
    ] as const;
    for (const [index, [overrides, status, reason]] of cases.entries()) {
      const deployment = await deploy(project.id);
      const id = `scan_fail_${index}`;
      await runningScan(id, project.id, deployment.id);
      await ingest(id, scanResult(id, [findingRecord()], overrides));
      expect(await scan(id)).toMatchObject({ status, status_reason: reason });
    }
    expect(await findingsOf(project.id)).toEqual([]);

    // An incomplete scan keeps only its validated confirmed records.
    const deployment = await deploy(project.id);
    await runningScan('scan_inc', project.id, deployment.id);
    const lead = findingRecord({
      fingerprint: 'lead',
      verdict: 'needs_validation',
      severity: null,
    });
    expect(
      await ingest(
        'scan_inc',
        scanResult('scan_inc', [findingRecord(), lead], {
          status: 'incomplete',
          reason: 'token_cap',
        }),
      ),
    ).toMatchObject({ ok: true, status: 'incomplete' });
    expect((await findingsOf(project.id)).map((row) => row.verdict)).toEqual(['confirmed']);
    expect(await scan('scan_inc')).toMatchObject({ status: 'incomplete', ledger_summary: null });
  });

  it('keeps the runner sessions for the scan detail; an older runner has no detail', async () => {
    const project = await setup();
    const deployment = await deploy(project.id);
    await runningScan('scan_sessions', project.id, deployment.id);
    const sessions = [
      { phase: 'hunt', index: 0, outcome: 'submitted', detail: null, turns: 8, model_calls: 8 },
      {
        phase: 'verify',
        index: 1,
        outcome: 'bad_output',
        detail: 'nothing_read',
        turns: 1,
        model_calls: 1,
      },
    ];
    await ingest(
      'scan_sessions',
      scanResult('scan_sessions', [findingRecord()], {
        status: 'incomplete',
        reason: 'run_incomplete',
        sessions,
        model_calls: 9,
      }),
    );
    const detail = await readOperatorSecurityScan(onEnv, env.db, 'scan_sessions');
    expect(detail?.scan).toMatchObject({ status: 'incomplete', statusReason: 'run_incomplete' });
    expect(detail?.runner).toMatchObject({ modelCalls: 9, engineVersion: 'runner/1 void-loop/1' });
    expect(detail?.runner?.sessions.map((session) => [session.outcome, session.detail])).toEqual([
      ['submitted', null],
      ['bad_output', 'nothing_read'],
    ]);

    // A runner from before session details, and a status the controller set (no sessions).
    await runningScan('scan_old', project.id, (await deploy(project.id)).id);
    const old = sessions.map(({ detail: _detail, ...session }) => session);
    await ingest('scan_old', scanResult('scan_old', [], { sessions: old }));
    expect(
      (await readOperatorSecurityScan(onEnv, env.db, 'scan_old'))?.runner?.sessions.map(
        (session) => session.detail,
      ),
    ).toEqual([null, null]);
    await runningScan('scan_ctl', project.id, (await deploy(project.id)).id);
    await ingestSecurityScanResult(onEnv, env.db, 'scan_ctl', 1, {
      status: {
        status: 'timed_out',
        reason: 'hard_cap',
        container_start: { ms: 97_250, starts: 1 },
      },
      findings: null,
    });
    const ctl = await readOperatorSecurityScan(onEnv, env.db, 'scan_ctl');
    expect(ctl?.runner).toBeNull();
    // #966: the container start the controller reported.
    expect(ctl?.containerStart).toEqual({ ms: 97_250, starts: 1 });
    expect(detail?.containerStart).toBeNull();
  });

  it('logs the container start of an attempt that is retried (#966)', async () => {
    const project = await setup();
    await runningScan('scan_retry', project.id, (await deploy(project.id)).id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await ingestSecurityScanResult(onEnv, env.db, 'scan_retry', 1, {
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'container_start_timeout',
        container_start: { ms: 120_000, starts: 1 },
      },
      findings: null,
    });
    expect(result).toEqual({ ok: true, kind: 'retried' });
    expect(warn).toHaveBeenCalledWith('[security-scan] scan attempt failed; retrying once', {
      scanId: 'scan_retry',
      attempt: 1,
      errorClass: 'container_start_timeout',
      containerStart: { ms: 120_000, starts: 1 },
    });
    expect(await scan('scan_retry')).toMatchObject({ status: 'queued' });
  });
});

describe('a large first scan in parts', () => {
  // The deploy config goes first, then the 60 project files.
  const paths = ['_deploy/bindings.json', ...manyFilePaths(60)];

  /** A live 60-file app; each scan reads the snapshot the first one made. */
  async function largeApp(admittedAt?: string) {
    const project = await setup();
    const deployment = await deploy(project.id, admittedAt);
    const prefix = await stageDeploymentInput(env, project.id, deployment.id, manyFileModules(60));
    const r2 = env.STATIC_ASSETS_R2;
    const step = async (
      id: string,
      status: Record<string, unknown> = {},
      overrides: Partial<typeof securityScans.$inferInsert> = {},
      records: Array<Record<string, unknown>> = [],
    ) => {
      const first = (await scan(id)) === undefined && id.endsWith('1');
      await runningScan(id, project.id, deployment.id, {
        ...(first
          ? { input_prefix: prefix }
          : { input_r2_key: securityScanInputPrefix(project.id, deployment.id) }),
        ...overrides,
      });
      expect(await prepareSecurityScanInput(onEnv, env.db, id, 1)).not.toBeNull();
      await ingest(id, scanResult(id, records, status));
      return scan(id);
    };
    const backlogKey = `${securityScanProjectPrefix(project.id)}backlog.json`;
    const scope = async (id: string) =>
      JSON.parse(
        await (await r2.get(`${securityRawOutputPrefix(project.id, id)}scope.json`))!.text(),
      ) as { full: boolean; paths: Array<string> };
    return { project, deployment, step, backlogKey, scope, r2 };
  }

  it('builds its base one batch a scan and proves a fix only once nothing is left', async () => {
    const app = await largeApp('2026-11-18T13:00:00.000Z');
    const open = await insertSecurityFinding(env, app.project.id, { file: 'src/f040.ts' });
    const fixed = await insertSecurityFinding(env, app.project.id, {
      file: 'src/f010.ts',
      state: 'resolved',
      resolution: 'fixed',
      resolved_at: '2026-11-18T12:00:00.000Z',
    });
    expect(await app.step('ss_1')).toMatchObject({
      status: 'succeeded',
      tier: 'full',
      coverage: 'partial',
      files_scanned: 25,
      backlog_files: 36,
      coverage_notes: expect.arrayContaining(['first-scan', 'in-parts']),
    });
    expect(await app.scope('ss_1')).toMatchObject({ full: false, paths: paths.slice(0, 25) });
    const promoted = await app.r2.get(app.backlogKey);
    expect(JSON.parse(await promoted!.text())).toEqual({
      version: 1,
      scan_id: 'ss_1',
      paths: paths.slice(25),
    });
    const finding = async (id: string) =>
      (await findingsOf(app.project.id)).find((row) => row.id === id);
    // The finding's file waits in the backlog: not looked at, so not "not seen".
    expect(await finding(open)).toMatchObject({ not_seen_in_latest: false });
    expect(await finding(fixed)).toMatchObject({ fix_checked_scan_id: null });

    expect(await app.step('ss_2')).toMatchObject({
      tier: 'built_diff',
      files_scanned: 25,
      backlog_files: 11,
      coverage_notes: expect.arrayContaining(['in-parts']),
    });
    expect(await finding(open)).toMatchObject({ not_seen_in_latest: true });
    expect(await finding(fixed)).toMatchObject({ fix_checked_scan_id: null });
    expect(await app.step('ss_3')).toMatchObject({ files_scanned: 11, backlog_files: 0 });
    expect(await finding(fixed)).toMatchObject({ fix_checked_scan_id: 'ss_3' });
  });

  it('emails that a first scan in parts covered part of the project', async () => {
    await saveSecurityPolicy(env);
    const app = await largeApp();
    const [owner] = await env.db
      .select({ id: projects.user_id })
      .from(projects)
      .where(eq(projects.id, app.project.id));
    await env.db.update(users).set({ email: 'owner@example.com' }).where(eq(users.id, owner.id));
    const record = findingRecord({ file: 'src/f003.ts', sink_path: 'src/f003.ts' });
    await app.step('ss_1', {}, {}, [record]);
    const send = vi.fn(async (_message: { text: string }) => {});
    await runSecurityNotifications(env.db, {
      ...env,
      EMAIL_FROM: 'Void <security@example.com>',
      EMAIL: { send } as unknown as SendEmail,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].text).toContain('Scanned     part of the project · full scan');
  });

  it("reads the base scan's own backlog; with a stale or no project copy it starts again in parts", async () => {
    const app = await largeApp();
    await app.step('ss_1');
    await app.r2.delete(app.backlogKey);
    expect(await app.step('ss_2')).toMatchObject({
      tier: 'built_diff',
      files_scanned: 25,
      backlog_files: 11,
    });
    // A project copy another scan wrote (a promote was lost) is not the base backlog, even
    // with as many files: start again.
    await app.r2.put(
      app.backlogKey,
      JSON.stringify({ version: 1, scan_id: 'ss_1', paths: paths.slice(0, 11) }),
    );
    await app.r2.delete(`${securityRawOutputPrefix(app.project.id, 'ss_2')}backlog.json`);
    expect(await app.step('ss_3')).toMatchObject({
      tier: 'full',
      files_scanned: 25,
      backlog_files: 36,
      coverage_notes: expect.arrayContaining(['no-usable-base', 'in-parts']),
    });
    // A copy from before scan ids counts when it holds as many files as the base recorded.
    const kept = await (await app.r2.get(
      `${securityRawOutputPrefix(app.project.id, 'ss_3')}backlog.json`,
    ))!.text();
    await app.r2.put(app.backlogKey, JSON.stringify({ version: 1, paths: JSON.parse(kept).paths }));
    await app.r2.delete(`${securityRawOutputPrefix(app.project.id, 'ss_3')}backlog.json`);
    expect(await app.step('ss_4')).toMatchObject({ tier: 'built_diff', files_scanned: 25 });
    // An older, shorter copy does not.
    await app.r2.put(app.backlogKey, JSON.stringify({ version: 1, paths: [] }));
    await app.r2.delete(`${securityRawOutputPrefix(app.project.id, 'ss_4')}backlog.json`);
    expect(await app.step('ss_5')).toMatchObject({
      tier: 'full',
      files_scanned: 25,
      backlog_files: 36,
      coverage_notes: expect.arrayContaining(['no-usable-base', 'in-parts']),
    });
    await app.r2.delete(app.backlogKey);
    await app.r2.delete(`${securityRawOutputPrefix(app.project.id, 'ss_5')}backlog.json`);
    expect(await app.step('ss_6')).toMatchObject({
      tier: 'full',
      files_scanned: 25,
      backlog_files: 36,
      coverage_notes: expect.arrayContaining(['no-usable-base', 'in-parts']),
    });
  });

  it("a rescan continues only the base scan's own backlog, never a stale copy", async () => {
    const app = await largeApp();
    await app.step('ss_1');
    expect(await app.step('ss_2')).toMatchObject({ files_scanned: 25, backlog_files: 11 });
    // The base's own copy is gone and the project copy is an older scan's list.
    await app.r2.put(
      app.backlogKey,
      JSON.stringify({ version: 1, scan_id: 'ss_1', paths: paths.slice(0, 11) }),
    );
    await app.r2.delete(`${securityRawOutputPrefix(app.project.id, 'ss_2')}backlog.json`);
    const whole = await app.step('ss_3', {}, { trigger: 'rescan' });
    expect(whole.coverage_notes).not.toContain('in-parts');
    expect((await app.scope('ss_3')).full).toBe(true);
  });

  it('halves the batch after scans that ran out of turns; an older full scan is no miss', async () => {
    const app = await largeApp();
    await insertSecurityScan(env, app.project.id, app.deployment.id, {
      status: 'incomplete',
      tier: 'full',
      coverage_notes: ['first-scan'],
      finished_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const ranOut = { status: 'incomplete', reason: 'run_incomplete' };
    expect(await app.step('ss_1', ranOut)).toMatchObject({
      status: 'incomplete',
      files_scanned: 25,
    });
    expect(await app.step('ss_2', { status: 'timed_out', reason: 'wall_clock' })).toMatchObject({
      tier: 'full',
      files_scanned: 12,
    });
    // A local check or a skipped scan does not break the run.
    await insertSecurityScan(env, app.project.id, null, { trigger: 'local', status: 'succeeded' });
    await insertSecurityScan(env, app.project.id, app.deployment.id, { status: 'skipped' });
    expect(await app.step('ss_3')).toMatchObject({
      status: 'succeeded',
      files_scanned: 6,
      backlog_files: 55,
    });
    expect(await app.step('ss_4')).toMatchObject({ tier: 'built_diff', files_scanned: 25 });
  });

  it('a sweep of an app still in parts keeps a backlog, even when it claims complete', async () => {
    const app = await largeApp();
    await app.step('ss_1');
    // A sweep reads the whole app but keeps the backlog, and does not count it as looked at.
    // (A rescan takes the next batch instead: see below.)
    const row = await app.step('ss_2', {}, { trigger: 'sweep' });
    expect(row).toMatchObject({ status: 'succeeded', tier: 'full', backlog_files: 36 });
    expect(row.coverage_notes).not.toContain('in-parts');
    const scope = await app.scope('ss_2');
    expect(scope.full).toBe(true);
    expect(scope.paths.sort()).toEqual(paths.slice(0, 25).sort());
  });

  const label = (row: typeof securityScans.$inferSelect) =>
    securityCoverageLabel({
      tier: row.tier,
      coverage: row.coverage,
      coverageNotes: row.coverage_notes,
      filesScanned: row.files_scanned,
      backlogFiles: row.backlog_files,
    });

  it('a rescan reviews one batch until the app has no backlog left, then the whole app', async () => {
    const app = await largeApp();
    // A rescan that runs out of turns is a miss in parts, so the next batch is halved.
    const ranOut = { status: 'incomplete', reason: 'run_incomplete' };
    const missed = await app.step('ss_1', ranOut, { trigger: 'rescan' });
    expect(missed).toMatchObject({ status: 'incomplete', tier: 'full', files_scanned: 25 });
    expect(label(missed)).toBe('full scan (rescan) · 25 files · partial (backlog 36 files)');
    expect(missed.coverage_notes).not.toContain('first-scan');
    // Its fallback (M26) is the same rescan: in parts while no scan has succeeded.
    const fallback = await app.step(
      'ss_2',
      {},
      { trigger: 'fallback', coverage_notes: ['rescan'] },
    );
    expect(fallback).toMatchObject({ status: 'succeeded', files_scanned: 12, backlog_files: 49 });
    expect(label(fallback)).toBe('full scan (rescan) · 12 files · partial (backlog 49 files)');
    expect(await app.scope('ss_2')).toMatchObject({ full: false, paths: paths.slice(0, 12) });
    const promoted = await app.r2.get(app.backlogKey);
    expect(JSON.parse(await promoted!.text())).toMatchObject({ scan_id: 'ss_2' });
    // The succeeded rescan is the base: the next deploy scan drains its backlog.
    expect(await app.step('ss_3')).toMatchObject({
      tier: 'built_diff',
      files_scanned: 25,
      backlog_files: 24,
    });
    // A rescan while the app is still in parts takes the next batch from its backlog only.
    const last = await app.step('ss_4', {}, { trigger: 'rescan' });
    expect(last).toMatchObject({ status: 'succeeded', files_scanned: 24, backlog_files: 0 });
    expect(label(last)).toBe('full scan (rescan) · 24 files');
    const scoped = await app.scope('ss_4');
    expect(scoped.full).toBe(false);
    expect(scoped.paths).not.toContain(paths[0]);
    // Nothing left: the next rescan reads the whole app.
    const whole = await app.step('ss_5', {}, { trigger: 'rescan' });
    expect(whole).toMatchObject({ status: 'succeeded', tier: 'full', backlog_files: 0 });
    expect(label(whole)).toBe('full scan (rescan)');
    expect((await app.scope('ss_5')).full).toBe(true);
  });

  it('a rescan with the client asset pass reads the whole app, even before a scan succeeded', async () => {
    const app = await largeApp();
    const ranOut = { status: 'incomplete', reason: 'run_incomplete' };
    const whole = await app.step('ss_1', ranOut, {
      trigger: 'rescan',
      coverage_notes: ['client-assets'],
    });
    expect(whole.coverage_notes).not.toContain('in-parts');
    expect((await app.scope('ss_1')).full).toBe(true);
  });

  it('a whole-app rescan or sweep that ran out of turns keeps the batch halving', async () => {
    const app = await largeApp();
    const ranOut = { status: 'incomplete', reason: 'run_incomplete' };
    const finishedAt = (id: string, minutesAgo: number) =>
      env.db
        .update(securityScans)
        .set({ finished_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() })
        .where(eq(securityScans.id, id));
    expect(await app.step('ss_1', ranOut)).toMatchObject({ files_scanned: 25 });
    await finishedAt('ss_1', 5);
    // Whole-app passes (from before rescans ran in parts) that ran out, between misses.
    // Five of them: passes it skips do not push the batch miss out of the window.
    for (const [trigger, status, note] of [
      ['rescan', 'incomplete', 'rescan'],
      ['sweep', 'timed_out', 'sweep'],
      ['fallback', 'incomplete', 'rescan'],
      ['rescan', 'timed_out', 'rescan'],
      ['sweep', 'incomplete', 'sweep'],
    ] as const) {
      const id = await insertSecurityScan(env, app.project.id, app.deployment.id, {
        trigger,
        status,
        tier: 'full',
        coverage_notes: [note],
      });
      await finishedAt(id, 4);
    }
    expect(await app.step('ss_2', ranOut)).toMatchObject({ files_scanned: 12 });
    expect(await app.step('ss_3', ranOut)).toMatchObject({ files_scanned: 6 });
    // Any other scan that is no miss still ends the run.
    await insertSecurityScan(env, app.project.id, app.deployment.id, {
      trigger: 'rescan',
      status: 'failed',
      tier: 'full',
      coverage_notes: ['rescan'],
      finished_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await app.step('ss_4', ranOut)).toMatchObject({ files_scanned: 25 });
  });
});
