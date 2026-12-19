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
import { writeCoreRows } from '../../src/analytics/insights/core-writer.ts';
import { clearInsightsFreshnessCache } from '../../src/analytics/insights/freshness.ts';
import type { InsightsFreshness } from '../../src/analytics/insights/freshness.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS, TICK_MS } from '../../src/analytics/insights/plan.ts';
import { QUERY_TIMEOUT_MS } from '../../src/analytics/insights/scheduler.ts';
import { customReportRevisions, customReports } from '../../src/analytics/schema.ts';
import { readBudget } from '../../src/cloudflare-read-budget.ts';
import app, { scheduled } from '../../src/index.ts';
import { setPlatformSetting } from '../../src/platform-settings.ts';
import { insightCore, insightDims, insightLists, projects } from '../../src/schema.ts';
import {
  captureQueries,
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  HOUR,
  TODAY,
  backfilledState,
  coreRow,
  fakeAnalytics,
  familyOf,
  schedulerHarness,
  seedCore,
  seedDims,
} from './insights-harness.ts';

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

/** An answer whose headers arrive and whose body breaks off. */
const brokenBody = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    }),
  );

/** An answer whose headers arrive and whose body never ends. */
const stalledBody = () =>
  new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }));

/** Makes the Analytics Engine call deadline fire after 20 ms, so a stalled body ends fast. */
function fastQueryDeadline(): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms?: number,
    ...args: Array<unknown>
  ) => real(run, ms === QUERY_TIMEOUT_MS ? 20 : ms, ...args)) as typeof setTimeout);
}

const QUERY_LIMIT_TOO_LARGE =
  'Resource limit: Your query result is too large. Try adding a LIMIT clause or narrowing your query.';

async function twoProjects() {
  const owner = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
  const first = await createTestProject(env.db, owner.id);
  const second = await createTestProject(env.db, owner.id);
  return [first.id, second.id] as const;
}

/** `count` neighbouring shard ranges that cover every project ID. */
function shardRanges(count: number) {
  const bound = (index: number) => `proj_${index.toString(36)}000`;
  return Array.from({ length: count }, (_, index) => ({
    lo: index === 0 ? null : bound(index),
    hi: index === count - 1 ? null : bound(index + 1),
  }));
}

/** CORE calls (5-minute grain), not SETTLE. */
const coreCalls = (queries: ReadonlyArray<string>) =>
  queries.filter((query) => familyOf(query) === 'core' && !query.includes(', 3600) * 3600'));

/** The scheduler with `bindings` over the test env. */
const harness = (bindings: Record<string, unknown> = {}) => schedulerHarness(env, { bindings });

async function coreRows(grain: '5m' | '1h') {
  return env.db
    .select()
    .from(insightCore)
    .where(eq(insightCore.grain, grain))
    .orderBy(insightCore.project_id, insightCore.bucket_start);
}

// ---------------------------------------------------------------------------

describe('insight_core upsert', () => {
  const row = (projectId: string, requests: number) =>
    coreRow(projectId, HOUR, requests, { bins: [requests, 0, 0] });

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
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.queries).toEqual([]);
    expect(h.alarm.at).toBe(HOUR + 12 * MINUTE_MS);
  });

  it('reads nothing while the installation is disabled', async () => {
    const fake = fakeAnalytics();
    const h = harness({ PLATFORM_INSTALLATION_ID: 'installation' });
    const { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } = await import('@void/platform');
    await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.queries).toEqual([]);
    await env.ROUTING.delete(PLATFORM_DISABLED_KEY);
  });

  it('a tick with no traffic opens no Postgres connection', async () => {
    const fake = fakeAnalytics();
    // The hourly poke stored the capacity, and today's prune is done.
    const h = schedulerHarness(env, { capacity: {} });
    h.storage.set('insights:prune-day', TODAY);
    // The People lane already ran this hour; it opens Postgres once an hour (people-lane.test.ts).
    h.storage.set('insights:people', { hour: HOUR, more: false });
    const { queries } = await captureQueries(env.db, () => h.tick(HOUR + 2 * MINUTE_MS));
    expect(queries).toEqual([]);
    // CORE and the slot-0 bundle (SETTLE + D1-D5) ran and moved their watermarks.
    expect(fake.queries).toHaveLength(7);
    expect(h.state().shards[0]).toMatchObject({
      coreThrough: HOUR,
      settleThrough: HOUR,
      dimsThrough: HOUR,
    });
    expect(h.alarm.at).toBe(HOUR + 7 * MINUTE_MS);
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
    await h.tick(HOUR + 2 * MINUTE_MS);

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
    expect(h.alarm.at).toBe(HOUR + 2 * MINUTE_MS + 30_000);
    expect(await budget.begin(300)).toEqual({ status: 'granted' });
  });

  it('pauses for Retry-After on a token 429 and blocks user reads too', async () => {
    const fake = fakeAnalytics();
    fake.queued.push(
      () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '400' } }),
    );
    const h = harness();
    const now = HOUR + 2 * MINUTE_MS;
    await h.tick(now);
    expect(fake.queries).toHaveLength(1);
    expect(h.state().pausedUntil).toBe(now + 400_000);
    expect(h.alarm.at).toBe(now + 400_000);
    expect(h.state().lastTick?.held).toBe('blocked');
    // The block sits in the shared counter, so a user read is refused.
    const user = readBudget({ SANDBOX_CONCURRENCY_COUNTER: h.budget.namespace });
    expect(await user.begin(1)).toMatchObject({ status: 'refused' });

    // An early alarm (a poke) during the pause makes no call.
    await h.tick(now + 60_000);
    expect(fake.queries).toHaveLength(1);
    expect(h.alarm.at).toBe(now + 400_000);
  });

  it('splits a shard that answers too large and retries both halves once', async () => {
    const [first] = await twoProjects();
    const fake = fakeAnalytics();
    fake.events.push({ project: first, at: HOUR - 3 * MINUTE_MS });
    fake.queued.push(() => new Response(QUERY_LIMIT_TOO_LARGE, { status: 429 }));
    const h = harness();
    await h.tick(HOUR + 7 * MINUTE_MS);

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

  it('splits a shard whose successful answer is over 16 MiB, without reading past it', async () => {
    const [first] = await twoProjects();
    const fake = fakeAnalytics();
    fake.events.push({ project: first, at: HOUR - 3 * MINUTE_MS });
    // One byte over the cap, through the shared Cloudflare client.
    fake.queued.push(() => new Response('x'.repeat(16 * 1024 * 1024 + 1)));
    const h = harness();
    await h.tick(HOUR + 7 * MINUTE_MS);

    expect(fake.queries).toHaveLength(3);
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([
      [null, 'proj_i000'],
      ['proj_i000', null],
    ]);
    expect(h.state().lastTick?.splits).toBe(1);
    expect((await coreRows('5m')).map((entry) => entry.requests)).toEqual([1]);
    expect(h.state().pausedUntil).toBe(0);
  });

  it('merges neighbours past the shard cap before a tick, so every shard gets its CORE call', async () => {
    const fake = fakeAnalytics();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A soft cap of 10 holds 4 shards at the slowest tiers; an older scheduler split into 6.
    const h = schedulerHarness(env, {
      state: backfilledState({ shards: shardRanges(6) }),
      capacity: { insightsSoftCap: 10 },
    });
    await h.tick(HOUR + 2 * MINUTE_MS);

    const shards = h.state().shards;
    expect(shards).toHaveLength(4);
    expect(shards[0].lo).toBeNull();
    expect(shards.at(-1)?.hi).toBeNull();
    for (let index = 1; index < shards.length; index++) {
      expect(shards[index].lo).toBe(shards[index - 1].hi);
    }
    expect(coreCalls(fake.queries)).toHaveLength(4);
    expect(h.state().lastTick?.core).toEqual({ ok: 4, failed: 0 });
  });

  it('spreads the merges past the shard cap when every shard has been quiet as long', async () => {
    fakeAnalytics();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // An upgrade: 8 shards with no quiet time yet, and a soft cap that holds 4.
    const h = schedulerHarness(env, {
      state: backfilledState({ shards: shardRanges(8) }),
      capacity: { insightsSoftCap: 10 },
    });
    await h.tick(HOUR + 2 * MINUTE_MS);

    // Narrow pairs merge first, so no shard takes most of the others.
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([
      [null, 'proj_2000'],
      ['proj_2000', 'proj_4000'],
      ['proj_4000', 'proj_7000'],
      ['proj_7000', null],
    ]);
  });

  it('keeps a shard whole when a split would pass the shard cap', async () => {
    const fake = fakeAnalytics();
    fake.queued.push(() => new Response(QUERY_LIMIT_TOO_LARGE, { status: 429 }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = schedulerHarness(env, {
      state: backfilledState({ shards: shardRanges(4) }),
      capacity: { insightsSoftCap: 10 },
    });
    await h.tick(HOUR + 2 * MINUTE_MS);

    expect(h.state().shards).toHaveLength(4);
    expect(h.state().lastTick).toMatchObject({ splits: 0, core: { ok: 3, failed: 1 } });
    expect(coreCalls(fake.queries)).toHaveLength(4);
  });

  it('merges neighbours whose answers stayed small for 7 days, once a day after the daily passes', async () => {
    fakeAnalytics();
    const ranges = shardRanges(3);
    const state = backfilledState({ shards: ranges });
    const first = TODAY + 2 * MINUTE_MS;
    state.shards[0].quietSince = first - 8 * DAY_MS;
    state.shards[1].quietSince = first - 8 * DAY_MS;
    // A large answer a day ago keeps the last shard apart.
    state.shards[2].quietSince = first - DAY_MS;
    const h = schedulerHarness(env, { state });

    // Hour 0 holds the daily passes: no re-plan yet.
    await h.tick(first);
    expect(h.state().shards).toHaveLength(3);

    await h.tick(TODAY + HOUR_MS + 2 * MINUTE_MS);
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([
      [null, ranges[1].hi],
      [ranges[2].lo, null],
    ]);
    expect(h.state().replannedDay).toBe(TODAY);

    // One level a day: quiet shards wait for tomorrow.
    for (const shard of h.state().shards) {
      shard.quietSince = first - 30 * DAY_MS;
    }
    await h.tick(TODAY + HOUR_MS + 7 * MINUTE_MS);
    expect(h.state().shards).toHaveLength(2);
    await h.tick(TODAY + DAY_MS + HOUR_MS + 2 * MINUTE_MS);
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([[null, null]]);
  });

  it('on its first run fills 5m rows from the start of the open hour', async () => {
    const [first] = await twoProjects();
    const fake = fakeAnalytics();
    // 10:01 is older than the first CORE pass (10:30 minus 15 + 10 minutes).
    fake.events.push(
      { project: first, at: HOUR + MINUTE_MS },
      { project: first, at: HOUR + 21 * MINUTE_MS },
    );
    const h = schedulerHarness(env, {
      state: backfilledState({ dailyThrough: null }),
      capacity: { coreTier: '15m' },
    });
    // 10:20 is no CORE boundary; 10:30 is, and the catch-up lane runs after CORE.
    await h.tick(HOUR + 22 * MINUTE_MS);
    await h.tick(HOUR + 32 * MINUTE_MS);
    expect(h.state().shards[0].missingCore).toEqual([]);
    const fiveMinute = await coreRows('5m');
    expect(fiveMinute.map((entry) => [entry.bucket_start, entry.requests])).toEqual([
      ['2026-12-14 10:00:00+00', 1],
      ['2026-12-14 10:20:00+00', 1],
    ]);
  });

  it('a freshness read arms a scheduler that no alarm has started yet', async () => {
    const h = harness();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 20 * MINUTE_MS);
    const read = () => h.scheduler.fetch(new Request('https://insights-scheduler/freshness'));
    expect((await read()).status).toBe(200);
    expect(h.alarm.at).toBe(HOUR + 20 * MINUTE_MS + 50);
    // A planned alarm is kept.
    h.alarm.at = HOUR + 27 * MINUTE_MS;
    await read();
    expect(h.alarm.at).toBe(HOUR + 27 * MINUTE_MS);
  });

  it('a scheduler no poke has reached reads the saved pause before its first tick', async () => {
    await setPlatformSetting(env.db, INSIGHTS_CAPACITY_SETTING, { paused: true });
    const fake = fakeAnalytics();
    const h = harness();
    expect(h.storage.get('insights:capacity')).toBeUndefined();
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.queries).toEqual([]);
    expect(h.storage.get('insights:capacity')).toMatchObject({ paused: true });
  });

  it('a scheduler that cannot read its saved capacity reads nothing and retries', async () => {
    const fake = fakeAnalytics();
    const h = harness();
    vi.spyOn(env.db, 'select').mockImplementation(() => {
      throw new Error('Postgres is down');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(fake.queries).toEqual([]);
    expect(h.storage.get('insights:capacity')).toBeUndefined();
    expect(h.alarm.at).toBe(HOUR + 2 * MINUTE_MS + 30_000);
  });

  it('recovers a killed alarm on the hourly poke and catches up inside the lane cap', async () => {
    const [first] = await twoProjects();
    const fake = fakeAnalytics();
    const h = harness();
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(h.state().shards[0].coreThrough).toBe(HOUR);

    // The alarm dies for 3 hours while traffic keeps coming.
    h.alarm.at = null;
    for (let minute = 10; minute < 180; minute += 20) {
      fake.events.push({ project: first, at: HOUR + minute * MINUTE_MS });
    }
    const later = HOUR + 3 * HOUR_MS + 2 * MINUTE_MS;
    vi.setSystemTime(later);
    await setPlatformSetting(env.db, INSIGHTS_CAPACITY_SETTING, { catchupPer5Min: 2 });
    const response = await scheduled({} as ScheduledController, h.bound(), {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
    expect(response).toBeUndefined();
    // The poke armed the alarm and stored the capacity.
    expect(h.alarm.at).not.toBeNull();
    expect(h.storage.get('insights:capacity')).toMatchObject({ catchupPer5Min: 2 });

    fake.queries.length = 0;
    await h.tick(later);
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
    await h.tick(now);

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
    expect(h.alarm.at).toBe(HOUR + 12 * MINUTE_MS);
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
    await h.tick(now);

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
    await seedDims(env.db, projectId, 'd1', [
      { key: ['h', '/secret', 'document'], measures: [2, 1] },
    ]);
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

    const h = schedulerHarness(env, {
      capacity: { paused: true },
      bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' },
    });
    await h.tick(HOUR + 2 * MINUTE_MS);

    // Paused: no Analytics Engine call, but the stored path data is gone.
    expect(fake.queries).toEqual([]);
    const [pages] = await env.db.select().from(insightDims).where(eq(insightDims.dim, 'pages'));
    expect(pages.entries).toEqual({});
    // One pass clears at most 10,000 snapshots; the next alarm finishes the rest.
    expect(await storedResults()).toBe(backlog - 10_000);
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(await storedResults()).toBe(0);
    expect(fake.queries).toEqual([]);

    // Done: a later alarm opens no Postgres connection for it.
    const { queries } = await captureQueries(env.db, () => h.tick(HOUR + 12 * MINUTE_MS));
    expect(queries).toEqual([]);
  });

  it('strips a large stored path backlog over several alarms, and only then stops', async () => {
    const [projectId] = await twoProjects();
    const fake = fakeAnalytics();
    // More pages rows than one alarm strips (10,000), plus a bots path set and a hidden list.
    const backlog = 10_250;
    await env.db.execute(sql`
      INSERT INTO insight_dims (project_id, grain, bucket_start, dim, entries, source)
      SELECT ${projectId}, '1h', ${new Date(HOUR).toISOString()}::timestamptz - n * interval '1 hour',
        'pages', '{"pages": [["h", "/secret", 2, 1, 0]]}'::jsonb, 'hourly'
      FROM generate_series(1, ${backlog}) AS n`);
    await seedDims(env.db, projectId, 'd4', [
      { key: ['h', 'GPTBot', 'ai', '/secret.md', 2, '2'], measures: [1, 0, 5, 9] },
    ]);
    await env.db.execute(sql`
      INSERT INTO insight_lists (project_id, list, range, body, generated_at, data_through, tier,
        body_hash)
      VALUES (${projectId}, 'pages', '30d', '{}'::jsonb, now(), now(), '1d', 'seeded')`);
    const left = async () => {
      const { rows } = await env.db.execute<{ pages: string; bots: string; lists: string }>(sql`
        SELECT
          (SELECT count(*) FROM insight_dims WHERE dim = 'pages' AND entries <> '{}'::jsonb) AS pages,
          (SELECT count(*) FROM insight_dims WHERE dim = 'bots' AND entries ? 'agent_files') AS bots,
          (SELECT count(*) FROM insight_lists WHERE list = 'pages') AS lists`);
      return {
        pages: Number(rows[0].pages),
        bots: Number(rows[0].bots),
        lists: Number(rows[0].lists),
      };
    };
    expect(await left()).toEqual({ pages: backlog, bots: 1, lists: 1 });

    const h = schedulerHarness(env, {
      capacity: { paused: true },
      bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' },
    });
    // The seeded rows are past retention; today's prune already ran, so only the strip counts.
    h.storage.set('insights:prune-day', TODAY);
    await h.tick(HOUR + 2 * MINUTE_MS);
    // One alarm changes at most 10,000 rows, so the rest waits for the next one.
    expect(await left()).toEqual({ pages: backlog - 10_000, bots: 1, lists: 1 });
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(await left()).toEqual({ pages: 0, bots: 0, lists: 0 });
    expect(fake.queries).toEqual([]);

    // Done: a later alarm opens no Postgres connection for it.
    const { queries } = await captureQueries(env.db, () => h.tick(HOUR + 12 * MINUTE_MS));
    expect(queries).toEqual([]);
  });

  it('never makes more calls in a 310 s window than the plan says', async () => {
    const [first, second] = await twoProjects();
    const fake = fakeAnalytics();
    // Three shards: bundles in slots 0, 3 and 6.
    const shards = [
      { lo: null, hi: 'proj_c000' },
      { lo: 'proj_c000', hi: 'proj_o000' },
      { lo: 'proj_o000', hi: null },
    ];
    const h = schedulerHarness(env, { state: backfilledState({ shards }) });
    for (let minute = 0; minute < 120; minute += 3) {
      fake.events.push({ project: minute % 2 ? first : second, at: HOUR + minute * MINUTE_MS });
    }
    // Both projects have history, so no unplanned new-project pass runs.
    await writeCoreRows(
      env.db,
      '1d',
      [first, second].map((id) => coreRow(id, HOUR - 3 * DAY_MS, 1)),
    );
    let peak = 0;
    for (let tick = 0; tick < 12; tick++) {
      await h.tick(HOUR + HOUR_MS + tick * TICK_MS + 2 * MINUTE_MS);
      const report = h.state().lastTick!;
      expect(report.windowCalls).toBeLessThanOrEqual(report.plannedPeak);
      peak = Math.max(peak, report.windowCalls);
    }
    // CORE 3 per tick; a bundle tick adds SETTLE + D1-D5 (6); the 30m D5
    // provisional pass adds 1 at :37, :42 and :52. Busiest: :32 (9) + :37 (4).
    expect(peak).toBe(13);
  });

  it('a body that breaks off fails its call alone and the tick keeps the others', async () => {
    const fake = fakeAnalytics();
    fake.queued.push(brokenBody);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    const now = HOUR + 2 * MINUTE_MS;
    await h.tick(now);

    // CORE failed; the bundle (SETTLE + D1-D5) committed and its watermarks were saved.
    expect(fake.queries).toHaveLength(7);
    expect(h.state().lastTick).toMatchObject({
      at: now,
      core: { ok: 0, failed: 1 },
      settle: { ok: 1, failed: 0 },
      dims: { ok: 5, failed: 0 },
    });
    expect(h.state().shards[0]).toMatchObject({
      coreThrough: null,
      settleThrough: HOUR,
      dimsThrough: HOUR,
    });
    // One retry 30 s later for the failed call.
    expect(h.alarm.at).toBe(now + 30_000);
  });

  it('a call past its deadline fails; the second in a row splits a shard of 2+ projects', async () => {
    await twoProjects();
    const fake = fakeAnalytics();
    fastQueryDeadline();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();

    fake.queued.push(stalledBody);
    await h.tick(HOUR + 7 * MINUTE_MS);
    // A slow answer is no too-large answer: no split and no retry yet.
    expect(fake.queries).toHaveLength(1);
    expect(h.state().shards).toHaveLength(1);
    expect(h.state().lastTick).toMatchObject({ core: { ok: 0, failed: 1 }, splits: 0 });

    fake.queued.push(stalledBody);
    await h.tick(HOUR + 12 * MINUTE_MS);
    expect(fake.queries).toHaveLength(2);
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([
      [null, 'proj_i000'],
      ['proj_i000', null],
    ]);
    expect(h.state().shards.map((shard) => shard.slowCalls)).toEqual([{}, {}]);

    // The halves read the next window.
    await h.tick(HOUR + 17 * MINUTE_MS);
    expect(h.state().lastTick).toMatchObject({ core: { ok: 2, failed: 0 } });
  });

  it('a shard of one project stays whole however often its calls run out of time', async () => {
    const owner = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
    await createTestProject(env.db, owner.id);
    const fake = fakeAnalytics();
    fastQueryDeadline();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    for (let tick = 0; tick < 3; tick++) {
      fake.queued.push(stalledBody);
      await h.tick(HOUR + (7 + 5 * tick) * MINUTE_MS);
    }
    expect(h.state().shards).toHaveLength(1);
    expect(h.state().shards[0].slowCalls).toEqual({ 'core:hourly': 3 });
  });

  it('splits a shard whose one list keeps running out of time while its other calls commit', async () => {
    await twoProjects();
    fakeAnalytics();
    fastQueryDeadline();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Every D2 (sources) call stalls; CORE, SETTLE and D1, D3-D5 answer.
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
      familyOf(String(init?.body)) === 'd2' ? stalledBody() : answer(input, init),
    );
    const state = backfilledState();
    state.shards[0].dimsThrough = HOUR - HOUR_MS;
    const h = schedulerHarness(env, { state });
    // The bundle's D2 runs out of time and D3 commits right after it.
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(h.state().shards).toHaveLength(1);
    // The next tick queues the hour; its catch-up D2 runs out of time again, after CORE
    // and D1 committed: the second D2 in a row.
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(h.state().shards.map((shard) => [shard.lo, shard.hi])).toEqual([
      [null, 'proj_i000'],
      ['proj_i000', null],
    ]);
    expect(h.state().lastTick).toMatchObject({ splits: 1 });
  });

  it('splits a sampled shard and reads both halves before writing anything', async () => {
    const [first, second] = await twoProjects();
    const fake = fakeAnalytics();
    fake.events.push(
      { project: first, at: HOUR - 3 * MINUTE_MS },
      { project: second, at: HOUR - 3 * MINUTE_MS },
    );
    // The whole shard comes back sampled (x20) with rows of both projects.
    const bucket = (HOUR - 5 * MINUTE_MS) / 1000;
    fake.queued.push(() =>
      Response.json(
        {
          data: [first, second].map((project) => ({
            c_project: project,
            c_bucket: String(bucket),
            c_type: 'ssr',
            c_deploy: '',
            m_req: 20,
          })),
        },
        { headers: { 'x-abr-multiplier': '20' } },
      ),
    );
    const h = harness();
    await h.tick(HOUR + 7 * MINUTE_MS);

    // The whole shard, then each half in the same tick.
    expect(fake.queries).toHaveLength(3);
    expect(h.state().shards).toHaveLength(2);
    expect(h.state().lastTick).toMatchObject({ splits: 1, core: { ok: 2, failed: 0 } });
    // Only the exact answers of the halves were written.
    expect((await coreRows('5m')).map((entry) => entry.requests)).toEqual([1, 1]);
    // A sampled answer is large: neither half merges back for 7 days.
    expect(h.state().shards.map((shard) => shard.quietSince)).toEqual([
      HOUR + 7 * MINUTE_MS,
      HOUR + 7 * MINUTE_MS,
    ]);
    expect(h.state().shards.map((shard) => shard.coreThrough)).toEqual([
      HOUR + 5 * MINUTE_MS,
      HOUR + 5 * MINUTE_MS,
    ]);
  });

  it('when the first list of a bundle splits a sampled shard, every list reads the halves', async () => {
    const [first, second] = await twoProjects();
    // Lists over the whole shard come back sampled; CORE, SETTLE and the halves do not.
    const fake = fakeAnalytics({
      abr: (query) =>
        familyOf(query) !== 'core' && !query.includes("blob1 >= '") && !query.includes("blob1 < '")
          ? '20'
          : '1',
    });
    for (const project of [first, second]) {
      fake.events.push(
        { project, at: HOUR - 30 * MINUTE_MS, view: true },
        { project, at: HOUR - 20 * MINUTE_MS, group: 'search' },
      );
    }
    const h = harness();
    await h.tick(HOUR + 2 * MINUTE_MS);

    // D1 splits the shard; D2-D5 find it split and read both halves too. No whole-shard
    // answer of a list is written.
    const lists = fake.queries.filter((query) => familyOf(query) !== 'core');
    expect(lists).toHaveLength(15);
    expect(h.state().lastTick).toMatchObject({ splits: 1, dims: { ok: 10, failed: 0 } });
    expect(h.state().shards.map((shard) => shard.dimsDone)).toEqual([HOUR, HOUR]);
  });

  it('after 2 hours of failed calls, reads show the last committed data, gaps and stale', async () => {
    const owner = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
    const project = await createTestProject(env.db, owner.id);
    const fake = fakeAnalytics();
    fake.events.push({ project: project.id, at: HOUR - 3 * MINUTE_MS });
    const h = harness();
    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(h.state().shards[0]).toMatchObject({ coreDone: HOUR, dimsDone: HOUR });

    // Analytics Engine answers 500 to every call for 2 hours.
    vi.mocked(globalThis.fetch).mockImplementation(
      async () => new Response('down', { status: 500 }),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let now = HOUR + 2 * MINUTE_MS;
    while (now < HOUR + 2 * HOUR_MS + 2 * MINUTE_MS) {
      now += TICK_MS;
      await h.tick(now);
    }
    // The scheduler planned on and queued the missed spans for catch-up.
    expect(h.state().shards[0]).toMatchObject({
      coreThrough: HOUR + 105 * MINUTE_MS,
      coreDone: HOUR,
      dimsDone: HOUR,
    });

    const freshness = await (
      await h.scheduler.fetch(
        new Request(`https://insights-scheduler/freshness?project=${project.id}`),
      )
    ).json<InsightsFreshness>();
    expect(freshness).toMatchObject({
      updatedAt: HOUR + 2 * MINUTE_MS,
      coreThrough: HOUR,
      dimsThrough: HOUR,
      heldBack: { reason: 'failing', until: now + 5 * MINUTE_MS },
      // SETTLE's queued hour is inside the CORE gap; it would count on its own only once
      // reads stop taking 5m rows for it.
      gaps: [
        { family: 'core', from: HOUR, to: HOUR + 105 * MINUTE_MS, pending: true },
        { family: 'dims', from: HOUR, to: HOUR + HOUR_MS, pending: true },
      ],
    });

    clearInsightsFreshnessCache();
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/analytics?range=24h`, {
        headers: { Authorization: `Bearer ${owner.jwt}` },
      }),
      h.bound(),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      generatedAt: '2026-12-14T10:02:00Z',
      dataThrough: '2026-12-14T10:00:00Z',
      gaps: [{ from: '2026-12-14T10:00:00Z', to: '2026-12-14T11:45:00Z' }],
      stale: { cachedAt: '2026-12-14T10:02:00Z', reason: 'rate_limited', retryAfterSeconds: 300 },
    });
  });

  it('a failed SETTLE hour is no gap while reads fill it from its 5m rows', async () => {
    const owner = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
    const project = await createTestProject(env.db, owner.id);
    const fake = fakeAnalytics();
    for (let minute = 0; minute < 60; minute += 5) {
      fake.events.push({ project: project.id, at: HOUR + minute * MINUTE_MS });
    }
    // CORE answers; SETTLE (CORE by hour) answers 500 every time.
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
      String(init?.body).includes(', 3600) * 3600')
        ? new Response('down', { status: 500 })
        : answer(input, init),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const state = backfilledState();
    state.shards[0].settleThrough = HOUR;
    state.shards[0].dimsThrough = HOUR;
    const h = schedulerHarness(env, { state });
    for (let at = HOUR + 2 * MINUTE_MS; at <= HOUR + HOUR_MS + 7 * MINUTE_MS; at += TICK_MS) {
      await h.tick(at);
    }
    // Every 5m row of 10:00-11:00 is written; its SETTLE call is queued for catch-up.
    expect((await coreRows('5m')).filter((row) => row.requests === 1)).toHaveLength(12);
    expect(h.state().shards[0].missingSettle).toEqual([[HOUR, HOUR + HOUR_MS]]);

    const freshness = async () =>
      (
        await h.scheduler.fetch(
          new Request(`https://insights-scheduler/freshness?project=${project.id}`),
        )
      ).json<InsightsFreshness>();
    expect(await freshness()).toMatchObject({ heldBack: null, gaps: [] });
    clearInsightsFreshnessCache();
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/analytics?range=24h`, {
        headers: { Authorization: `Bearer ${owner.jwt}` },
      }),
      h.bound(),
    );
    expect(await response.json()).toMatchObject({ gaps: [] });

    // From 17:00 reads take no 5m row of 10:00-11:00, so the hour is a gap until it is read.
    vi.setSystemTime(HOUR + 7 * HOUR_MS);
    expect((await freshness()).gaps).toEqual([
      { family: 'settle', from: HOUR, to: HOUR + HOUR_MS, pending: true },
    ]);
  });

  it('prunes once a UTC day on its own, while paused and before any daily pass', async () => {
    const [projectId] = await twoProjects();
    const fake = fakeAnalytics();
    // A 5m row past its 26 h retention, and a recent one.
    await seedCore(env.db, projectId, [
      { grain: '5m', at: HOUR - 2 * DAY_MS, requests: 1 },
      { grain: '5m', at: HOUR - HOUR_MS, requests: 2 },
    ]);
    const h = schedulerHarness(env, { capacity: { paused: true } });
    await h.tick(HOUR + 2 * MINUTE_MS);

    expect(fake.queries).toEqual([]);
    expect((await coreRows('5m')).map((row) => row.requests)).toEqual([2]);
    expect(h.storage.get('insights:prune-day')).toBe(TODAY);
    // Done for today: the next alarm opens no Postgres connection for it.
    const { queries } = await captureQueries(env.db, () => h.tick(HOUR + 7 * MINUTE_MS));
    expect(queries).toEqual([]);
  });

  it('sends a 30d/90d list rebuild that throws to the back, and rebuilds the ones behind it', async () => {
    const [projectId] = await twoProjects();
    fakeAnalytics();
    await seedDims(env.db, projectId, 'd1', [{ key: ['h', '/', 'document'], measures: [3, 2] }], {
      grain: '1d',
      bucketStart: TODAY - DAY_MS,
    });
    const state = backfilledState();
    // A work whose day end is past the last valid date, so its rebuild throws every time.
    const broken = { lo: null, hi: null, dayEnd: 9e15, after: null };
    state.lists = [broken, { lo: null, hi: null, dayEnd: TODAY, after: null }];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = schedulerHarness(env, { state });
    await h.tick(HOUR + 2 * MINUTE_MS);

    const lists = await env.db
      .select()
      .from(insightLists)
      .where(eq(insightLists.project_id, projectId));
    expect(lists.length).toBeGreaterThan(0);
    expect(h.state().lists).toEqual([{ ...broken, failures: 1 }]);
  });
});
