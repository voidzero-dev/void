// Tier 2 custom reports end to end: the project routes, the admin queue, the
// Tier 2 lane of the InsightsScheduler, exports and retention (design doc 0107
// "Phase 8 as built"). Analytics Engine is a fetch fake; Postgres is real.
import { and, eq, sql } from 'drizzle-orm';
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
import { admitReport } from '../../src/analytics/custom-reports/admission.ts';
import {
  INSIGHTS_CAPS_SETTING,
  TIER_RUNS_PER_DAY,
} from '../../src/analytics/custom-reports/caps.ts';
import { nextRunAt, onSchedule } from '../../src/analytics/custom-reports/result.ts';
import { pruneCustomReports } from '../../src/analytics/custom-reports/runner.ts';
import {
  lockTier2Admission,
  pauseReport,
  resumeReport,
} from '../../src/analytics/custom-reports/store.ts';
import {
  INSIGHTS_CAPACITY_SETTING,
  defaultInsightsCapacity,
} from '../../src/analytics/insights/capacity.ts';
import type { InsightTier, InsightsCapacity } from '../../src/analytics/insights/capacity.ts';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  TICK_MS,
  newShard,
  plannedPeak,
} from '../../src/analytics/insights/plan.ts';
import { QUERY_TIMEOUT_MS, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsScheduler, InsightsState } from '../../src/analytics/insights/scheduler.ts';
import { BUDGET_STATE_KEY } from '../../src/cloudflare-read-budget-store.ts';
import { app } from '../../src/index.ts';
import { setPlatformSetting } from '../../src/platform-settings.ts';
import {
  customReportOwnerEvents,
  customReportRevisions,
  customReportRuns,
  customReports,
  operatorEvents,
  projectMembers,
  projects,
  users,
} from '../../src/schema.ts';
import {
  STATUS_SQL,
  adminFetch,
  fastSchedulerTimeout,
  memoryScheduler,
  schedulerNamespace,
  seedReport,
  seedRevision,
  seedRun,
} from './custom-reports-harness.ts';
import {
  captureQueries,
  clearTables,
  createTestProject,
  createTestUser,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { ReadBudgetDouble, TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A whole hour; the first tick after it runs at HOUR + 2 min for boundary HOUR. */
const HOUR = Date.UTC(2026, 11, 14, 10);
const NOW = HOUR - 10 * MINUTE_MS;

const COWORKER_SQL = `SELECT path, user_agent, count() AS hits FROM requests
WHERE host = 'docs.example.com' AND status = 200 AND content != 'asset'
GROUP BY path, user_agent ORDER BY hits DESC LIMIT 10000`;

// ---------------------------------------------------------------------------
// Analytics Engine fake: Tier 2 queries (aliases c1..cN) get `tier2`, every
// Insights query an empty answer.
// ---------------------------------------------------------------------------

type Fake = {
  tier2: Array<string>;
  insights: Array<string>;
  answer: (query: string) => Response;
};

function fakeAnalytics(
  answer: (query: string) => Response = (query) =>
    query.includes('_sample_interval ) AS c2 FROM')
      ? Response.json({ data: [{ c1: '1200', c2: '2400' }] })
      : Response.json({ data: [{ c1: '/docs', c2: 'GPTBot/1.0', c3: '12' }] }),
): Fake {
  const fake: Fake = { tier2: [], insights: [], answer };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith('/analytics_engine/sql')) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const query = String(init?.body);
    if (query.includes(' AS c1 ')) {
      fake.tier2.push(query);
      return fake.answer(query);
    }
    fake.insights.push(query);
    return Response.json({ data: [] });
  });
  return fake;
}

// ---------------------------------------------------------------------------
// The InsightsScheduler with in-memory storage, reachable from the routes.
// ---------------------------------------------------------------------------

type Harness = {
  scheduler: InsightsScheduler;
  storage: Map<string, unknown>;
  bindings: Record<string, unknown>;
  budget: ReadBudgetDouble;
  state: () => InsightsState;
  tick: (at: number) => Promise<void>;
  /** The Tier 2 poke a submit, approval or resume sends. */
  poke: () => Promise<Response>;
};

function backfilledState(shards = 1): InsightsState {
  const state = emptyInsightsState();
  const ranges =
    shards === 1
      ? [{ lo: null, hi: null }]
      : Array.from({ length: shards }, (_, index) => ({
          lo: index === 0 ? null : `proj_${String(index).padStart(3, '0')}`,
          hi: index === shards - 1 ? null : `proj_${String(index + 1).padStart(3, '0')}`,
        }));
  state.shards = ranges.map((range) => ({
    ...newShard(range),
    dailyThrough: Math.floor(HOUR / DAY_MS) * DAY_MS,
    coreThrough: HOUR - 5 * MINUTE_MS,
    settleThrough: HOUR - HOUR_MS,
    dimsThrough: HOUR - HOUR_MS,
  }));
  return state;
}

function harness(
  options: Readonly<{
    bindings?: Record<string, unknown>;
    capacity?: Partial<InsightsCapacity>;
    shards?: number;
  }> = {},
): Harness {
  const storage = new Map<string, unknown>([['insights:state', backfilledState(options.shards)]]);
  const budget = readBudgetNamespace();
  const bindings: Record<string, unknown> = {
    ...env,
    SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
    ...options.bindings,
  };
  if (options.capacity) {
    const selfHosted = Boolean(bindings.PLATFORM_INSTALLATION_ID);
    storage.set('insights:capacity', {
      ...defaultInsightsCapacity(selfHosted),
      ...options.capacity,
    });
  }
  const scheduler = memoryScheduler(bindings, storage);
  return {
    scheduler,
    storage,
    bindings,
    budget,
    state: () => storage.get('insights:state') as InsightsState,
    tick: async (at) => {
      vi.setSystemTime(at);
      await scheduler.alarm();
    },
    poke: () =>
      scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' })),
  };
}

// ---------------------------------------------------------------------------
// Requests.
// ---------------------------------------------------------------------------

type ReportRef = Readonly<{ id: string; projectId: string }>;

async function call(
  h: Pick<Harness, 'bindings'>,
  jwt: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  if (method === 'GET') {
    body = undefined;
  }
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    h.bindings,
  );
}

/** A request to `/projects/:project/reports/:report/<action>` (POST by default). */
async function act(
  h: Pick<Harness, 'bindings'>,
  jwt: string,
  report: ReportRef,
  action: string,
  method = 'POST',
  body?: unknown,
): Promise<Response> {
  const path = `/projects/${report.projectId}/reports/${report.id}`;
  return call(h, jwt, method, action === '' ? path : `${path}/${action}`, body);
}

async function owner(plan = 'pro', role: 'user' | 'admin' = 'user') {
  const user = await createTestUser(
    env.db,
    `owner-${crypto.randomUUID()}`,
    'github',
    undefined,
    plan,
    role,
  );
  const project = await createTestProject(env.db, user.id);
  return { user, project };
}

/** Per-plan limits, as a platform administrator saves them on the Plans page. */
async function setPlanCaps(caps: Record<string, Record<string, number | boolean | Array<string>>>) {
  await setPlatformSetting(env.db, INSIGHTS_CAPS_SETTING, caps);
}

async function createReport(
  h: Harness,
  jwt: string,
  projectId: string,
  body: Record<string, unknown> = { name: 'status', sql: STATUS_SQL },
): Promise<{ id: string; currentRevisionId: string; projectId: string }> {
  const response = await call(h, jwt, 'POST', `/projects/${projectId}/reports`, body);
  expect(response.status).toBe(201);
  const created = await response.json<{ report: { id: string; currentRevisionId: string } }>();
  return { ...created.report, projectId };
}

async function reportRow(id: string) {
  const [row] = await env.db.select().from(customReports).where(eq(customReports.id, id));
  return row;
}

async function runsOf(reportId: string) {
  return env.db
    .select()
    .from(customReportRuns)
    .where(eq(customReportRuns.report_id, reportId))
    .orderBy(customReportRuns.started_at, customReportRuns.id);
}

// ---------------------------------------------------------------------------

describe('custom reports: save → check → preview → submit → estimate → run → export', () => {
  it('runs the whole hosted flow and auto-approves within the caps', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');

    const check = await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/check`, {
      sql: 'SELECT path,\n  count( AS hits FROM requests',
    });
    expect(check.status).toBe(200);
    const checked = await check.json<{ ok: boolean; errors: Array<{ line: number }> }>();
    expect(checked.ok).toBe(false);
    expect(checked.errors[0]?.line).toBe(2);
    expect(fake.tier2).toEqual([]);

    const refused = await call(h, user.jwt, 'POST', `/projects/${project.id}/reports`, {
      name: 'bad',
      sql: 'SELECT blob1 FROM requests',
    });
    expect(refused.status).toBe(422);
    // A coded refusal that keeps every compile error with its position.
    const refusal = await refused.json<{
      error: string;
      message: string;
      errors: Array<unknown>;
    }>();
    expect(refusal.error).toBe('invalid_report_sql');
    expect(refusal.errors.length).toBeGreaterThan(0);
    expect(refusal.errors[0]).toMatchObject({ line: 1, column: expect.any(Number) });

    const report = await createReport(h, user.jwt, project.id, {
      name: 'agent-files',
      sql: COWORKER_SQL,
      tier: '1h',
      window: '7d',
    });
    expect((await reportRow(report.id)).state).toBe('draft');

    // Preview: one unit of the user window, at most 100 rows, the forced predicates first.
    const beforeBegin = h.budget.calls.begin;
    const preview = await act(h, user.jwt, report, 'preview', 'POST', { window: '1h' });
    expect(preview.status).toBe(200);
    const previewBody = await preview.json<{
      run: { kind: string; status: string };
      columns: Array<{ name: string }>;
      rows: Array<Array<unknown>>;
    }>();
    expect(previewBody.run).toMatchObject({ kind: 'preview', status: 'ok' });
    expect(previewBody.columns.map((column) => column.name)).toEqual([
      'path',
      'user_agent',
      'hits',
    ]);
    expect(previewBody.rows).toEqual([['/docs', 'GPTBot/1.0', 12]]);
    expect(h.budget.calls.begin).toBe(beforeBegin + 1);
    expect(fake.tier2[0]).toContain(`WHERE blob1 = '${project.id}' AND blob2 != 'browser'`);
    expect(fake.tier2[0]).toContain('LIMIT 100 FORMAT JSON');

    // Submit: no Analytics Engine call; the scheduler is poked.
    expect((await act(h, user.jwt, report, 'submit')).status).toBe(200);
    expect((await reportRow(report.id)).state).toBe('estimating');
    expect(fake.tier2).toHaveLength(1);
    expect(h.storage.get('insights:tier2-poke')).toBe(NOW);

    // The estimate runs as a scheduled Tier 2 job on the next tick, then auto-approves.
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(2);
    expect(fake.tier2[1]).toContain('count ( ) AS c1 , SUM ( _sample_interval ) AS c2');
    const active = await reportRow(report.id);
    expect(active).toMatchObject({
      state: 'active',
      approved_revision_id: report.currentRevisionId,
      tier: '1h',
      window_seconds: 7 * 86_400,
      row_cap: 10_000,
    });
    const [revision] = await env.db
      .select()
      .from(customReportRevisions)
      .where(eq(customReportRevisions.id, report.currentRevisionId));
    expect(revision.decision).toBe('auto');
    expect(revision.estimate).toMatchObject({
      storedRows: 1200,
      represented: 2400,
      runsPerDay: 24,
    });
    expect(h.state().lastTick?.tier2).toMatchObject({ estimates: 1, calls: 1 });

    // The first run is due at the next 5-minute boundary, with formula-like text in a string cell.
    expect(active.next_run_at).toBe('2026-12-14 10:05:00+00');
    fake.answer = () =>
      Response.json({
        data: [
          { c1: '=HYPERLINK("x")', c2: 'Bot, "quoted"', c3: '-5' },
          { c1: '/docs/a', c2: '@agent', c3: '7' },
        ],
      });
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(3);
    expect(fake.tier2[2]).toContain("timestamp < toDateTime ( '2026-12-14 10:05:00' )");
    expect(fake.tier2[2]).toContain('LIMIT 10000 FORMAT JSON');
    const scheduled = (await runsOf(report.id)).filter((run) => run.kind === 'scheduled');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({ status: 'ok', rows: 2, sensitive: true, estimated: true });
    // Then the report runs on its hashed slot, at least an hour later.
    const slot = (await reportRow(report.id)).next_run_at;
    expect(Date.parse(slot ?? '')).toBe(nextRunAt(report.id, '1h', HOUR + 60 * MINUTE_MS));

    const csv = await act(h, user.jwt, report, 'runs/latest?format=csv', 'GET');
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csv.headers.get('content-disposition')).toBe('attachment; filename="agent-files.csv"');
    expect(csv.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await csv.text()).toBe(
      [
        'path,user_agent,hits',
        `"'=HYPERLINK(""x"")","Bot, ""quoted""",-5`,
        `/docs/a,'@agent,7`,
        '',
      ].join('\r\n'),
    );
    const json = await act(h, user.jwt, report, 'runs/latest?format=json', 'GET');
    expect(json.headers.get('content-disposition')).toBe('attachment; filename="agent-files.json"');
    expect(json.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await json.json()).toMatchObject({
      report: { id: report.id, name: 'agent-files' },
      run: { truncated: false, estimated: true },
      rows: [
        ['=HYPERLINK("x")', 'Bot, "quoted"', -5],
        ['/docs/a', '@agent', 7],
      ],
    });

    // A new revision on the same tier keeps the schedule: approving again brings no run forward.
    await act(h, user.jwt, report, '', 'PATCH', {
      sql: 'SELECT method, count() AS hits FROM requests GROUP BY method',
    });
    expect((await act(h, user.jwt, report, 'submit')).status).toBe(200);
    await h.tick(HOUR + 12 * MINUTE_MS);
    expect(await reportRow(report.id)).toMatchObject({ state: 'active', next_run_at: slot });
  });

  it('a reader can view and export but not create, preview or submit', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const reader = await createTestUser(env.db, 'reader');
    await env.db
      .insert(projectMembers)
      .values({ project_id: project.id, user_id: reader.id, role: 'reader' });
    const report = await seedReport(env.db, project.id, { name: 'status' });
    await seedRun(env.db, report);
    expect((await call(h, reader.jwt, 'GET', `/projects/${project.id}/reports`)).status).toBe(200);
    expect((await act(h, reader.jwt, report, 'runs/latest?format=csv', 'GET')).status).toBe(200);
    for (const [method, path] of [
      ['POST', `/projects/${project.id}/reports`],
      ['POST', `/projects/${project.id}/reports/check`],
      ['POST', `/projects/${project.id}/reports/${report.id}/preview`],
      ['POST', `/projects/${project.id}/reports/${report.id}/submit`],
      ['POST', `/projects/${project.id}/reports/${report.id}/pause`],
      ['DELETE', `/projects/${project.id}/reports/${report.id}`],
    ] as const) {
      const response = await call(h, reader.jwt, method, path, { name: 'x', sql: STATUS_SQL });
      expect(response.status, `${method} ${path}`).toBe(403);
    }
    expect((await act(h, user.jwt, report, 'pause')).status).toBe(200);
  });
});

describe('scoping', () => {
  it('answers 404 for a report or run ID from another project or report', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const other = await createTestProject(env.db, user.id);
    const first = await seedReport(env.db, project.id, { name: 'first' });
    const second = await seedReport(env.db, project.id, { name: 'second' });
    const run = await seedRun(env.db, first);

    const foreign = [
      ['GET', `/projects/${other.id}/reports/${first.id}`],
      ['PATCH', `/projects/${other.id}/reports/${first.id}`],
      ['DELETE', `/projects/${other.id}/reports/${first.id}`],
      ['POST', `/projects/${other.id}/reports/${first.id}/preview`],
      ['POST', `/projects/${other.id}/reports/${first.id}/submit`],
      ['POST', `/projects/${other.id}/reports/${first.id}/pause`],
      ['POST', `/projects/${other.id}/reports/${first.id}/resume`],
      ['GET', `/projects/${other.id}/reports/${first.id}/runs`],
      ['GET', `/projects/${other.id}/reports/${first.id}/runs/latest`],
      ['GET', `/projects/${other.id}/reports/${first.id}/runs/${run}`],
      ['GET', `/projects/${project.id}/reports/${second.id}/runs/${run}`],
      ['GET', `/projects/${project.id}/reports/${second.id}/runs/${run}?format=csv`],
    ] as const;
    for (const [method, path] of foreign) {
      const response = await call(h, user.jwt, method, path, { name: 'renamed' });
      expect(response.status, `${method} ${path}`).toBe(404);
      const { error } = await response.json<{ error: string }>();
      expect(error, `${method} ${path}`).toBe(
        path.includes(second.id) ? 'run_not_found' : 'report_not_found',
      );
    }
    // Another account is refused at the project, like every project route.
    const stranger = await createTestUser(env.db, 'stranger');
    expect((await act(h, stranger.jwt, first, `runs/${run}`, 'GET')).status).toBe(403);
    expect((await reportRow(first.id)).name).toBe('first');
    expect((await act(h, user.jwt, first, `runs/${run}`, 'GET')).status).toBe(200);
  });
});

describe('per-owner caps', () => {
  it('counts previews and submits per owner across projects; another owner is unaffected', async () => {
    fakeAnalytics();
    const h = harness();
    await setPlanCaps({
      free: { reports: 2, tiers: ['1h', '1d'], previewsPerHour: 10, submitsPerHour: 5 },
    });
    const { user, project } = await owner('free');
    const reports = [await createReport(h, user.jwt, project.id)];
    for (let index = 1; index < 12; index++) {
      const { id } = await createTestProject(env.db, user.id);
      reports.push(await createReport(h, user.jwt, id));
    }
    const statuses = async (list: Array<ReportRef>, action: string) => {
      const result: Array<number> = [];
      for (const report of list) {
        result.push((await act(h, user.jwt, report, action)).status);
      }
      return result;
    };
    expect(await statuses(reports.slice(0, 11), 'preview')).toEqual([
      ...Array.from({ length: 10 }, () => 200),
      429,
    ]);

    // Deleting a report or a project does not give the quota back.
    await act(h, user.jwt, reports[0], '', 'DELETE');
    expect((await act(h, user.jwt, reports[11], 'preview')).status).toBe(429);

    expect(await statuses(reports.slice(1, 7), 'submit')).toEqual([200, 200, 200, 200, 200, 429]);

    const list = await call(h, user.jwt, 'GET', `/projects/${project.id}/reports`);
    expect((await list.json<{ usage: unknown }>()).usage).toMatchObject({
      plan: 'free',
      reports: 2,
      tiers: ['1h', '1d'],
      previewsLeft: 0,
      submitsLeft: 0,
    });

    const second = await owner('free');
    const theirs = await createReport(h, second.user.jwt, second.project.id);
    expect((await act(h, second.user.jwt, theirs, 'preview')).status).toBe(200);
  });

  it('auto-approves within the administrator’s limits and queues the report over them', async () => {
    fakeAnalytics();
    const h = harness();
    await setPlanCaps({ free: { reports: 2, tiers: ['1h', '1d'] } });
    const { user, project } = await owner('free');
    const states: Array<string> = [];
    for (let index = 0; index < 3; index++) {
      const projectId = index === 0 ? project.id : (await createTestProject(env.db, user.id)).id;
      const report = await createReport(h, user.jwt, projectId);
      expect((await act(h, user.jwt, report, 'submit')).status).toBe(200);
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
      states.push((await reportRow(report.id)).state);
    }
    expect(states).toEqual(['active', 'active', 'pending']);

    // A 5m tier is not allowed on the plan: refused at submit.
    const fast = await createReport(h, user.jwt, project.id, {
      name: 'fast',
      sql: STATUS_SQL,
      tier: '5m',
      window: '24h',
    });
    expect((await act(h, user.jwt, fast, 'submit')).status).toBe(422);
  });

  it('sets no per-owner limits until an administrator saves some', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('free');
    const states: Array<string> = [];
    for (let index = 0; index < 4; index++) {
      const projectId = index === 0 ? project.id : (await createTestProject(env.db, user.id)).id;
      const report = await createReport(h, user.jwt, projectId, {
        name: `status-${index}`,
        sql: STATUS_SQL,
        tier: index === 3 ? '5m' : '1h',
        window: '24h',
      });
      expect((await act(h, user.jwt, report, 'submit')).status).toBe(200);
      expect((await act(h, user.jwt, report, 'preview')).status).toBe(200);
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
      states.push((await reportRow(report.id)).state);
    }
    expect(states).toEqual(['active', 'active', 'active', 'active']);

    const list = await call(h, user.jwt, 'GET', `/projects/${project.id}/reports`);
    expect((await list.json<{ usage: unknown }>()).usage).toEqual({
      plan: 'free',
      reports: 0,
      tiers: ['5m', '15m', '30m', '1h', '1d'],
      runsPerDay: 0,
      previewsPerHour: 0,
      previewsLeft: null,
      submitsPerHour: 0,
      submitsLeft: null,
    });
  });

  it('treats a 0 limit as no limit and enforces the runs a day an administrator sets', async () => {
    fakeAnalytics();
    const h = harness();
    await setPlanCaps({
      free: { reports: 0, previewsPerHour: 0, submitsPerHour: 0, runsPerDay: 0 },
      solo: { runsPerDay: 24 },
    });
    const { user, project } = await owner('free');
    for (let index = 0; index < 3; index++) {
      const report = await createReport(h, user.jwt, project.id, {
        name: `status-${index}`,
        sql: STATUS_SQL,
      });
      expect((await act(h, user.jwt, report, 'preview')).status).toBe(200);
      expect((await act(h, user.jwt, report, 'submit')).status).toBe(200);
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
      expect((await reportRow(report.id)).state).toBe('active');
    }

    // 24 runs a day fits one 1h report; the second waits for an administrator.
    const capped = await owner('solo');
    const states: Array<string> = [];
    for (let index = 0; index < 2; index++) {
      const report = await createReport(h, capped.user.jwt, capped.project.id, {
        name: `status-${index}`,
        sql: STATUS_SQL,
      });
      expect((await act(h, capped.user.jwt, report, 'submit')).status).toBe(200);
      await h.tick(HOUR + (17 + 5 * index) * MINUTE_MS);
      states.push((await reportRow(report.id)).state);
    }
    expect(states).toEqual(['active', 'pending']);
  });

  it('resumes a report without waiting on a scheduler that never answers the Tier 2 poke', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const report = await seedReport(env.db, project.id);
    expect((await act(h, user.jwt, report, 'pause')).status).toBe(200);
    const signals: Array<AbortSignal | undefined> = [];
    const forward = (h.bindings.INSIGHTS_SCHEDULER as ReturnType<typeof schedulerNamespace>).get();
    const stalled = {
      bindings: {
        ...h.bindings,
        INSIGHTS_SCHEDULER: schedulerNamespace((url, init) => {
          if (!url.endsWith('/tier2')) {
            return forward.fetch(url, init);
          }
          signals.push(init?.signal ?? undefined);
          return new Promise<Response>(() => {});
        }),
      },
    };

    fastSchedulerTimeout();
    const resumed = await act(stalled, user.jwt, report, 'resume');

    expect(resumed.status).toBe(200);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect((await reportRow(report.id)).state).toBe('active');
  });

  it('an owner resume or pause never clears an administrator pause made meanwhile', async () => {
    const { project } = await owner('pro');
    const { id } = await seedReport(env.db, project.id);
    const active = await reportRow(id);
    const ownerPaused = await pauseReport(env.db, active, 'owner');
    expect(ownerPaused.paused_reason).toBe('owner');

    // The administrator pauses after the owner's resume read the report. A pause during
    // admission waits for the resume's row lock and lands after it.
    await pauseReport(env.db, await reportRow(id), 'admin');
    await expect(
      resumeReport(env.db, {
        report: ownerPaused,
        asAdmin: false,
        now: NOW,
        admission: async () => ({ ok: true }),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await reportRow(id)).toMatchObject({ paused_reason: 'admin', state: 'paused' });

    // An owner pause from a stale read (not paused) keeps the administrator's.
    const stale = await pauseReport(env.db, active, 'owner');
    expect(stale).toMatchObject({ paused_reason: 'admin', state: 'paused' });
    expect(await reportRow(id)).toMatchObject({ paused_reason: 'admin', state: 'paused' });
  });

  it('pauses the newest reports after a plan downgrade', async () => {
    fakeAnalytics();
    const h = harness();
    await setPlanCaps({ free: { reports: 2 } });
    const { user, project } = await owner('pro');
    const reports: Array<ReportRef> = [];
    for (let index = 0; index < 3; index++) {
      reports.push(
        await seedReport(env.db, project.id, { approvedAt: NOW - (3 - index) * HOUR_MS }),
      );
    }
    await env.db.update(users).set({ plan: 'free' }).where(eq(users.id, user.id));
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);
    const rows = await Promise.all(reports.map((report) => reportRow(report.id)));
    expect(rows.map((row) => row.paused_reason)).toEqual([null, null, 'over_cap']);
    expect(rows.map((row) => row.state)).toEqual(['active', 'active', 'paused']);
    // The two that fit ran; the paused one did not.
    expect((await runsOf(reports[0].id)).map((run) => run.status)).toEqual(['ok']);
    expect(await runsOf(reports[2].id)).toEqual([]);
    // Resume is refused while it still does not fit.
    expect((await act(h, user.jwt, reports[2], 'resume')).status).toBe(422);
  });
});

describe('preview reuse and share', () => {
  it('serves the same preview again for 5 minutes with no read, quota or unit', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const report = await createReport(h, user.jwt, project.id);
    const preview = async (window: string) => {
      const response = await act(h, user.jwt, report, 'preview', 'POST', { window });
      expect(response.status).toBe(200);
      return response.json<{ run: { status: string }; rows: Array<unknown>; reused?: true }>();
    };
    const quotaUsed = async () =>
      (
        await env.db
          .select()
          .from(customReportOwnerEvents)
          .where(eq(customReportOwnerEvents.owner_id, user.id))
      ).length;

    const first = await preview('1h');
    expect(first.reused).toBeUndefined();
    vi.setSystemTime(NOW + 4 * MINUTE_MS);
    expect(await preview('1h')).toEqual({ ...first, reused: true });
    expect(fake.tier2).toHaveLength(1);
    expect(h.budget.calls.begin).toBe(1);
    expect(await quotaUsed()).toBe(1);

    // Another window length is a new read.
    expect((await preview('2h')).reused).toBeUndefined();
    expect(fake.tier2).toHaveLength(2);
    // A failed preview is never served again.
    const answer = fake.answer;
    fake.answer = () => new Response('down', { status: 500 });
    expect((await preview('3h')).run.status).toBe('failed');
    fake.answer = answer;
    expect(await preview('3h')).toMatchObject({ run: { status: 'ok' } });
    expect(fake.tier2).toHaveLength(4);
    // At 5 minutes the first preview is too old.
    vi.setSystemTime(NOW + 5 * MINUTE_MS);
    expect((await preview('1h')).reused).toBeUndefined();
    expect(fake.tier2).toHaveLength(5);
    expect(h.budget.calls.begin).toBe(5);
    expect(await quotaUsed()).toBe(5);
  });

  it('fails a preview whose successful answer is over 4 MiB, without reading past it', async () => {
    // One byte over the cap, through the shared Cloudflare client.
    const fake = fakeAnalytics(() => new Response('x'.repeat(4 * 1024 * 1024 + 1)));
    const h = harness();
    const { user, project } = await owner('pro');
    const report = await createReport(h, user.jwt, project.id);
    const response = await act(h, user.jwt, report, 'preview', 'POST', { window: '1h' });
    expect(response.status).toBe(200);
    expect((await response.json<{ run: { status: string } }>()).run.status).toBe('failed');
    expect(fake.tier2).toHaveLength(1);
    expect((await runsOf(report.id)).map((run) => run.error)).toEqual([
      'The result is too large or the query used too much memory or time. Add a LIMIT or narrow the WHERE.',
    ]);
  });

  it('answers busy when previews used their 100 units of the window', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const report = await createReport(h, user.jwt, project.id);
    h.budget.storage.set(BUDGET_STATE_KEY, {
      slots: [[NOW - MINUTE_MS, 100, 0, 0, 100]],
      blockedUntil: 0,
      graphqlBlockedUntil: 0,
    });
    const response = await act(h, user.jwt, report, 'preview');
    expect(response.status).toBe(503);
    // The preview units end at NOW - 60 s + 310 s.
    expect(response.headers.get('retry-after')).toBe('250');
    expect(await response.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 250 });
    expect(fake.tier2).toEqual([]);
    // Nothing ran, so the owner keeps the hourly preview.
    expect(await env.db.select().from(customReportOwnerEvents)).toEqual([]);
  });
});

describe('admin queue', () => {
  it('self-hosted: queues for review; approving a stale revision answers 409', async () => {
    fakeAnalytics();
    const h = harness({
      bindings: { PLATFORM_INSTALLATION_ID: 'installation-test', SITE_DOMAIN: 'apps.example.com' },
    });
    const { user, project } = await owner('free');
    const admin = await createTestUser(
      env.db,
      'insights-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    const adminPost = (path: string, fields: Record<string, string> = {}) =>
      adminFetch(
        h.bindings,
        admin.adminJwt,
        `/admin/insights/reports/${report.id}/${path}`,
        fields,
      );
    const report = await createReport(h, user.jwt, project.id);
    await act(h, user.jwt, report, 'submit');
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect((await reportRow(report.id)).state).toBe('pending');
    const firstRevision = report.currentRevisionId;

    // The owner changes the SQL and submits again: the first revision is stale.
    const patched = await act(h, user.jwt, report, '', 'PATCH', {
      sql: 'SELECT method, count() AS hits FROM requests GROUP BY method',
    });
    expect(patched.status).toBe(200);
    const secondRevision = (await patched.json<{ revision: { id: string } }>()).revision.id;
    await act(h, user.jwt, report, 'submit');
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect((await reportRow(report.id)).state).toBe('pending');

    const fields = { tier: '1d', window: '30d', rowCap: '500' };
    const stale = await adminPost(`revisions/${firstRevision}/approve`, fields);
    expect(stale.status).toBe(409);
    expect((await reportRow(report.id)).approved_revision_id).toBeNull();

    const approved = await adminPost(`revisions/${secondRevision}/approve`, fields);
    expect(approved.status).toBe(302);
    expect(await reportRow(report.id)).toMatchObject({
      state: 'active',
      approved_revision_id: secondRevision,
      tier: '1d',
      window_seconds: 30 * 86_400,
      row_cap: 500,
    });
    const [revision] = await env.db
      .select()
      .from(customReportRevisions)
      .where(eq(customReportRevisions.id, secondRevision));
    expect(revision).toMatchObject({ decision: 'approved', decided_by: admin.id });

    // Approved at 10:07: the first run is due at 10:10, not at the daily slot. It reads
    // the whole 30-day window up to 10:10, then the report moves onto its daily slot.
    expect((await reportRow(report.id)).next_run_at).toBe('2026-12-14 10:10:00+00');
    await h.tick(HOUR + 12 * MINUTE_MS);
    expect((await runsOf(report.id)).filter((run) => run.kind === 'scheduled')).toMatchObject([
      { status: 'ok', window_from: '2026-11-14 10:10:00+00', window_to: '2026-12-14 10:10:00+00' },
    ]);
    // The next run is at least a day later, so the early run adds no run to the day.
    expect(Date.parse((await reportRow(report.id)).next_run_at ?? '')).toBe(
      nextRunAt(report.id, '1d', HOUR + 10 * MINUTE_MS + DAY_MS - 5 * MINUTE_MS),
    );

    // A second approval of the same revision is stale too (it is no longer pending).
    const late = await adminPost(`revisions/${secondRevision}/reject`, { note: 'too late' });
    expect(late.status).toBe(409);
    // The audit log names the report and revision, never the note or the SQL.
    const events = await env.db
      .select()
      .from(operatorEvents)
      .where(sql`${operatorEvents.action} LIKE 'insights/%'`);
    expect(events.length).toBeGreaterThanOrEqual(2);
    for (const event of events) {
      expect(event.target).not.toContain('too late');
      expect(event.target).not.toContain('SELECT');
    }
    expect(events.some((event) => event.target.includes(secondRevision))).toBe(true);

    // An administrator's pause is not lifted by the owner.
    expect((await adminPost('pause')).status).toBe(302);
    expect((await act(h, user.jwt, report, 'resume')).status).toBe(403);
  });

  it('a platform admin’s own submission auto-approves on a self-hosted platform', async () => {
    fakeAnalytics();
    const h = harness({ bindings: { PLATFORM_INSTALLATION_ID: 'installation-test' } });
    const { user, project } = await owner('free', 'admin');
    const report = await createReport(h, user.jwt, project.id);
    await act(h, user.jwt, report, 'submit');
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect((await reportRow(report.id)).state).toBe('active');
  });
});

describe('admission: one at a time', () => {
  /** Room for one 1d report a day on the whole platform. */
  async function oneRunADay() {
    await setPlatformSetting(env.db, INSIGHTS_CAPACITY_SETTING, {
      ...defaultInsightsCapacity(false),
      tier2PerDay: 1,
    });
  }

  /** Where the admission lock, the read of the running reports and the start of the report fall. */
  function admissionOrder(queries: ReadonlyArray<string>) {
    const lower = queries.map((query) => query.trim().toLowerCase());
    const lock = lower.findIndex((query) =>
      query.includes("pg_advisory_xact_lock(hashtextextended('void:tier2-admission', 0))"),
    );
    const read = lower.findIndex((query) => query.includes('r.id <> $'));
    return {
      // The report's own row is locked first, the order every admission takes them in.
      rowLockFirst: lower
        .slice(0, Math.max(lock, 0))
        .some(
          (query) =>
            query.startsWith('select') &&
            query.includes('from "custom_reports"') &&
            query.endsWith('for update'),
        ),
      lockBeforeRead: lock >= 0 && read > lock,
      startsAfterRead: lower.some(
        (query, index) => index > read && query.startsWith('update "custom_reports"'),
      ),
    };
  }

  it('two owners resuming at once never run more than the platform day holds', async () => {
    fakeAnalytics();
    const h = harness();
    await oneRunADay();
    const paused: Array<{ jwt: string; report: ReportRef }> = [];
    for (let index = 0; index < 2; index++) {
      const { user, project } = await owner('pro');
      const report = await seedReport(env.db, project.id, { tier: '1d' });
      expect((await act(h, user.jwt, report, 'pause')).status).toBe(200);
      paused.push({ jwt: user.jwt, report });
    }
    // Admission asks the scheduler for its shard count, then reads the running reports.
    // Hold the first there until the second gets there too, or for 200 ms when it cannot.
    const forward = (h.bindings.INSIGHTS_SCHEDULER as ReturnType<typeof schedulerNamespace>).get();
    let arrived = 0;
    let bothArrived!: () => void;
    const both = new Promise<void>((resolve) => {
      bothArrived = resolve;
    });
    const racing = {
      bindings: {
        ...h.bindings,
        INSIGHTS_SCHEDULER: schedulerNamespace(async (url, init) => {
          if (url.endsWith('/status')) {
            if (++arrived === 2) {
              bothArrived();
            }
            await Promise.race([
              both,
              new Promise((resolve) => {
                setTimeout(resolve, 200);
              }),
            ]);
          }
          return forward.fetch(url, init);
        }),
      },
    };

    const responses = await Promise.all(
      paused.map(({ jwt, report }) => act(racing, jwt, report, 'resume')),
    );

    expect(arrived).toBe(2);
    const answers = await Promise.all(
      responses.map(async (response) => ({
        status: response.status,
        error: response.ok ? null : (await response.json<{ error: string }>()).error,
      })),
    );
    expect(answers.sort((a, b) => a.status - b.status)).toEqual([
      { status: 200, error: null },
      { status: 422, error: 'platform_day' },
    ]);
    const rows = await Promise.all(paused.map(({ report }) => reportRow(report.id)));
    expect(rows.filter((row) => row.paused_reason === null)).toHaveLength(1);
  });

  it('approval, auto-approval and resume take the admission lock before they read the running reports', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');

    // Owner resume.
    const resumed = await seedReport(env.db, project.id);
    expect((await act(h, user.jwt, resumed, 'pause')).status).toBe(200);
    const resume = await captureQueries(env.db, () => act(h, user.jwt, resumed, 'resume'));
    expect(resume.result.status).toBe(200);

    // Administrator approval.
    const admin = await createTestUser(
      env.db,
      'insights-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    const pending = await seedReport(env.db, project.id, { state: 'pending' });
    const approve = await captureQueries(env.db, () =>
      adminFetch(
        h.bindings,
        admin.adminJwt,
        `/admin/insights/reports/${pending.id}/revisions/${pending.revisionId}/approve`,
        { tier: '1h', window: '24h', rowCap: '500' },
      ),
    );
    expect(approve.result.status).toBe(302);

    // Auto-approval at the end of the estimate.
    const submitted = await createReport(h, user.jwt, project.id);
    expect((await act(h, user.jwt, submitted, 'submit')).status).toBe(200);
    const estimate = await captureQueries(env.db, () => h.tick(HOUR + 2 * MINUTE_MS));

    for (const [path, queries] of [
      ['resume', resume.queries],
      ['approve', approve.queries],
      ['auto', estimate.queries],
    ] as const) {
      expect([path, admissionOrder(queries)]).toEqual([
        path,
        { rowLockFirst: true, lockBeforeRead: true, startsAfterRead: true },
      ]);
    }
    const rows = await Promise.all([resumed, pending, submitted].map(({ id }) => reportRow(id)));
    expect(rows.map((row) => row.state)).toEqual(['active', 'active', 'active']);
  });

  // Needs real PostgreSQL: PGlite runs one connection, so nothing ever waits on a lock.
  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'an approval waits for an admission in flight, then counts its report',
    async () => {
      fakeAnalytics();
      const h = harness();
      await oneRunADay();
      const first = await owner('pro');
      const starting = await seedReport(env.db, first.project.id, { tier: '1d' });
      await env.db
        .update(customReports)
        .set({ paused_reason: 'owner', state: 'paused' })
        .where(eq(customReports.id, starting.id));
      const second = await owner('pro');
      const pending = await seedReport(env.db, second.project.id, { state: 'pending', tier: '1d' });
      const admin = await createTestUser(
        env.db,
        'insights-admin',
        'github',
        undefined,
        'free',
        'admin',
      );
      let release!: () => void;
      const mayCommit = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      // A: an admission that holds the lock while it starts its report.
      const admitting = env.db.transaction(async (tx) => {
        await lockTier2Admission(tx);
        await tx
          .update(customReports)
          .set({ paused_reason: null, state: 'active' })
          .where(eq(customReports.id, starting.id));
        locked();
        await mayCommit;
      });
      // Racing A shows its own error at once if it fails before it signals.
      await Promise.race([holding, admitting]);
      // B: an approval of another report has to wait for A's lock.
      let done = false;
      const approval = adminFetch(
        h.bindings,
        admin.adminJwt,
        `/admin/insights/reports/${pending.id}/revisions/${pending.revisionId}/approve`,
        { tier: '1d', window: '30d', rowCap: '500' },
      ).then((response) => {
        done = true;
        return response;
      });
      try {
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
        expect(done).toBe(false);
      } finally {
        // Never leave the lock held for the tests that follow.
        release();
        await admitting;
      }
      // B read the running reports after A committed: the platform day is full.
      expect((await approval).status).toBe(422);
      expect(await reportRow(pending.id)).toMatchObject({
        state: 'pending',
        approved_revision_id: null,
      });
    },
  );
});

describe('Tier 2 lane in the scheduler', () => {
  it('never takes Insights’ share: no Tier 2 call when the peak leaves nothing', async () => {
    const fake = fakeAnalytics();
    // window 50, boost 30, headroom 10: an Insights peak of 8 leaves 2; 12 leaves nothing.
    const h = harness({
      capacity: { scheduledWindow: 50, boostCap: 30, insightsSoftCap: 50 },
      shards: 2,
    });
    const { project } = await owner('pro');
    for (let index = 0; index < 5; index++) {
      await seedReport(env.db, project.id, { tier: '5m', nextRunAt: HOUR });
    }
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);
    const capacity = { ...defaultInsightsCapacity(false), scheduledWindow: 50, boostCap: 30 };
    const peak = plannedPeak(HOUR, 2, capacity);
    expect(peak).toBeGreaterThanOrEqual(10);
    expect(h.state().lastTick?.tier2).toMatchObject({ share: 0, calls: 0 });
    expect(fake.tier2).toEqual([]);
    expect(fake.insights.length).toBeGreaterThan(0);
  });

  it('uses at most the share and serves owners round-robin, so a busy owner cannot starve another', async () => {
    const fake = fakeAnalytics();
    // A window of 6 holds two ticks: 3 per tick.
    const h = harness({ capacity: { tier2Per5Min: 6 } });
    const busy = await owner('pro');
    const quiet = await owner('pro');
    for (let index = 0; index < 8; index++) {
      await seedReport(env.db, busy.project.id, { tier: '1h', nextRunAt: HOUR - MINUTE_MS * 10 });
    }
    const quietReport = await seedReport(env.db, quiet.project.id, { tier: '1h', nextRunAt: HOUR });
    // Every run due at its own slot, so none is an early first run that waits for the others
    // (whether a time is a report's own slot depends on its random ID).
    const reports = await env.db.select({ id: customReports.id }).from(customReports);
    for (const { id } of reports) {
      await env.db
        .update(customReports)
        .set({ next_run_at: new Date(nextRunAt(id, '1h', HOUR - HOUR_MS)).toISOString() })
        .where(eq(customReports.id, id));
    }
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(3);
    expect(h.state().lastTick?.tier2).toMatchObject({ share: 3, calls: 3, ok: 3 });
    expect((await runsOf(quietReport.id)).map((run) => run.status)).toEqual(['ok']);
    // Tier 2 calls have their own record: they do not count against the Insights soft cap.
    expect(h.state().tier2.calls).toEqual([[HOUR + 2 * MINUTE_MS, 3]]);
    expect(h.state().calls.reduce((sum, [, calls]) => sum + calls, 0)).toBe(fake.insights.length);
  });

  // A day of 5-minute ticks: 3 to 4 s on a quiet laptop, over the 5 s default under load.
  it('admits only reports whose run times have room, and over a day every admitted run is on time', async () => {
    fakeAnalytics();
    // A window share of 4 holds two ticks: 2 runs per tick.
    const capacity = { tier2Per5Min: 4 };
    const h = harness({ capacity });
    await setPlatformSetting(env.db, INSIGHTS_CAPACITY_SETTING, {
      ...defaultInsightsCapacity(false),
      ...capacity,
    });
    const { user, project } = await owner('pro');
    const start = HOUR;
    const admitted: Array<{ id: string; tier: InsightTier }> = [];
    /** Seeds an approved report, keeps it only when admission lets it in, on its own slot. */
    const tryAdmit = async (tier: InsightTier) => {
      const report = await seedReport(env.db, project.id, { tier });
      const admission = await admitReport(h.bindings, env.db, {
        reportId: report.id,
        ownerId: user.id,
        tier,
      });
      if (!admission.ok) {
        expect(admission.code).toBe('platform_share');
        await env.db.delete(customReports).where(eq(customReports.id, report.id));
        return false;
      }
      await env.db
        .update(customReports)
        .set({ next_run_at: new Date(nextRunAt(report.id, tier, start - 1)).toISOString() })
        .where(eq(customReports.id, report.id));
      admitted.push({ id: report.id, tier });
      return true;
    };
    for (let index = 0; index < 30; index++) {
      await tryAdmit('1h');
    }
    for (let index = 0; index < 10 && (await tryAdmit('5m')); index++) {
      // Every 5m report runs in every tick.
    }
    expect(admitted.length).toBeGreaterThanOrEqual(12);

    await h.poke();
    for (let tick = 0; tick < 288; tick++) {
      await h.tick(start + tick * TICK_MS + 2 * MINUTE_MS);
    }
    const runs = await env.db
      .select({
        reportId: customReportRuns.report_id,
        status: customReportRuns.status,
        to: customReportRuns.window_to,
      })
      .from(customReportRuns);
    expect(runs.filter((run) => run.status !== 'ok' && run.status !== 'truncated')).toEqual([]);
    for (const report of admitted) {
      const slots = runs
        .filter((run) => run.reportId === report.id)
        .map((run) => Date.parse(run.to))
        .sort((a, b) => a - b);
      const expected = Array.from(
        { length: TIER_RUNS_PER_DAY[report.tier] },
        (_, index) =>
          nextRunAt(report.id, report.tier, start - 1) +
          index * (report.tier === '5m' ? TICK_MS : HOUR_MS),
      );
      expect([report.tier, slots]).toEqual([report.tier, expected]);
    }
  }, 20_000);

  it('skips a run that missed its slot by more than one period, then runs the current slot', async () => {
    fakeAnalytics();
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, {
      tier: '5m',
      nextRunAt: HOUR - 30 * MINUTE_MS,
    });
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);
    const runs = await runsOf(report.id);
    const byWindow = [...runs].sort((a, b) => Date.parse(a.window_to) - Date.parse(b.window_to));
    expect(byWindow.map((run) => [run.status, run.window_to])).toEqual([
      ['skipped', '2026-12-14 09:30:00+00'],
      ['ok', '2026-12-14 10:00:00+00'],
    ]);
    expect((await reportRow(report.id)).next_run_at).toBe('2026-12-14 10:05:00+00');
  });

  it('pauses a report after 5 runs in a row whose SQL Analytics Engine refuses', async () => {
    const fake = fakeAnalytics(
      () => new Response('Input was invalid: unknown column', { status: 422 }),
    );
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { tier: '5m', nextRunAt: HOUR });
    await h.poke();
    for (let index = 0; index < 6; index++) {
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
    }
    expect(fake.tier2).toHaveLength(5);
    expect(await reportRow(report.id)).toMatchObject({
      paused_reason: 'failing',
      state: 'paused',
      consecutive_failures: 5,
    });
    expect((await runsOf(report.id)).every((run) => run.status === 'failed')).toBe(true);
  });

  it('estimates a new revision of a paused report but never runs the paused one', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { tier: '1h', nextRunAt: HOUR });
    const revisionId = await seedRevision(env.db, project.id, report.id);
    await env.db
      .update(customReports)
      .set({ state: 'estimating', paused_reason: 'admin', current_revision_id: revisionId })
      .where(eq(customReports.id, report.id));
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(1);
    expect(fake.tier2[0]).toContain('_sample_interval ) AS c2 FROM');
    expect((await runsOf(report.id)).map((run) => run.kind)).toEqual(['estimate']);
    expect(await reportRow(report.id)).toMatchObject({ paused_reason: 'admin' });
  });

  it('Analytics Engine 5xx, queue and broken answers never pause a report', async () => {
    const answers = [
      () => new Response('internal error', { status: 500 }),
      () => new Response('bad gateway', { status: 502 }),
      () =>
        new Response(
          'Resource limit: Too many queries queued for this account. Please try again later.',
          { status: 429 },
        ),
      () => new Response('gateway timeout', { status: 504 }),
      () => new Response('{"data":', { status: 200 }),
      () => new Response('unavailable', { status: 503 }),
    ];
    const fake = fakeAnalytics(() => answers[fake.tier2.length - 1]());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { tier: '5m', nextRunAt: HOUR });
    await h.poke();
    for (let index = 0; index < 6; index++) {
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
    }
    expect(fake.tier2).toHaveLength(6);
    expect(await reportRow(report.id)).toMatchObject({
      paused_reason: null,
      state: 'active',
      consecutive_failures: 0,
    });
    expect((await runsOf(report.id)).map((run) => run.status)).toEqual(Array(6).fill('failed'));
  });

  it('pauses a report after 5 runs in a row that run out of time', async () => {
    // The Analytics Engine call deadline (25 s) fires after 20 ms.
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: () => void,
      ms?: number,
      ...args: Array<unknown>
    ) => real(run, ms === QUERY_TIMEOUT_MS ? 20 : ms, ...args)) as typeof setTimeout);
    // AE's own "timed out" answer, and an answer whose body never ends, in turn.
    const answers = [
      () =>
        new Response(
          'Resource limit: Your query timed out. Try simplifying the query or narrowing the time range.',
          { status: 429 },
        ),
      () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) })),
    ];
    const fake = fakeAnalytics(() => answers[(fake.tier2.length - 1) % 2]());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { tier: '5m', nextRunAt: HOUR });
    await h.poke();
    for (let index = 0; index < 6; index++) {
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
    }
    // A query that heavy fails the same way every run: it pauses instead of taking a call
    // and up to 25 s of the lane each period.
    expect(fake.tier2).toHaveLength(5);
    expect(await reportRow(report.id)).toMatchObject({
      paused_reason: 'failing',
      state: 'paused',
      consecutive_failures: 5,
    });
    expect((await runsOf(report.id)).map((run) => run.error)).toContain(
      'The query did not finish within 25 seconds. Narrow the WHERE or shorten the window.',
    );
  });

  it('a run whose answer breaks off is a failed run; the next owner still runs', async () => {
    const owners = [await owner('pro'), await owner('pro')].sort((a, b) =>
      a.user.id < b.user.id ? -1 : 1,
    );
    // The round-robin serves the first owner first.
    const [bad, good] = owners;
    const fake = fakeAnalytics((query) =>
      query.includes(bad.project.id)
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('connection reset'));
              },
            }),
          )
        : Response.json({ data: [{ c1: '200', c2: '5' }] }),
    );
    const h = harness();
    const badReport = await seedReport(env.db, bad.project.id, { tier: '1h', nextRunAt: HOUR });
    const goodReport = await seedReport(env.db, good.project.id, { tier: '1h', nextRunAt: HOUR });
    await h.poke();
    for (let index = 0; index < 4; index++) {
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
    }

    expect(fake.tier2).toHaveLength(2);
    expect((await runsOf(badReport.id)).map((run) => run.status)).toEqual(['failed']);
    expect((await runsOf(goodReport.id)).map((run) => run.status)).toEqual(['ok']);
    const badRow = await reportRow(badReport.id);
    expect(Date.parse(badRow.next_run_at ?? '')).toBeGreaterThan(HOUR);
    // A broken answer is platform trouble, so it does not count toward the pause.
    expect(badRow.consecutive_failures).toBe(0);
    // The cursor names the owner served last. A run in its own slot goes before an early
    // first run, and whether 10:00 is a report's own slot depends on its random ID.
    const early = (id: string) => !onSchedule(id, '1h', HOUR);
    const last = early(badReport.id) && !early(goodReport.id) ? bad : good;
    expect(h.state().tier2).toMatchObject({
      cursor: last.user.id,
      calls: [[HOUR + 2 * MINUTE_MS, 2]],
    });
  });

  it('starts no Analytics Engine call after 10 minutes of a tick', async () => {
    const fake = fakeAnalytics();
    // Every call takes 25 s.
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      vi.setSystemTime(Date.now() + 25_000);
      return answer(input, init);
    });
    const h = harness();
    const { project } = await owner('pro');
    for (let index = 0; index < 60; index++) {
      await seedReport(env.db, project.id, { tier: '1h', nextRunAt: HOUR });
    }
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);

    // 24 calls of 25 s fill the 10 minutes: CORE and the bundle (7), then 17 reports.
    expect(fake.insights).toHaveLength(7);
    expect(fake.tier2).toHaveLength(17);
    expect(h.state().lastTick).toMatchObject({ held: 'time', tier2: { calls: 17, ok: 17 } });
    // The other reports stay due for the next tick.
    const due = await env.db
      .select()
      .from(customReports)
      .where(eq(customReports.next_run_at, new Date(HOUR).toISOString()));
    expect(due).toHaveLength(43);
  });

  it('retries an estimate that met Analytics Engine trouble, then auto-approves it', async () => {
    let calls = 0;
    const fake = fakeAnalytics(() =>
      ++calls === 1
        ? new Response('internal error', { status: 500 })
        : Response.json({ data: [{ c1: '1200', c2: '2400' }] }),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { state: 'pending' });
    await env.db
      .update(customReports)
      .set({ state: 'estimating' })
      .where(eq(customReports.id, report.id));
    await h.poke();

    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(1);
    expect((await reportRow(report.id)).state).toBe('estimating');

    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(2);
    expect(await reportRow(report.id)).toMatchObject({
      state: 'active',
      approved_revision_id: report.revisionId,
    });
    expect((await runsOf(report.id)).map((run) => [run.kind, run.status])).toEqual([
      ['estimate', 'failed'],
      ['estimate', 'ok'],
    ]);
  });

  it('sends an estimate for review after 6 calls that all met Analytics Engine trouble', async () => {
    const fake = fakeAnalytics(() => new Response('internal error', { status: 500 }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { state: 'pending' });
    await env.db
      .update(customReports)
      .set({ state: 'estimating' })
      .where(eq(customReports.id, report.id));
    await h.poke();
    for (let index = 0; index < 7; index++) {
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
    }
    expect(fake.tier2).toHaveLength(6);
    expect((await reportRow(report.id)).state).toBe('pending');
  });

  it('a quiet tick without a poke or a due run opens no Tier 2 work', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { project } = await owner('pro');
    await seedReport(env.db, project.id, { tier: '1h', nextRunAt: HOUR });
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toEqual([]);
    expect(h.state().tier2.checkedAt).toBe(0);
  });
});

describe('retention and deletion', () => {
  it('deleting a project leaves no report, revision, run or quota row behind for it', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const report = await createReport(h, user.jwt, project.id);
    await act(h, user.jwt, report, 'preview');
    await seedRun(env.db, await seedReport(env.db, project.id, { name: 'seeded' }));
    await env.db.delete(projects).where(eq(projects.id, project.id));
    for (const table of [customReports, customReportRevisions, customReportRuns]) {
      const rows = await env.db.select().from(table).where(eq(table.project_id, project.id));
      expect(rows).toEqual([]);
    }
  });

  it('deletes runs whose window ended over 91 days ago, the latest one too', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const report = await seedReport(env.db, project.id, { name: 'old' });
    await seedRun(env.db, report, { windowTo: NOW - 92 * DAY_MS });
    const recent = await seedReport(env.db, project.id, { name: 'recent' });
    const kept = await seedRun(env.db, recent, { windowTo: NOW - 90 * DAY_MS });
    await env.db.insert(customReportOwnerEvents).values({
      id: 'cre_old',
      owner_id: user.id,
      kind: 'preview',
      at: new Date(NOW - 3 * HOUR_MS).toISOString(),
    });
    const result = await pruneCustomReports(env.db, NOW, false);
    expect(result.deleted).toBe(2);
    expect(await runsOf(report.id)).toEqual([]);
    expect((await runsOf(recent.id)).map((run) => run.id)).toEqual([kept]);
    const latest = await act(h, user.jwt, report, 'runs/latest', 'GET');
    expect(latest.status).toBe(404);
    expect((await latest.json<{ error: string }>()).error).toBe('no_recent_result');
  });

  it('keeps 30 scheduled runs and the result of the newest 3 previews per report', async () => {
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id);
    for (let index = 0; index < 33; index++) {
      const at = NOW - index * HOUR_MS;
      await seedRun(env.db, report, { startedAt: at, windowTo: at });
    }
    for (let index = 0; index < 5; index++) {
      await seedRun(env.db, report, { kind: 'preview', startedAt: NOW - index * MINUTE_MS });
    }
    await pruneCustomReports(env.db, NOW, false);
    const runs = await runsOf(report.id);
    expect(runs.filter((run) => run.kind === 'scheduled')).toHaveLength(30);
    const previews = runs.filter((run) => run.kind === 'preview');
    expect(previews).toHaveLength(5);
    expect(previews.filter((run) => run.result !== null)).toHaveLength(3);
  });
});

describe('minimal runtime logs', () => {
  it('hides sensitive runs from every route and clears their stored results', async () => {
    fakeAnalytics();
    const h = harness({ bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' } });
    const { user, project } = await owner('pro');
    const sensitive = await seedReport(env.db, project.id, {
      name: 'paths',
      sql: 'SELECT path, count() AS hits FROM requests GROUP BY path',
      sensitive: ['path'],
    });
    const run = await seedRun(env.db, sensitive, { sensitive: true });
    const base = `/projects/${project.id}/reports/${sensitive.id}`;

    const list = await (
      await call(h, user.jwt, 'GET', `/projects/${project.id}/reports`)
    ).json<{ reports: Array<{ lastRun: { hidden?: string } | null }> }>();
    expect(list.reports[0].lastRun?.hidden).toBe('not_recorded');
    const runs = await (
      await call(h, user.jwt, 'GET', `${base}/runs`)
    ).json<{ runs: Array<{ hidden?: string }> }>();
    expect(runs.runs.map((entry) => entry.hidden)).toEqual(['not_recorded']);
    for (const path of [`${base}/runs/latest`, `${base}/runs/${run}`]) {
      const response = await call(h, user.jwt, 'GET', path);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain('/private/page');
      expect(JSON.parse(body)).toMatchObject({ rows: [], run: { hidden: 'not_recorded' } });
    }
    for (const format of ['csv', 'json']) {
      for (const path of [
        `${base}/runs/latest?format=${format}`,
        `${base}/runs/${run}?format=${format}`,
      ]) {
        const response = await call(h, user.jwt, 'GET', path);
        expect(response.status, path).toBe(409);
        expect(await response.text()).not.toContain('/private/page');
      }
    }
    // The compiler refuses the sensitive columns, so a preview and a new save fail too.
    const preview = await call(h, user.jwt, 'POST', `${base}/preview`);
    expect(preview.status).toBe(422);
    expect(await preview.text()).toContain('not recorded on this platform');
    const saved = await call(h, user.jwt, 'POST', `/projects/${project.id}/reports`, {
      name: 'ua',
      sql: 'SELECT user_agent, count() AS hits FROM requests GROUP BY user_agent',
    });
    expect(saved.status).toBe(422);

    // The hourly prune clears the stored result.
    const pruned = await pruneCustomReports(env.db, NOW, true);
    expect(pruned.cleared).toBe(1);
    const [stored] = await env.db
      .select()
      .from(customReportRuns)
      .where(and(eq(customReportRuns.id, run), sql`${customReportRuns.result} IS NULL`));
    expect(stored).toBeDefined();
  });

  it('a scheduled run of a sensitive report fails cleanly after the switch', async () => {
    const fake = fakeAnalytics();
    const h = harness({ bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' } });
    const { project } = await owner('pro');
    const report = await seedReport(env.db, project.id, {
      sql: 'SELECT path, count() AS hits FROM requests GROUP BY path',
      sensitive: ['path'],
    });
    await h.poke();
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toEqual([]);
    const [run] = await runsOf(report.id);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('not recorded on this platform');
  });
});
