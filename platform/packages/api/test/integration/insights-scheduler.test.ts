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
import { INSIGHTS_CAPACITY_SETTING } from '../../src/analytics/insights/capacity.ts';
import { INSIGHT_LATENCY_BOUNDS_MS } from '../../src/analytics/insights/core-query.ts';
import type { CoreRow } from '../../src/analytics/insights/core-query.ts';
import type { ShardRange } from '../../src/analytics/insights/core-query.ts';
import { writeCoreRows } from '../../src/analytics/insights/core-writer.ts';
import { writeDimsRecords } from '../../src/analytics/insights/dims-writer.ts';
import { buildDims } from '../../src/analytics/insights/lists.ts';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  TICK_MS,
  newShard,
} from '../../src/analytics/insights/plan.ts';
import { InsightsScheduler, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsState } from '../../src/analytics/insights/scheduler.ts';
import { customReportRevisions, customReports } from '../../src/analytics/schema.ts';
import { readBudget } from '../../src/cloudflare-read-budget.ts';
import { scheduled } from '../../src/index.ts';
import { setPlatformSetting } from '../../src/platform-settings.ts';
import { insightCore, insightDims, projects } from '../../src/schema.ts';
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
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A whole hour, so tick slot 0 is HOUR + 2 min. */
const HOUR = Date.UTC(2026, 11, 14, 10);
const QUERY_LIMIT_TOO_LARGE =
  'Resource limit: Your query result is too large. Try adding a LIMIT clause or narrowing your query.';

async function twoProjects() {
  const owner = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
  const first = await createTestProject(env.db, owner.id);
  const second = await createTestProject(env.db, owner.id);
  return [first.id, second.id] as const;
}

// ---------------------------------------------------------------------------
// A fake Analytics Engine: it keeps request events and answers the CORE query
// the scheduler sends, honouring its window, grain, shard and preview filter.
// ---------------------------------------------------------------------------

type FakeEvent = {
  project: string;
  at: number;
  type?: string;
  deploy?: string;
  status?: string;
  latency?: number;
  preview?: boolean;
  bot?: boolean;
};

/** The text after `marker` up to the next `'`. */
function quotedAfter(text: string, marker: string): string | null {
  const start = text.indexOf(marker);
  if (start < 0) {
    return null;
  }
  const from = start + marker.length;
  return text.slice(from, text.indexOf("'", from));
}

function analyticsDate(text: string | null): number {
  return Date.parse(`${(text ?? '').replace(' ', 'T')}Z`);
}

function answerCore(events: ReadonlyArray<FakeEvent>, query: string) {
  const grain = query.includes(', 3600) * 3600') ? 3600 : 300;
  const from = analyticsDate(quotedAfter(query, "timestamp >= toDateTime('"));
  const to = analyticsDate(quotedAfter(query, "timestamp < toDateTime('"));
  const lo = quotedAfter(query, "blob1 >= '");
  const hi = quotedAfter(query, "blob1 < '");
  const withoutPreview = query.includes('double10 = 0');
  const groups = new Map<string, Array<FakeEvent>>();
  for (const event of events) {
    if (event.at < from || event.at >= to) {
      continue;
    }
    if ((lo !== null && event.project < lo) || (hi !== null && event.project >= hi)) {
      continue;
    }
    if (withoutPreview && event.preview) {
      continue;
    }
    const bucket = Math.floor(event.at / 1000 / grain) * grain;
    const key = JSON.stringify([event.project, bucket, event.type ?? 'ssr', event.deploy ?? '']);
    groups.set(key, [...(groups.get(key) ?? []), event]);
  }
  return [...groups.entries()].map(([key, group]) => {
    const [project, bucket, type, deploy] = JSON.parse(key) as [string, number, string, string];
    const latencies = group.map((event) => event.latency ?? 10).sort((a, b) => a - b);
    const row: Record<string, unknown> = {
      c_project: project,
      c_bucket: String(bucket),
      c_type: type,
      c_deploy: deploy,
      m_req: group.length,
      m_s404: group.filter((event) => event.status === '404').length,
      m_s4: group.filter((event) => (event.status ?? '200').startsWith('4')).length,
      m_bot_req: group.filter((event) => event.bot).length,
      m_p50: latencies[Math.floor((latencies.length - 1) / 2)],
      m_p95: latencies[Math.floor((latencies.length - 1) * 0.95)],
    };
    INSIGHT_LATENCY_BOUNDS_MS.forEach((bound, index) => {
      row[`h${index + 1}`] = latencies.filter((latency) => latency < bound).length;
    });
    return row;
  });
}

type FakeAnalytics = {
  events: Array<FakeEvent>;
  queries: Array<string>;
  /** Answers sent before the fake computes one, in order. */
  queued: Array<() => Response>;
};

function fakeAnalytics(): FakeAnalytics {
  const fake: FakeAnalytics = { events: [], queries: [], queued: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith('/analytics_engine/sql')) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const query = String(init?.body);
    fake.queries.push(query);
    const queued = fake.queued.shift();
    if (queued) {
      return queued();
    }
    // D1-D5 answers are covered by insights-dims.test.ts; here they are empty.
    return Response.json(
      { data: query.includes('AS m_p50') ? answerCore(fake.events, query) : [] },
      { headers: { ratelimit: '"default";r=1199;t=1', 'x-abr-multiplier': '1' } },
    );
  });
  return fake;
}

// ---------------------------------------------------------------------------
// The Durable Object, with in-memory storage and the shared counter double.
// ---------------------------------------------------------------------------

type Harness = {
  scheduler: InsightsScheduler;
  storage: Map<string, unknown>;
  alarm: () => number | null;
  setAlarm: (at: number | null) => void;
  budget: ReadBudgetDouble;
  bindings: Record<string, unknown>;
  state: () => InsightsState;
};

/** A state whose launch backfill is done, so only the regular lanes run. */
function backfilledState(shards: Array<ShardRange> = [{ lo: null, hi: null }]): InsightsState {
  const state = emptyInsightsState();
  state.shards = shards.map((range) => ({
    ...newShard(range),
    dailyThrough: Math.floor(HOUR / DAY_MS) * DAY_MS,
  }));
  return state;
}

function harness(overrides: Record<string, unknown> = {}): Harness {
  const storage = new Map<string, unknown>([['insights:state', backfilledState()]]);
  let alarm: number | null = null;
  const budget = readBudgetNamespace();
  const bindings: Record<string, unknown> = {
    ...env,
    SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
    ...overrides,
  };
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
  return {
    scheduler: new InsightsScheduler(ctx as unknown as DurableObjectState, bindings as never),
    storage,
    alarm: () => alarm,
    setAlarm: (at) => {
      alarm = at;
    },
    budget,
    bindings,
    state: () => storage.get('insights:state') as InsightsState,
  };
}

async function tickAt(h: Harness, at: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  await h.scheduler.alarm();
}

async function coreRows(grain: '5m' | '1h') {
  return env.db
    .select()
    .from(insightCore)
    .where(eq(insightCore.grain, grain))
    .orderBy(insightCore.project_id, insightCore.bucket_start);
}

// ---------------------------------------------------------------------------

describe('insight_core upsert', () => {
  function row(projectId: string, requests: number): CoreRow {
    const measures = Object.fromEntries(
      [
        'requests',
        'bytes',
        'views',
        'visits',
        'bot_requests',
        'bot_views',
        's4xx',
        's404',
        'bot_s4xx',
        's5xx',
        'platform_failures',
        'cache_hit',
        'cache_stale',
        'cache_miss',
        'cache_bypass',
        'cache_storage',
      ].map((name) => [name, 0]),
    ) as CoreRow['measures'];
    return {
      projectId,
      bucketStart: HOUR,
      type: 'ssr',
      deployId: 'v1',
      measures: { ...measures, requests },
      p50: 12,
      p95: 40,
      bins: [requests, 0, 0],
    };
  }

  async function xmins() {
    const result = await env.db.execute<{ project_id: string; xmin: string }>(
      sql`SELECT project_id, xmin::text AS xmin FROM insight_core ORDER BY project_id`,
    );
    return result.rows;
  }

  it('drops unknown and deleting projects and writes no tuple for an unchanged bucket', async () => {
    const [kept, deleting] = await twoProjects();
    await env.db.update(projects).set({ status: 'deleting' }).where(eq(projects.id, deleting));
    const rows = [row(kept, 5), row(deleting, 5), row('proj_zzzzzzzzzzzz', 5)];

    expect(await writeCoreRows(env.db, '5m', rows)).toBe(1);
    const before = await xmins();
    expect(before.map((entry) => entry.project_id)).toEqual([kept]);

    // The same bucket again: nothing changes, not even the tuple.
    expect(await writeCoreRows(env.db, '5m', rows)).toBe(0);
    expect(await xmins()).toEqual(before);

    // Late rows change the count: the row is rewritten.
    expect(await writeCoreRows(env.db, '5m', [row(kept, 7)])).toBe(1);
    const after = await xmins();
    expect(after[0].xmin).not.toBe(before[0].xmin);
    const [stored] = await coreRows('5m');
    expect(stored).toMatchObject({ requests: 7, p50_ms: 12, deploy_id: 'v1', type: 'ssr' });
    expect(stored.latency_bins).toEqual([7, 0, 0]);
  });

  it('opens no transaction for no rows', async () => {
    const { queries } = await captureQueries(env.db, () => writeCoreRows(env.db, '5m', []));
    expect(queries).toEqual([]);
  });

  it('is removed with its project', async () => {
    const [projectId] = await twoProjects();
    await writeCoreRows(env.db, '1h', [row(projectId, 3)]);
    await env.db.delete(projects).where(eq(projects.id, projectId));
    expect(await coreRows('1h')).toEqual([]);
  });
});

describe('InsightsScheduler', () => {
  it('reads nothing while the platform is staged, and looks again in 10 minutes', async () => {
    const fake = fakeAnalytics();
    const h = harness({ PLATFORM_TRAFFIC_STATE: 'staging' });
    await tickAt(h, HOUR + 2 * MINUTE_MS);
    expect(fake.queries).toEqual([]);
    expect(h.alarm()).toBe(HOUR + 12 * MINUTE_MS);
  });

  it('reads nothing while the installation is disabled', async () => {
    const fake = fakeAnalytics();
    const h = harness({ PLATFORM_INSTALLATION_ID: 'installation' });
    const { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } = await import('@void/platform');
    await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
    await tickAt(h, HOUR + 2 * MINUTE_MS);
    expect(fake.queries).toEqual([]);
    await env.ROUTING.delete(PLATFORM_DISABLED_KEY);
  });

  it('a tick with no traffic opens no Postgres connection', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    const { queries } = await captureQueries(env.db, () => tickAt(h, HOUR + 2 * MINUTE_MS));
    expect(queries).toEqual([]);
    // CORE and the slot-0 bundle (SETTLE + D1-D5) ran and moved their watermarks.
    expect(fake.queries).toHaveLength(7);
    expect(h.state().shards[0]).toMatchObject({
      coreThrough: HOUR,
      settleThrough: HOUR,
      dimsThrough: HOUR,
    });
    expect(h.alarm()).toBe(HOUR + 7 * MINUTE_MS);
  });

  it('writes 5m rows from CORE and the exact hour from SETTLE, without preview traffic', async () => {
    const [first, second] = await twoProjects();
    const fake = fakeAnalytics();
    fake.events.push(
      // The closed hour 09:00-10:00.
      { project: first, at: HOUR - 50 * MINUTE_MS, latency: 4 },
      { project: first, at: HOUR - 20 * MINUTE_MS, latency: 8, status: '404' },
      { project: first, at: HOUR - 20 * MINUTE_MS, preview: true, status: '500' },
      { project: second, at: HOUR - 40 * MINUTE_MS, type: 'api', deploy: 'v2', latency: 30 },
      // The last 15 minutes, re-read by CORE.
      { project: first, at: HOUR - 12 * MINUTE_MS, latency: 2 },
      { project: first, at: HOUR - 11 * MINUTE_MS, latency: 6 },
      { project: second, at: HOUR - 2 * MINUTE_MS, preview: true },
      { project: second, at: HOUR - MINUTE_MS, type: 'api', deploy: 'v2', latency: 50 },
    );
    const h = harness();
    await tickAt(h, HOUR + 2 * MINUTE_MS);

    for (const query of fake.queries) {
      expect(query).toContain("WHERE blob2 != 'browser' AND double10 = 0");
    }
    const fiveMinute = await coreRows('5m');
    expect(
      fiveMinute.map((entry) => [entry.project_id, entry.bucket_start, entry.requests]),
    ).toEqual([
      [first, '2026-12-14 09:45:00+00', 2],
      [second, '2026-12-14 09:55:00+00', 1],
    ]);
    const hourly = await coreRows('1h');
    expect(
      hourly.map((entry) => ({
        project: entry.project_id,
        type: entry.type,
        deploy: entry.deploy_id,
        requests: entry.requests,
        s404: entry.s404,
      })),
    ).toEqual([
      { project: first, type: 'ssr', deploy: '', requests: 4, s404: 1 },
      { project: second, type: 'api', deploy: 'v2', requests: 2, s404: 0 },
    ]);
    for (const entry of [...fiveMinute, ...hourly]) {
      expect(entry.latency_bins.reduce((sum, count) => sum + count, 0)).toBe(entry.requests);
    }
    // Both projects have their first core rows now: the new-project pass
    // (D1-D4 over one IN list) runs on this 15-minute boundary.
    expect(h.state().lastTick).toMatchObject({
      calls: 11,
      core: { ok: 1, failed: 0 },
      settle: { ok: 1, failed: 0 },
      dims: { ok: 5, failed: 0 },
      newProjects: { ok: 4, failed: 0 },
      held: null,
    });
    expect(
      h
        .state()
        .newProjects.map((entry) => entry.id)
        .sort(),
    ).toEqual([first, second].sort());
  });

  it('stops when the scheduled window is full and never takes the user window', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 2 * MINUTE_MS);
    const budget = readBudget(h.bindings as never);
    expect(await budget.beginScheduled(150)).toEqual({ status: 'granted' });

    await h.scheduler.alarm();
    expect(fake.queries).toEqual([]);
    expect(h.state().lastTick?.held).toBe('budget');
    // One retry 30 s later, then the regular cadence.
    expect(h.alarm()).toBe(HOUR + 2 * MINUTE_MS + 30_000);
    expect(await budget.begin(300)).toEqual({ status: 'granted' });
  });

  it('pauses for Retry-After on a token 429 and blocks user reads too', async () => {
    const fake = fakeAnalytics();
    fake.queued.push(
      () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '400' } }),
    );
    const h = harness();
    const now = HOUR + 2 * MINUTE_MS;
    await tickAt(h, now);
    expect(fake.queries).toHaveLength(1);
    expect(h.state().pausedUntil).toBe(now + 400_000);
    expect(h.alarm()).toBe(now + 400_000);
    expect(h.state().lastTick?.held).toBe('blocked');
    // The block sits in the shared counter, so a user read is refused.
    const user = readBudget({ SANDBOX_CONCURRENCY_COUNTER: h.budget.namespace });
    expect(await user.begin(1)).toMatchObject({ status: 'refused' });

    // An early alarm (a poke) during the pause makes no call.
    await tickAt(h, now + 60_000);
    expect(fake.queries).toHaveLength(1);
    expect(h.alarm()).toBe(now + 400_000);
  });

  it('splits a shard that answers too large and retries both halves once', async () => {
    const [first] = await twoProjects();
    const fake = fakeAnalytics();
    fake.events.push({ project: first, at: HOUR - 3 * MINUTE_MS });
    fake.queued.push(() => new Response(QUERY_LIMIT_TOO_LARGE, { status: 429 }));
    const h = harness();
    await tickAt(h, HOUR + 7 * MINUTE_MS);

    // CORE failed whole, then ran as two halves; slot 1 has no SETTLE for 2 shards.
    expect(fake.queries).toHaveLength(3);
    expect(fake.queries[1]).toContain("AND blob1 < 'proj_i000' GROUP BY");
    expect(fake.queries[2]).toContain("AND blob1 >= 'proj_i000' GROUP BY");
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([
      [null, 'proj_i000'],
      ['proj_i000', null],
    ]);
    expect(h.state().lastTick?.splits).toBe(1);
    expect((await coreRows('5m')).map((entry) => entry.requests)).toEqual([1]);
    // A query-limit 429 blocks nothing.
    expect(h.state().pausedUntil).toBe(0);
  });

  it('recovers a killed alarm on the hourly poke and catches up inside the lane cap', async () => {
    const [first] = await twoProjects();
    const fake = fakeAnalytics();
    const h = harness();
    await tickAt(h, HOUR + 2 * MINUTE_MS);
    expect(h.state().shards[0].coreThrough).toBe(HOUR);

    // The alarm dies for 3 hours while traffic keeps coming.
    h.setAlarm(null);
    for (let minute = 10; minute < 180; minute += 20) {
      fake.events.push({ project: first, at: HOUR + minute * MINUTE_MS });
    }
    const later = HOUR + 3 * HOUR_MS + 2 * MINUTE_MS;
    vi.setSystemTime(later);
    await setPlatformSetting(env.db, INSIGHTS_CAPACITY_SETTING, { catchupPer5Min: 2 });
    const response = await scheduled(
      {} as ScheduledController,
      { ...h.bindings, INSIGHTS_SCHEDULER: schedulerNamespace(h) } as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    expect(response).toBeUndefined();
    // The poke armed the alarm and stored the capacity.
    expect(h.alarm()).not.toBeNull();
    expect(h.storage.get('insights:capacity')).toMatchObject({ catchupPer5Min: 2 });

    fake.queries.length = 0;
    await tickAt(h, later);
    const shard = h.state().shards[0];
    // CORE + the bundle (SETTLE + D1-D5) for the current boundary, the
    // new-project pass (D1-D4; the project's first core row is new), then 2
    // catch-up calls (the lane cap). A DIMS hour needs 5 calls, so it waits.
    expect(fake.queries).toHaveLength(13);
    expect(h.state().lastTick?.newProjects).toEqual({ ok: 4, failed: 0 });
    expect(h.state().lastTick?.catchUp).toEqual({ ok: 2, failed: 0 });
    expect(shard.missingCore).toEqual([]);
    expect(shard.missingSettle).toEqual([]);
    expect(shard.missingDims).toEqual([[HOUR, HOUR + 2 * HOUR_MS]]);
    const fiveMinute = await coreRows('5m');
    expect(fiveMinute.reduce((sum, entry) => sum + entry.requests, 0)).toBe(9);
    const hourly = await coreRows('1h');
    expect(hourly.map((entry) => entry.requests)).toEqual([3, 3, 3]);
  });

  it('catches up a missed hour at the 24 h edge whole, never a clipped part of it', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    // Up to date, except one hour that is about to leave the 24 h horizon.
    const edge: [number, number] = [HOUR - DAY_MS, HOUR - DAY_MS + HOUR_MS];
    const state = backfilledState();
    Object.assign(state.shards[0], {
      coreThrough: HOUR,
      settleThrough: HOUR,
      dimsThrough: HOUR,
      missingSettle: [edge],
      missingDims: [edge],
    });
    h.storage.set('insights:state', state);
    // The 5-minute horizon is now HOUR - 24 h + 5 min, inside the edge hour.
    const now = HOUR + 7 * MINUTE_MS;
    await tickAt(h, now);

    expect(h.state().lastTick?.at).toBe(now);
    expect(h.state().lastTick?.catchUp).toEqual({ ok: 6, failed: 0 });
    const from = "timestamp >= toDateTime('2026-12-13 10:00:00')";
    const settle = fake.queries.filter((query) => query.includes(', 3600) * 3600'));
    expect(settle).toHaveLength(1);
    expect(settle[0]).toContain(from);
    // D1-D5 read the whole hour too, so the 1h row they write is final.
    const dims = fake.queries.filter((query) => !query.includes('AS m_p50'));
    expect(dims).toHaveLength(5);
    for (const query of dims) {
      expect(query).toContain(from);
    }
    expect(h.state().shards[0].missingSettle).toEqual([]);
    expect(h.state().shards[0].missingDims).toEqual([]);
    expect(h.alarm()).toBe(HOUR + 12 * MINUTE_MS);
  });

  it('a job whose query cannot be built fails alone and the tick keeps its progress', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    // A SETTLE span that does not start on an hour edge (a state from a bug).
    const state = backfilledState();
    Object.assign(state.shards[0], {
      settleThrough: HOUR,
      dimsThrough: HOUR,
      missingSettle: [[HOUR - 3 * HOUR_MS + 5 * MINUTE_MS, HOUR - 2 * HOUR_MS]],
    });
    h.storage.set('insights:state', state);
    const now = HOUR + 7 * MINUTE_MS;
    await tickAt(h, now);

    // CORE ran and its watermark was saved; the broken job used no unit and no call.
    expect(fake.queries).toHaveLength(1);
    expect(h.state().lastTick).toMatchObject({
      at: now,
      calls: 1,
      core: { ok: 1, failed: 0 },
      catchUp: { ok: 0, failed: 1 },
    });
    expect(h.state().shards[0].coreThrough).toBe(HOUR + 5 * MINUTE_MS);
  });

  it('clears stored path data in minimal mode while paused, and finishes a snapshot backlog', async () => {
    const [projectId] = await twoProjects();
    const fake = fakeAnalytics();
    // Rollups and Tier 2 snapshots stored before the platform switched to minimal logs.
    await writeDimsRecords(
      env.db,
      { grain: '1h', bucketStart: HOUR - HOUR_MS, provisional: false, source: 'hourly' },
      buildDims('d1', [{ projectId, key: ['h', '/secret', 'document'], measures: [2, 1] }], {
        scale: 'hourly',
        minimal: false,
      }).values(),
    );
    const reportId = 'crp_minimalbacklog0001';
    const revisionId = 'crv_minimalbacklog0001';
    await env.db.insert(customReports).values({
      id: reportId,
      project_id: projectId,
      name: 'paths',
      state: 'active',
      tier: '1h',
      window_seconds: 3600,
    });
    await env.db.insert(customReportRevisions).values({
      id: revisionId,
      project_id: projectId,
      report_id: reportId,
      void_sql: 'SELECT path',
      compiled_sql: '(seeded)',
      columns: [],
      sensitive_columns: ['path'],
      tier: '1h',
      window_seconds: 3600,
      decision: 'auto',
    });
    const backlog = 10_250;
    await env.db.execute(sql`
      INSERT INTO custom_report_runs (id, project_id, report_id, revision_id, kind, window_from,
        window_to, status, sensitive, result)
      SELECT 'crr_backlog' || n, ${projectId}, ${reportId}, ${revisionId}, 'scheduled',
        now() - interval '2 hours', now() - interval '1 hour', 'ok', true,
        '{"columns":[{"name":"path","type":"string"}],"rows":[["/private"]]}'::jsonb
      FROM generate_series(1, ${backlog}) AS n`);
    const storedResults = async () =>
      Number(
        (
          await env.db.execute<{ count: string }>(
            sql`SELECT count(*) AS count FROM custom_report_runs WHERE result IS NOT NULL`,
          )
        ).rows[0].count,
      );

    const h = harness({ PLATFORM_RUNTIME_LOGS: 'minimal' });
    h.storage.set('insights:capacity', { paused: true });
    await tickAt(h, HOUR + 2 * MINUTE_MS);

    // Paused: no Analytics Engine call, but the stored path data is gone.
    expect(fake.queries).toEqual([]);
    const [pages] = await env.db.select().from(insightDims).where(eq(insightDims.dim, 'pages'));
    expect(pages.entries).toEqual({});
    // One pass clears at most 10,000 snapshots; the next alarm finishes the rest.
    expect(await storedResults()).toBe(backlog - 10_000);
    await tickAt(h, HOUR + 7 * MINUTE_MS);
    expect(await storedResults()).toBe(0);
    expect(fake.queries).toEqual([]);

    // Done: a later alarm opens no Postgres connection for it.
    const { queries } = await captureQueries(env.db, () => tickAt(h, HOUR + 12 * MINUTE_MS));
    expect(queries).toEqual([]);
  });

  it('never makes more calls in a 310 s window than the plan says', async () => {
    const [first, second] = await twoProjects();
    const fake = fakeAnalytics();
    const h = harness();
    // Three shards: bundles in slots 0, 3 and 6.
    h.storage.set(
      'insights:state',
      backfilledState([
        { lo: null, hi: 'proj_c000' },
        { lo: 'proj_c000', hi: 'proj_o000' },
        { lo: 'proj_o000', hi: null },
      ]),
    );
    for (let minute = 0; minute < 120; minute += 3) {
      fake.events.push({ project: minute % 2 ? first : second, at: HOUR + minute * MINUTE_MS });
    }
    // Both projects have history, so no unplanned new-project pass runs.
    await writeCoreRows(
      env.db,
      '1d',
      [first, second].map((id) => historyRow(id)),
    );
    let peak = 0;
    for (let tick = 0; tick < 12; tick++) {
      await tickAt(h, HOUR + HOUR_MS + tick * TICK_MS + 2 * MINUTE_MS);
      const report = h.state().lastTick!;
      expect(report.windowCalls).toBeLessThanOrEqual(report.plannedPeak);
      peak = Math.max(peak, report.windowCalls);
    }
    // CORE 3 per tick; a bundle tick adds SETTLE + D1-D5 (6); the 30m D5
    // provisional pass adds 1 at :37, :42 and :52. Busiest: :32 (9) + :37 (4).
    expect(peak).toBe(13);
  });
});

function historyRow(projectId: string): CoreRow {
  const measures = Object.fromEntries(
    [
      'requests',
      'bytes',
      'views',
      'visits',
      'bot_requests',
      'bot_views',
      's4xx',
      's404',
      'bot_s4xx',
      's5xx',
      'platform_failures',
      'cache_hit',
      'cache_stale',
      'cache_miss',
      'cache_bypass',
      'cache_storage',
    ].map((name) => [name, 0]),
  ) as CoreRow['measures'];
  return {
    projectId,
    bucketStart: HOUR - 3 * DAY_MS,
    type: 'ssr',
    deployId: '',
    measures: { ...measures, requests: 1 },
    p50: null,
    p95: null,
    bins: [1],
  };
}

function schedulerNamespace(h: Harness) {
  return {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => h.scheduler.fetch(new Request(url, init)),
    }),
  };
}
