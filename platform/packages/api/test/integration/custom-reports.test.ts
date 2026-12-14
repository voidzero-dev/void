// Tier 2 custom reports end to end: the project routes, the admin queue, the
// Tier 2 lane of the InsightsScheduler, exports and retention (design doc 0101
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
import { INSIGHTS_CAPS_SETTING } from '../../src/analytics/custom-reports/caps.ts';
import { pruneCustomReports } from '../../src/analytics/custom-reports/runner.ts';
import { pauseReport, resumeReport } from '../../src/analytics/custom-reports/store.ts';
import { defaultInsightsCapacity } from '../../src/analytics/insights/capacity.ts';
import type { InsightsCapacity } from '../../src/analytics/insights/capacity.ts';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  newShard,
  plannedPeak,
} from '../../src/analytics/insights/plan.ts';
import { InsightsScheduler, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsState } from '../../src/analytics/insights/scheduler.ts';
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
const STATUS_SQL =
  'SELECT status, count() AS hits FROM requests GROUP BY status ORDER BY hits DESC';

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
  let alarm: number | null = null;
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
  const ctx = {
    storage: {
      get: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
      put: async (key: string, value: unknown) => {
        storage.set(key, structuredClone(value));
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
    },
  };
  const scheduler = new InsightsScheduler(ctx as unknown as DurableObjectState, bindings as never);
  bindings.INSIGHTS_SCHEDULER = {
    idFromName: (name: string) => ({ name }),
    get: () => ({
      fetch: async (input: string, init?: RequestInit) => scheduler.fetch(new Request(input, init)),
    }),
  };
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
  };
}

// ---------------------------------------------------------------------------
// Requests.
// ---------------------------------------------------------------------------

async function call(
  h: Harness,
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

async function adminPost(
  h: Harness,
  cookie: string,
  path: string,
  fields: Record<string, string>,
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        Cookie: `admin_token=${cookie}`,
        Origin: 'http://localhost',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    }),
    h.bindings,
  );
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

async function createReport(
  h: Harness,
  jwt: string,
  projectId: string,
  body: Record<string, unknown>,
): Promise<{ id: string; currentRevisionId: string }> {
  const response = await call(h, jwt, 'POST', `/projects/${projectId}/reports`, body);
  expect(response.status).toBe(201);
  const created = await response.json<{ report: { id: string; currentRevisionId: string } }>();
  return created.report;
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

/** An approved, running report without going through the routes. */
async function seedActive(
  projectId: string,
  options: Readonly<{
    name?: string;
    sql?: string;
    tier?: string;
    windowSeconds?: number;
    nextRunAt?: number;
    approvedAt?: number;
    sensitive?: Array<string>;
  }> = {},
): Promise<{ id: string; revisionId: string }> {
  const id = `crp_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const revisionId = `crv_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  await env.db.insert(customReports).values({
    id,
    project_id: projectId,
    name: options.name ?? id,
    state: 'active',
    tier: options.tier ?? '1h',
    window_seconds: options.windowSeconds ?? 86_400,
    row_cap: 10_000,
    approved_at: new Date(options.approvedAt ?? NOW).toISOString(),
    next_run_at: new Date(options.nextRunAt ?? HOUR).toISOString(),
  });
  await env.db.insert(customReportRevisions).values({
    id: revisionId,
    project_id: projectId,
    report_id: id,
    void_sql: options.sql ?? STATUS_SQL,
    compiled_sql: '(seeded)',
    columns: [],
    sensitive_columns: options.sensitive ?? [],
    tier: options.tier ?? '1h',
    window_seconds: options.windowSeconds ?? 86_400,
    decision: 'auto',
  });
  await env.db
    .update(customReports)
    .set({ approved_revision_id: revisionId, current_revision_id: revisionId })
    .where(eq(customReports.id, id));
  return { id, revisionId };
}

async function seedRun(
  report: { id: string; revisionId: string },
  projectId: string,
  options: Readonly<{ windowTo?: number; sensitive?: boolean; startedAt?: number }> = {},
): Promise<string> {
  const id = `crr_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const to = options.windowTo ?? NOW;
  await env.db.insert(customReportRuns).values({
    id,
    project_id: projectId,
    report_id: report.id,
    revision_id: report.revisionId,
    kind: 'scheduled',
    window_from: new Date(to - DAY_MS).toISOString(),
    window_to: new Date(to).toISOString(),
    started_at: new Date(options.startedAt ?? to).toISOString(),
    finished_at: new Date(options.startedAt ?? to).toISOString(),
    status: 'ok',
    rows: 1,
    bytes: 40,
    sensitive: options.sensitive ?? false,
    estimated: true,
    result: {
      columns: [
        { name: 'path', type: 'string' },
        { name: 'hits', type: 'number' },
      ],
      rows: [['/private/page', 3]],
    },
  });
  return id;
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

    const report = await createReport(h, user.jwt, project.id, {
      name: 'agent-files',
      sql: COWORKER_SQL,
      tier: '1h',
      window: '7d',
    });
    expect((await reportRow(report.id)).state).toBe('draft');

    // Preview: one unit of the user window, at most 100 rows, the forced predicates first.
    const beforeBegin = h.budget.calls.begin;
    const preview = await call(
      h,
      user.jwt,
      'POST',
      `/projects/${project.id}/reports/${report.id}/preview`,
      {
        window: '1h',
      },
    );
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
    const submitted = await call(
      h,
      user.jwt,
      'POST',
      `/projects/${project.id}/reports/${report.id}/submit`,
    );
    expect(submitted.status).toBe(200);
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

    // The scheduled run at its slot, with formula-like text in a string cell.
    fake.answer = () =>
      Response.json({
        data: [
          { c1: '=HYPERLINK("x")', c2: 'Bot, "quoted"', c3: '-5' },
          { c1: '/docs/a', c2: '@agent', c3: '7' },
        ],
      });
    await env.db
      .update(customReports)
      .set({ next_run_at: new Date(HOUR + 5 * MINUTE_MS).toISOString() })
      .where(eq(customReports.id, report.id));
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(3);
    expect(fake.tier2[2]).toContain("timestamp < toDateTime ( '2026-12-14 10:05:00' )");
    expect(fake.tier2[2]).toContain('LIMIT 10000 FORMAT JSON');
    const scheduled = (await runsOf(report.id)).filter((run) => run.kind === 'scheduled');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({ status: 'ok', rows: 2, sensitive: true, estimated: true });
    expect(Date.parse((await reportRow(report.id)).next_run_at ?? '')).toBeGreaterThan(
      HOUR + 5 * MINUTE_MS,
    );

    const csv = await call(
      h,
      user.jwt,
      'GET',
      `/projects/${project.id}/reports/${report.id}/runs/latest?format=csv`,
    );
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
    const json = await call(
      h,
      user.jwt,
      'GET',
      `/projects/${project.id}/reports/${report.id}/runs/latest?format=json`,
    );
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
  });

  it('a reader can view and export but not create, preview or submit', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const reader = await createTestUser(env.db, 'reader');
    await env.db
      .insert(projectMembers)
      .values({ project_id: project.id, user_id: reader.id, role: 'reader' });
    const report = await seedActive(project.id, { name: 'status' });
    await seedRun(report, project.id);
    expect((await call(h, reader.jwt, 'GET', `/projects/${project.id}/reports`)).status).toBe(200);
    expect(
      (
        await call(
          h,
          reader.jwt,
          'GET',
          `/projects/${project.id}/reports/${report.id}/runs/latest?format=csv`,
        )
      ).status,
    ).toBe(200);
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
    expect(
      (await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${report.id}/pause`))
        .status,
    ).toBe(200);
  });
});

describe('scoping', () => {
  it('answers 404 for a report or run ID from another project or report', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const other = await createTestProject(env.db, user.id);
    const first = await seedActive(project.id, { name: 'first' });
    const second = await seedActive(project.id, { name: 'second' });
    const run = await seedRun(first, project.id);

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
    }
    // Another account is refused at the project, like every project route.
    const stranger = await createTestUser(env.db, 'stranger');
    expect(
      (
        await call(
          h,
          stranger.jwt,
          'GET',
          `/projects/${project.id}/reports/${first.id}/runs/${run}`,
        )
      ).status,
    ).toBe(403);
    expect((await reportRow(first.id)).name).toBe('first');
    expect(
      (await call(h, user.jwt, 'GET', `/projects/${project.id}/reports/${first.id}/runs/${run}`))
        .status,
    ).toBe(200);
  });
});

describe('per-owner caps', () => {
  it('counts previews and submits per owner across 100 projects; another owner is unaffected', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('free');
    const projectIds = [project.id];
    for (let index = 1; index < 100; index++) {
      projectIds.push((await createTestProject(env.db, user.id)).id);
    }
    const reports: Array<{ projectId: string; id: string }> = [];
    for (const projectId of projectIds.slice(0, 12)) {
      const report = await createReport(h, user.jwt, projectId, {
        name: 'status',
        sql: STATUS_SQL,
      });
      reports.push({ projectId, id: report.id });
    }
    const statuses: Array<number> = [];
    for (const report of reports.slice(0, 11)) {
      const response = await call(
        h,
        user.jwt,
        'POST',
        `/projects/${report.projectId}/reports/${report.id}/preview`,
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([...Array.from({ length: 10 }, () => 200), 429]);

    // Deleting a report or a project does not give the quota back.
    await call(h, user.jwt, 'DELETE', `/projects/${reports[0].projectId}/reports/${reports[0].id}`);
    expect(
      (
        await call(
          h,
          user.jwt,
          'POST',
          `/projects/${reports[1].projectId}/reports/${reports[1].id}/preview`,
        )
      ).status,
    ).toBe(429);

    const submits: Array<number> = [];
    for (const report of reports.slice(1, 7)) {
      submits.push(
        (
          await call(
            h,
            user.jwt,
            'POST',
            `/projects/${report.projectId}/reports/${report.id}/submit`,
          )
        ).status,
      );
    }
    expect(submits).toEqual([200, 200, 200, 200, 200, 429]);

    const list = await call(h, user.jwt, 'GET', `/projects/${project.id}/reports`);
    expect((await list.json<{ usage: unknown }>()).usage).toMatchObject({
      plan: 'free',
      reports: 2,
      tiers: ['1h', '1d'],
      previewsLeft: 0,
      submitsLeft: 0,
    });

    const second = await owner('free');
    const theirs = await createReport(h, second.user.jwt, second.project.id, {
      name: 'status',
      sql: STATUS_SQL,
    });
    expect(
      (
        await call(
          h,
          second.user.jwt,
          'POST',
          `/projects/${second.project.id}/reports/${theirs.id}/preview`,
        )
      ).status,
    ).toBe(200);
  });

  it('auto-approves within the plan and queues the third report of a free owner', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('free');
    const states: Array<string> = [];
    for (let index = 0; index < 3; index++) {
      const projectId = index === 0 ? project.id : (await createTestProject(env.db, user.id)).id;
      const report = await createReport(h, user.jwt, projectId, {
        name: 'status',
        sql: STATUS_SQL,
      });
      expect(
        (await call(h, user.jwt, 'POST', `/projects/${projectId}/reports/${report.id}/submit`))
          .status,
      ).toBe(200);
      await h.tick(HOUR + (2 + 5 * index) * MINUTE_MS);
      states.push((await reportRow(report.id)).state);
    }
    expect(states).toEqual(['active', 'active', 'pending']);

    // A 5m tier is not on the free plan: refused at submit.
    const fast = await createReport(h, user.jwt, project.id, {
      name: 'fast',
      sql: STATUS_SQL,
      tier: '5m',
      window: '24h',
    });
    const refused = await call(
      h,
      user.jwt,
      'POST',
      `/projects/${project.id}/reports/${fast.id}/submit`,
    );
    expect(refused.status).toBe(422);
  });

  it('resumes a report without waiting on a scheduler that never answers the Tier 2 poke', async () => {
    fakeAnalytics();
    const h = harness();
    const { user, project } = await owner('pro');
    const { id } = await seedActive(project.id);
    const paused = await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${id}/pause`);
    expect(paused.status).toBe(200);
    const signals: Array<AbortSignal | undefined> = [];
    const forward = h.bindings.INSIGHTS_SCHEDULER as {
      get: () => { fetch: (url: string, init?: RequestInit) => Promise<Response> };
    };
    const stalled = {
      ...h,
      bindings: {
        ...h.bindings,
        INSIGHTS_SCHEDULER: {
          idFromName: (name: string) => ({ name }),
          get: () => ({
            fetch: (url: string, init?: RequestInit) => {
              if (!url.endsWith('/tier2')) {
                return forward.get().fetch(url, init);
              }
              signals.push(init?.signal ?? undefined);
              return new Promise<Response>(() => {});
            },
          }),
        },
      },
    };

    const resumed = await call(
      stalled,
      user.jwt,
      'POST',
      `/projects/${project.id}/reports/${id}/resume`,
    );

    expect(resumed.status).toBe(200);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect((await reportRow(id)).state).toBe('active');
  });

  it('an owner resume or pause never clears an administrator pause made meanwhile', async () => {
    const { project } = await owner('pro');
    const { id } = await seedActive(project.id);
    const active = await reportRow(id);
    const ownerPaused = await pauseReport(env.db, active, 'owner');
    expect(ownerPaused.paused_reason).toBe('owner');

    // The administrator pauses while the owner's resume waits on admission.
    await expect(
      resumeReport(env.db, {
        report: ownerPaused,
        asAdmin: false,
        now: NOW,
        admission: async () => {
          await pauseReport(env.db, await reportRow(id), 'admin');
          return { ok: true };
        },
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
    const { user, project } = await owner('pro');
    const ids: Array<string> = [];
    for (let index = 0; index < 3; index++) {
      ids.push((await seedActive(project.id, { approvedAt: NOW - (3 - index) * HOUR_MS })).id);
    }
    await env.db.update(users).set({ plan: 'free' }).where(eq(users.id, user.id));
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
    await h.tick(HOUR + 2 * MINUTE_MS);
    const rows = await Promise.all(ids.map(reportRow));
    expect(rows.map((row) => row.paused_reason)).toEqual([null, null, 'over_cap']);
    expect(rows.map((row) => row.state)).toEqual(['active', 'active', 'paused']);
    // The two that fit ran; the paused one did not.
    expect((await runsOf(ids[0])).map((run) => run.status)).toEqual(['ok']);
    expect(await runsOf(ids[2])).toEqual([]);
    // Resume is refused while it still does not fit.
    const resumed = await call(
      h,
      user.jwt,
      'POST',
      `/projects/${project.id}/reports/${ids[2]}/resume`,
    );
    expect(resumed.status).toBe(422);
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
    const report = await createReport(h, user.jwt, project.id, { name: 'status', sql: STATUS_SQL });
    await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${report.id}/submit`);
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect((await reportRow(report.id)).state).toBe('pending');
    const firstRevision = report.currentRevisionId;

    // The owner changes the SQL and submits again: the first revision is stale.
    const patched = await call(
      h,
      user.jwt,
      'PATCH',
      `/projects/${project.id}/reports/${report.id}`,
      {
        sql: 'SELECT method, count() AS hits FROM requests GROUP BY method',
      },
    );
    expect(patched.status).toBe(200);
    const secondRevision = (await patched.json<{ revision: { id: string } }>()).revision.id;
    await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${report.id}/submit`);
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect((await reportRow(report.id)).state).toBe('pending');

    const fields = { tier: '1d', window: '30d', rowCap: '500' };
    const stale = await adminPost(
      h,
      admin.adminJwt,
      `/admin/insights/reports/${report.id}/revisions/${firstRevision}/approve`,
      fields,
    );
    expect(stale.status).toBe(409);
    expect((await reportRow(report.id)).approved_revision_id).toBeNull();

    const approved = await adminPost(
      h,
      admin.adminJwt,
      `/admin/insights/reports/${report.id}/revisions/${secondRevision}/approve`,
      fields,
    );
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

    // A second approval of the same revision is stale too (it is no longer pending).
    expect(
      (
        await adminPost(
          h,
          admin.adminJwt,
          `/admin/insights/reports/${report.id}/revisions/${secondRevision}/reject`,
          { note: 'too late' },
        )
      ).status,
    ).toBe(409);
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
    expect(
      (await adminPost(h, admin.adminJwt, `/admin/insights/reports/${report.id}/pause`, {})).status,
    ).toBe(302);
    expect(
      (await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${report.id}/resume`))
        .status,
    ).toBe(403);
  });

  it('a platform admin’s own submission auto-approves on a self-hosted platform', async () => {
    fakeAnalytics();
    const h = harness({ bindings: { PLATFORM_INSTALLATION_ID: 'installation-test' } });
    const { user, project } = await owner('free', 'admin');
    const report = await createReport(h, user.jwt, project.id, { name: 'status', sql: STATUS_SQL });
    await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${report.id}/submit`);
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect((await reportRow(report.id)).state).toBe('active');
  });

  it('saves per-plan caps that the next check reads', async () => {
    fakeAnalytics();
    const h = harness();
    const admin = await createTestUser(env.db, 'caps-admin', 'github', undefined, 'free', 'admin');
    const response = await adminPost(h, admin.adminJwt, '/admin/insights/caps', {
      planId: 'free',
      reports: '1',
      'tier:1d': 'yes',
      runsPerDay: '10',
      previewsPerHour: '2',
      submitsPerHour: '1',
    });
    expect(response.status).toBe(302);
    const { user, project } = await owner('free');
    const list = await call(h, user.jwt, 'GET', `/projects/${project.id}/reports`);
    expect((await list.json<{ usage: unknown }>()).usage).toMatchObject({
      reports: 1,
      tiers: ['1d'],
      runsPerDay: 10,
      previewsPerHour: 2,
      submitsPerHour: 1,
    });
  });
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
      await seedActive(project.id, { tier: '5m', nextRunAt: HOUR });
    }
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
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
    const h = harness({ capacity: { tier2Per5Min: 3 } });
    const busy = await owner('pro');
    const quiet = await owner('pro');
    const busyIds: Array<string> = [];
    for (let index = 0; index < 8; index++) {
      busyIds.push(
        (await seedActive(busy.project.id, { tier: '1h', nextRunAt: HOUR - MINUTE_MS * 10 })).id,
      );
    }
    const quietReport = await seedActive(quiet.project.id, { tier: '1h', nextRunAt: HOUR });
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(3);
    expect(h.state().lastTick?.tier2).toMatchObject({ share: 3, calls: 3, ok: 3 });
    expect((await runsOf(quietReport.id)).map((run) => run.status)).toEqual(['ok']);
    // Tier 2 calls have their own record: they do not count against the Insights soft cap.
    expect(h.state().tier2.calls).toEqual([[HOUR + 2 * MINUTE_MS, 3]]);
    expect(h.state().calls.reduce((sum, [, calls]) => sum + calls, 0)).toBe(fake.insights.length);
  });

  it('skips a run that missed its slot by more than one period, then runs the current slot', async () => {
    fakeAnalytics();
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedActive(project.id, { tier: '5m', nextRunAt: HOUR - 30 * MINUTE_MS });
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
    await h.tick(HOUR + 2 * MINUTE_MS);
    const runs = await runsOf(report.id);
    const byWindow = [...runs].sort((a, b) => Date.parse(a.window_to) - Date.parse(b.window_to));
    expect(byWindow.map((run) => [run.status, run.window_to])).toEqual([
      ['skipped', '2026-12-14 09:30:00+00'],
      ['ok', '2026-12-14 10:00:00+00'],
    ]);
    expect((await reportRow(report.id)).next_run_at).toBe('2026-12-14 10:05:00+00');
  });

  it('pauses a report after 5 failed runs in a row', async () => {
    const fake = fakeAnalytics(() => new Response('bad', { status: 500 }));
    const h = harness();
    const { project } = await owner('pro');
    const report = await seedActive(project.id, { tier: '5m', nextRunAt: HOUR });
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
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
    const report = await seedActive(project.id, { tier: '1h', nextRunAt: HOUR });
    const revisionId = `crv_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
    await env.db.insert(customReportRevisions).values({
      id: revisionId,
      project_id: project.id,
      report_id: report.id,
      void_sql: STATUS_SQL,
      compiled_sql: '(seeded)',
      columns: [],
      sensitive_columns: [],
      tier: '1h',
      window_seconds: 86_400,
    });
    await env.db
      .update(customReports)
      .set({ state: 'estimating', paused_reason: 'admin', current_revision_id: revisionId })
      .where(eq(customReports.id, report.id));
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toHaveLength(1);
    expect(fake.tier2[0]).toContain('_sample_interval ) AS c2 FROM');
    expect((await runsOf(report.id)).map((run) => run.kind)).toEqual(['estimate']);
    expect(await reportRow(report.id)).toMatchObject({ paused_reason: 'admin' });
  });

  it('a quiet tick without a poke or a due run opens no Tier 2 work', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { project } = await owner('pro');
    await seedActive(project.id, { tier: '1h', nextRunAt: HOUR });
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
    const report = await createReport(h, user.jwt, project.id, { name: 'status', sql: STATUS_SQL });
    await call(h, user.jwt, 'POST', `/projects/${project.id}/reports/${report.id}/preview`);
    const seeded = await seedActive(project.id, { name: 'seeded' });
    await seedRun(seeded, project.id);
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
    const report = await seedActive(project.id, { name: 'old' });
    await seedRun(report, project.id, { windowTo: NOW - 92 * DAY_MS });
    const recent = await seedActive(project.id, { name: 'recent' });
    const kept = await seedRun(recent, project.id, { windowTo: NOW - 90 * DAY_MS });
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
    const latest = await call(
      h,
      user.jwt,
      'GET',
      `/projects/${project.id}/reports/${report.id}/runs/latest`,
    );
    expect(latest.status).toBe(404);
    expect((await latest.json<{ error: string }>()).error).toBe('no recent result');
  });

  it('keeps 30 scheduled runs and the result of the newest 3 previews per report', async () => {
    const { project } = await owner('pro');
    const report = await seedActive(project.id);
    for (let index = 0; index < 33; index++) {
      await seedRun(report, project.id, {
        startedAt: NOW - index * HOUR_MS,
        windowTo: NOW - index * HOUR_MS,
      });
    }
    for (let index = 0; index < 5; index++) {
      await env.db.insert(customReportRuns).values({
        id: `crr_preview${index}`,
        project_id: project.id,
        report_id: report.id,
        revision_id: report.revisionId,
        kind: 'preview',
        window_from: new Date(NOW - HOUR_MS).toISOString(),
        window_to: new Date(NOW).toISOString(),
        started_at: new Date(NOW - index * MINUTE_MS).toISOString(),
        status: 'ok',
        result: { columns: [], rows: [] },
      });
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
    const sensitive = await seedActive(project.id, {
      name: 'paths',
      sql: 'SELECT path, count() AS hits FROM requests GROUP BY path',
      sensitive: ['path'],
    });
    const run = await seedRun(sensitive, project.id, { sensitive: true });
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
    const report = await seedActive(project.id, {
      sql: 'SELECT path, count() AS hits FROM requests GROUP BY path',
      sensitive: ['path'],
    });
    await h.scheduler.fetch(new Request('https://insights-scheduler/tier2', { method: 'POST' }));
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.tier2).toEqual([]);
    const [run] = await runsOf(report.id);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('not recorded on this platform');
  });
});

describe('plans:insights-caps', () => {
  it('a stored entry overrides the plan defaults field by field', async () => {
    const h = harness();
    await setPlatformSetting(env.db, INSIGHTS_CAPS_SETTING, {
      pro: { reports: 1, previewsPerHour: 1 },
    });
    const { user, project } = await owner('pro');
    const list = await call(h, user.jwt, 'GET', `/projects/${project.id}/reports`);
    expect((await list.json<{ usage: unknown }>()).usage).toMatchObject({
      reports: 1,
      previewsPerHour: 1,
      submitsPerHour: 20,
      runsPerDay: 2000,
    });
  });
});
