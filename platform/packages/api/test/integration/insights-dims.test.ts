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
import { requestInsightsDeployBoost } from '../../src/analytics/insights/boost.ts';
import { writeCoreRows } from '../../src/analytics/insights/core-writer.ts';
import { rebuildProjectLists, writeDimsRecords } from '../../src/analytics/insights/dims-writer.ts';
import { buildDims } from '../../src/analytics/insights/lists.ts';
import type { DimsRecord } from '../../src/analytics/insights/lists.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache, readInsightList } from '../../src/analytics/insights/read.ts';
import { setPlatformSetting } from '../../src/platform-settings.ts';
import { insightCore, insightDims, insightLists } from '../../src/schema.ts';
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
  countFamily,
  fakeAnalytics,
  familyOf,
  queriesFor,
  schedulerHarness,
  seedDims,
} from './insights-harness.ts';
import type { Event } from './insights-harness.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  clearInsightListCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function project(plan: 'free' | 'pro' = 'free') {
  const owner = await createTestUser(
    env.db,
    `owner-${crypto.randomUUID()}`,
    'github',
    undefined,
    plan,
  );
  const created = await createTestProject(env.db, owner.id);
  return { id: created.id, owner: owner.id };
}

/** Builds the 30d/90d lists of every project from the 1d rows up to `dayEnd`. */
const rebuildLists = (dayEnd: number) =>
  rebuildProjectLists(env.db, {
    range: { lo: null, hi: null },
    dayEnd,
    after: null,
    limit: 25,
    minimal: false,
    tier: '1d',
  });

/** The scheduler on in-memory storage over the test env. */
const harness = (options: Parameters<typeof schedulerHarness>[1] = {}) =>
  schedulerHarness(env, options);

async function dimsRow(projectId: string, grain: '1h' | '1d', bucket: number, dim: string) {
  const [row] = await env.db
    .select()
    .from(insightDims)
    .where(
      and(
        eq(insightDims.project_id, projectId),
        eq(insightDims.grain, grain),
        sql`${insightDims.bucket_start} = ${new Date(bucket).toISOString()}::timestamptz`,
        eq(insightDims.dim, dim as 'pages'),
      ),
    );
  return row;
}

type StoredSetShape = { rows: Array<Array<string | number>>; floor: number; complete: boolean };
const setOf = (row: { entries: unknown } | undefined, name: string) =>
  (row?.entries as Record<string, StoredSetShape> | undefined)?.[name];

/** The exact per-path view counts of a project from the events, highest first. */
function topPages(events: ReadonlyArray<Event>, projectId: string, from: number, to: number) {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (
      event.project === projectId &&
      event.at >= from &&
      event.at < to &&
      event.view &&
      !event.group &&
      !event.preview
    ) {
      counts.set(event.path ?? '/', (counts.get(event.path ?? '/') ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort(
    (left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1),
  );
}

// ---------------------------------------------------------------------------

describe('hourly bundle', () => {
  it('writes exact 1h lists that match a per-project top-N of the same hour', async () => {
    const big = await project();
    const small = await project();
    const fake = fakeAnalytics();
    const start = HOUR - HOUR_MS;
    // 120 pages with distinct counts (1..120 views) on the closed hour 09:00-10:00.
    for (let page = 1; page <= 120; page++) {
      for (let view = 0; view < page; view++) {
        fake.events.push({
          project: big.id,
          at: start + ((page * 7 + view) % 3600) * 1000,
          path: `/p${page}`,
          type: 'static',
          view: true,
          visit: view === 0,
        });
      }
    }
    fake.events.push(
      {
        project: big.id,
        at: start + 60_000,
        path: '/p1',
        view: true,
        ref: 'chatgpt.com',
        visit: true,
      },
      {
        project: big.id,
        at: start + 61_000,
        path: '/llms.txt',
        label: 'GPTBot',
        group: 'ai',
        cls: 3,
        bytes: 900,
      },
      { project: big.id, at: start + 62_000, path: '/missing', status: '404', type: 'ssr' },
      {
        project: big.id,
        at: start + 63_000,
        path: '/boom',
        status: '500',
        type: 'api',
        latency: 700,
      },
      { project: big.id, at: start + 64_000, path: '/preview-only', view: true, preview: true },
      { project: small.id, at: start + 65_000, path: '/', view: true, visit: true, country: 'DE' },
    );
    const h = harness();
    await h.tick(HOUR + 2 * MINUTE_MS);

    expect(h.state().lastTick).toMatchObject({
      dims: { ok: 5, failed: 0 },
      settle: { ok: 1, failed: 0 },
    });
    expect(h.state().shards[0].dimsThrough).toBe(HOUR);
    for (const family of ['d1', 'd2', 'd3', 'd4', 'd5'] as const) {
      expect(countFamily(fake, family)).toBeGreaterThanOrEqual(1);
    }

    const pagesRow = await dimsRow(big.id, '1h', start, 'pages');
    expect(pagesRow).toMatchObject({ source: 'hourly', provisional: false, complete: false });
    const pages = setOf(pagesRow, 'pages')!;
    const expected = topPages(fake.events, big.id, start, HOUR);
    expect(pages.rows.map((row) => [row[1], row[2]])).toEqual(expected.slice(0, 100));
    // 20 pages left out, ranked 21..1 (/p1 has one extra view from chatgpt.com).
    const dropped = expected.slice(100);
    expect(pages.floor).toBe(dropped[0][1]);
    expect((pagesRow.other as Record<string, Array<number>>).pages[0]).toBe(
      dropped.reduce((total, [, count]) => total + count, 0),
    );
    expect(pages.rows.some((row) => row[1] === '/preview-only')).toBe(false);
    expect((pagesRow.host_totals as Record<string, Array<number>>)['example.com'][0]).toBe(
      expected.reduce((total, [, count]) => total + count, 0),
    );

    const sources = await dimsRow(big.id, '1h', start, 'sources');
    expect(setOf(sources, 'referrers')!.rows).toContainEqual(['example.com', 'chatgpt.com', 1, 1]);
    const bots = await dimsRow(big.id, '1h', start, 'bots');
    expect(setOf(bots, 'crawlers')!.rows).toEqual([
      ['example.com', 'GPTBot', 'ai', 3, '2', 1, 0, 900, Math.floor((start + 61_000) / 1000)],
    ]);
    expect(setOf(bots, 'agent_files')!.rows[0].slice(0, 5)).toEqual([
      'example.com',
      'GPTBot',
      '/llms.txt',
      3,
      '2',
    ]);
    const paths = await dimsRow(big.id, '1h', start, 'paths');
    expect(setOf(paths, 'failing_paths')!.rows.map((row) => [row[0], row[2]])).toEqual([
      ['/boom', '500'],
      ['/missing', '404'],
    ]);
    const slow = setOf(paths, 'slow_paths')!.rows.find((row) => row[0] === '/boom')!;
    // 700 ms lands in the [500, 1000) bin: the 5th of 8.
    expect(slow.slice(2, 11)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0]);

    const smallPages = await dimsRow(small.id, '1h', start, 'pages');
    expect(setOf(smallPages, 'pages')).toEqual({
      rows: [['example.com', '/', 1, 1, 0]],
      floor: 0,
      complete: true,
    });
    const audience = await dimsRow(small.id, '1h', start, 'audience');
    expect(setOf(audience, 'audience')!.rows).toEqual([
      ['example.com', 'DE', 'desktop', 'Chrome', 0, 1, 1],
    ]);
  });

  it('re-sending an unchanged hour writes no tuple, and a provisional row never replaces an exact one', async () => {
    const { id } = await project();
    const rows = [{ projectId: id, key: ['example.com', '/a', 'document'], measures: [3, 1] }];
    const exact = buildDims('d1', rows, { scale: 'hourly', minimal: false });
    const write = {
      grain: '1h' as const,
      bucketStart: HOUR,
      through: HOUR + HOUR_MS,
      provisional: false,
      source: 'hourly' as const,
    };
    expect(await writeDimsRecords(env.db, write, exact.values())).toBe(1);
    const xmin = async () =>
      (await env.db.execute<{ xmin: string }>(sql`SELECT xmin::text AS xmin FROM insight_dims`))
        .rows[0]?.xmin;
    const before = await xmin();
    expect(await writeDimsRecords(env.db, write, exact.values())).toBe(0);
    expect(await xmin()).toBe(before);
    const partial = buildDims('d1', [{ ...rows[0], measures: [1, 1] }], {
      scale: 'hourly',
      minimal: false,
    });
    expect(await writeDimsRecords(env.db, { ...write, provisional: true }, partial.values())).toBe(
      0,
    );
    expect(setOf(await dimsRow(id, '1h', HOUR, 'pages'), 'pages')!.rows[0][2]).toBe(3);
    // No records: no query.
    const { queries } = await captureQueries(env.db, () =>
      writeDimsRecords(env.db, write, new Map<string, DimsRecord>().values()),
    );
    expect(queries).toEqual([]);
  });
});

describe('daily job', () => {
  it('re-reads the day of core into 1d, writes exact 1d lists, builds 30d/90d lists and prunes', async () => {
    const { id } = await project();
    const other = await project();
    const fake = fakeAnalytics();
    const yesterday = TODAY - DAY_MS;
    // Expired rows of every grain, and rows just inside retention.
    const midnight = TODAY + 12 * MINUTE_MS;
    await writeCoreRows(env.db, '5m', [
      coreRow(other.id, midnight - 27 * HOUR_MS, 1),
      coreRow(other.id, midnight - 25 * HOUR_MS, 1),
    ]);
    await writeCoreRows(env.db, '1h', [coreRow(other.id, midnight - 9 * DAY_MS, 1)]);
    await writeCoreRows(env.db, '1d', [
      coreRow(other.id, TODAY - 92 * DAY_MS, 1),
      coreRow(other.id, TODAY - 90 * DAY_MS, 1),
    ]);
    const oldHour = midnight - 26 * HOUR_MS - (midnight % HOUR_MS);
    await seedDims(env.db, other.id, 'd1', [{ key: ['h', '/', 'document'], measures: [1, 0] }], {
      bucketStart: oldHour,
    });
    // Yesterday's long tail: 600 pages with one view each, and one busy page.
    for (let page = 0; page < 600; page++) {
      fake.events.push({
        project: id,
        at: yesterday + page * 60_000,
        path: `/tail/${page}`,
        view: true,
      });
    }
    for (let view = 0; view < 50; view++) {
      fake.events.push({
        project: id,
        at: yesterday + view * 1000,
        path: '/',
        view: true,
        visit: true,
      });
    }
    const h = harness({ state: backfilledState({ dailyThrough: yesterday }) });
    await h.tick(midnight);

    expect(h.state().lastTick).toMatchObject({ daily: { ok: 6, failed: 0 } });
    expect(h.state().shards[0].dailyThrough).toBe(TODAY);
    // CORE by hour over the day → its 1h rows and a 1d row (quantiles cannot be added; bins can).
    const [daily] = await env.db
      .select()
      .from(insightCore)
      .where(and(eq(insightCore.project_id, id), eq(insightCore.grain, '1d')));
    expect(daily).toMatchObject({ requests: 650, views: 650, p50_ms: null, p95_ms: null });
    expect(daily.latency_bins.reduce((total, count) => total + count, 0)).toBe(650);
    const hours = await env.db
      .select({ requests: insightCore.requests })
      .from(insightCore)
      .where(and(eq(insightCore.project_id, id), eq(insightCore.grain, '1h')));
    expect(hours).toHaveLength(10);
    expect(hours.reduce((total, row) => total + row.requests, 0)).toBe(650);

    // 1d pages: daily K is 500, so the exact top 500 of the day, with the rest in other.
    const pagesRow = await dimsRow(id, '1d', yesterday, 'pages');
    expect(pagesRow).toMatchObject({ source: 'daily_pass', provisional: false, complete: false });
    const pages = setOf(pagesRow, 'pages')!;
    const expected = topPages(fake.events, id, yesterday, TODAY);
    expect(pages.rows.map((row) => [row[1], row[2]])).toEqual(expected.slice(0, 500));
    expect(pages.floor).toBe(1);
    expect((pagesRow.other as Record<string, Array<number>>).pages[0]).toBe(101);

    // 30d and 90d lists from the 1d rows.
    const lists = await env.db.select().from(insightLists).where(eq(insightLists.project_id, id));
    expect(lists).toHaveLength(18);
    const pages30 = lists.find((row) => row.list === 'pages' && row.range === '30d')!;
    expect(pages30).toMatchObject({ tier: '1d', estimated: true });
    expect(new Date(pages30.data_through).getTime()).toBe(TODAY);
    expect((pages30.body as { rows: Array<unknown> }).rows).toHaveLength(500);
    expect(h.state().lists).toEqual([]);
    // Unchanged bodies are not written again.
    const again = await rebuildLists(TODAY);
    expect(again).toMatchObject({ projects: 1, written: 0 });

    // Prune: each grain keeps its retention.
    expect(h.storage.get('insights:prune-day')).toBe(TODAY);
    const left = await env.db
      .select({ grain: insightCore.grain, bucket: insightCore.bucket_start })
      .from(insightCore)
      .where(eq(insightCore.project_id, other.id))
      .orderBy(insightCore.grain, insightCore.bucket_start);
    expect(left.map((row) => row.grain)).toEqual(['1d', '5m']);
    expect(await dimsRow(other.id, '1h', oldHour, 'pages')).toBeUndefined();
  });

  it('counts a row that reached AE after its hour was settled in that hour and its day', async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    const yesterday = TODAY - DAY_MS;
    const hour = yesterday + 3 * HOUR_MS;
    // SETTLE wrote 5 requests for the hour; 2 more reached AE after it ran.
    await writeCoreRows(env.db, '1h', [coreRow(id, hour, 5, { deployId: 'v1' })]);
    for (let minute = 0; minute < 7; minute++) {
      fake.events.push({ project: id, at: hour + minute * MINUTE_MS, deploy: 'v1', view: true });
    }
    const h = harness({ state: backfilledState({ dailyThrough: yesterday }) });
    await h.tick(TODAY + 12 * MINUTE_MS);

    const rows = await env.db
      .select({ grain: insightCore.grain, requests: insightCore.requests })
      .from(insightCore)
      .where(eq(insightCore.project_id, id))
      .orderBy(insightCore.grain);
    expect(rows).toEqual([
      { grain: '1d', requests: 7 },
      { grain: '1h', requests: 7 },
    ]);
    // One more call per shard per day: CORE by hour plus D1-D5.
    expect(h.state().lastTick).toMatchObject({ daily: { ok: 6, failed: 0 } });
  });

  it('finishes the daily pass when the day is too large for a shard that cannot split', async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    const yesterday = TODAY - DAY_MS;
    await writeCoreRows(env.db, '1h', [coreRow(id, yesterday + 3 * HOUR_MS, 5)]);
    fake.events.push({ project: id, at: yesterday + 3 * HOUR_MS, view: true });
    // CORE by hour over the whole day is too large, every time.
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const query = String(init?.body);
      return familyOf(query) === 'core' &&
        query.includes("timestamp >= toDateTime('2026-12-13 00:00:00')")
        ? new Response(
            'Resource limit: Your query result is too large. Try adding a LIMIT clause or narrowing your query.',
            { status: 429 },
          )
        : answer(input, init);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // A soft cap of 1 holds one shard, so the shard cannot split.
    const h = harness({
      state: backfilledState({ dailyThrough: yesterday }),
      capacity: { insightsSoftCap: 1 },
    });
    await h.tick(TODAY + 12 * MINUTE_MS);

    // The day finished with its 1d row added up from the 1h rows, and its lists were built.
    expect(h.state().shards).toHaveLength(1);
    expect(h.state().shards[0]).toMatchObject({ dailyThrough: TODAY, missingDays: [] });
    expect(h.state().lastTick).toMatchObject({ daily: { ok: 5, failed: 1 }, splits: 0 });
    const [daily] = await env.db
      .select({ requests: insightCore.requests })
      .from(insightCore)
      .where(and(eq(insightCore.project_id, id), eq(insightCore.grain, '1d')));
    expect(daily).toEqual({ requests: 5 });
    expect(h.state().lists).toEqual([]);
    const lists = await env.db.select().from(insightLists).where(eq(insightLists.project_id, id));
    expect(lists.length).toBeGreaterThan(0);

    // The next hour sends no day to the backfill lane.
    await h.tick(TODAY + HOUR_MS + 2 * MINUTE_MS);
    expect(h.state().shards[0].missingDays).toEqual([]);
  });

  it('strips stored path lists in minimal mode and the read path hides them', async () => {
    const { id } = await project();
    fakeAnalytics();
    const yesterday = TODAY - DAY_MS;
    const write = { grain: '1d', bucketStart: yesterday - DAY_MS } as const;
    await seedDims(
      env.db,
      id,
      'd1',
      [{ key: ['h', '/secret', 'document'], measures: [2, 1] }],
      write,
    );
    await seedDims(
      env.db,
      id,
      'd4',
      [{ key: ['h', 'GPTBot', 'ai', '/secret.md', 2, '2'], measures: [1, 0, 5, 9] }],
      write,
    );
    await rebuildLists(TODAY - DAY_MS);
    expect(
      (await env.db.select().from(insightLists)).some((row) => row.list === 'agent_files'),
    ).toBe(true);

    const h = harness({
      state: backfilledState({ dailyThrough: yesterday }),
      bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' },
    });
    await h.tick(TODAY + 12 * MINUTE_MS);

    expect(setOf(await dimsRow(id, '1d', yesterday - DAY_MS, 'pages'), 'pages')).toBeUndefined();
    const bots = await dimsRow(id, '1d', yesterday - DAY_MS, 'bots');
    expect(Object.keys(bots.entries as object)).toEqual(['crawlers']);
    const listNames = (await env.db.select().from(insightLists)).map((row) => row.list);
    expect(listNames).not.toContain('agent_files');
    expect(listNames).not.toContain('pages');
    expect(listNames).toContain('crawlers');
    const read = await readInsightList(env.db, {
      projectId: id,
      list: 'pages',
      range: '7d',
      now: HOUR,
      minimal: true,
    });
    expect(read).toMatchObject({ hidden: true, body: { rows: [] } });
  });
});

describe('launch backfill and the 7d long tail', () => {
  it("backfills 90 days in the catch-up lane, and a docs site's single-hit crawler reads reach the 7d list", async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    const read = (at: number, path: string, label: string) =>
      fake.events.push({
        project: id,
        at,
        host: 'docs.example.com',
        path,
        label,
        group: 'ai',
        cls: 2,
      });
    // 6 closed days with 500 different .md files read once by a crawler each day.
    for (let day = 1; day <= 6; day++) {
      for (let file = 0; file < 500; file++) {
        read(TODAY - day * DAY_MS + file * 100_000, `/d${day}/f${file}.md`, 'GPTBot');
      }
    }
    // Today: two more reads in the closed hour.
    read(HOUR - 30 * MINUTE_MS, '/today/a.md', 'ClaudeBot');
    read(HOUR - 20 * MINUTE_MS, '/today/b.md', 'ClaudeBot');
    const h = harness({ state: backfilledState({ dailyThrough: null }) });
    let at = HOUR + 2 * MINUTE_MS;
    await h.tick(at);
    let shard = h.state().shards[0];
    expect(shard.dailyThrough).toBe(TODAY);
    // Today's hours before the first bundle go first: they leave the 24 h horizon soonest.
    expect(shard.missingSettle).toEqual([]);
    expect(shard.missingDays).toEqual([[TODAY - 90 * DAY_MS, TODAY]]);
    while (h.state().shards[0].missingDims.length > 0) {
      at += 5 * MINUTE_MS;
      await h.tick(at);
    }
    // Then three backfilled days of 6 calls per tick inside the 20-call lane.
    const before = h.state().shards[0].missingDays[0][1];
    at += 5 * MINUTE_MS;
    await h.tick(at);
    expect(h.state().lastTick?.catchUp).toEqual({ ok: 18, failed: 0 });
    expect(h.state().shards[0].missingDays[0][1]).toBe(before - 3 * DAY_MS);
    while (h.state().shards[0].missingDays[0][1] > TODAY - 6 * DAY_MS) {
      at += 5 * MINUTE_MS;
      await h.tick(at);
    }
    shard = h.state().shards[0];
    expect(shard.missingDays[0][0]).toBe(TODAY - 90 * DAY_MS);
    // The backfill's CORE wrote 1d rows (and 1h rows inside the 8-day retention).
    const days = await env.db
      .select({ bucket: insightCore.bucket_start, requests: insightCore.requests })
      .from(insightCore)
      .where(and(eq(insightCore.project_id, id), eq(insightCore.grain, '1d')));
    expect(days).toHaveLength(6);
    expect(days.every((row) => row.requests === 500)).toBe(true);

    const result = await readInsightList(env.db, {
      projectId: id,
      list: 'agent_files',
      range: '7d',
      now: at,
      host: 'docs.example.com',
      minimal: false,
      limit: { kind: 'all' },
    });
    expect(result.body.rows).toHaveLength(3002);
    expect(result.body.complete).toBe(true);
    expect(result.body.rows.some((row) => row[2] === '/d6/f499.md')).toBe(true);
    expect(result.body.rows.some((row) => row[2] === '/today/b.md')).toBe(true);
    expect(result).toMatchObject({ source: 'merged', hostFiltered: true, hidden: false });

    // 30d before the first daily build: the same merge over 1d rows, and today's 1h rows.
    const month = await readInsightList(env.db, {
      projectId: id,
      list: 'crawlers',
      range: '30d',
      now: HOUR,
      minimal: false,
    });
    expect(month.source).toBe('merged');
    expect(month.body.rows).toEqual([
      ['docs.example.com', 'GPTBot', 'ai', 2, '2', 3000, 0, 0, expect.any(Number)],
      ['docs.example.com', 'ClaudeBot', 'ai', 2, '2', 2, 0, 0, expect.any(Number)],
    ]);
  });
});

describe('new projects and deploy boosts', () => {
  it('a new project gets provisional lists on the next 15-minute boundary', async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    for (let minute = 1; minute < 13; minute++) {
      fake.events.push({
        project: id,
        at: HOUR + minute * MINUTE_MS,
        path: `/m${minute % 3}`,
        view: true,
        visit: minute === 1,
        ref: minute === 1 ? 'news.example.com' : '',
      });
    }
    const h = harness();
    await h.tick(HOUR + 17 * MINUTE_MS);
    expect(h.state().newProjects).toEqual([{ id, firstSeen: HOUR }]);
    expect(h.state().lastTick?.newProjects).toEqual({ ok: 4, failed: 0 });
    const inList = queriesFor(fake, id);
    expect(inList.map(familyOf).sort()).toEqual(['d1', 'd2', 'd3', 'd4']);
    const pages = await dimsRow(id, '1h', HOUR, 'pages');
    expect(pages).toMatchObject({ provisional: true });
    expect(setOf(pages, 'pages')!.rows.map((row) => [row[1], row[2]])).toEqual([
      // Equal views; /m1 has the visit.
      ['/m1', 4],
      ['/m0', 4],
      ['/m2', 4],
    ]);
    expect(setOf(await dimsRow(id, '1h', HOUR, 'sources'), 'referrers')!.rows).toContainEqual([
      'example.com',
      'news.example.com',
      1,
      1,
    ]);
    // Two hours later the project is no longer new.
    await h.tick(HOUR + 2 * HOUR_MS + 17 * MINUTE_MS);
    expect(h.state().newProjects).toEqual([]);
  });

  it('boosts a project after a deploy unless its plan turns the boost off: D5 every 15 minutes, 2 per owner per hour', async () => {
    const paid = await project('pro');
    const free = await project('free');
    // An administrator turned the boost off for the free plan; pro has no entry.
    await setPlatformSetting(env.db, INSIGHTS_CAPS_SETTING, { free: { boost: false } });
    const fake = fakeAnalytics();
    const h = harness();
    // Older history, so the new-project pass stays out of this test.
    await writeCoreRows(env.db, '1d', [
      coreRow(paid.id, TODAY - 3 * DAY_MS, 1),
      coreRow(free.id, TODAY - 3 * DAY_MS, 1),
    ]);
    const bindings = h.bound();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 11 * MINUTE_MS);
    expect(await requestInsightsDeployBoost(bindings, env.db, free.id)).toBeNull();
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({ ok: true });
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({ ok: true });
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({
      ok: false,
      reason: 'owner_limit',
    });
    // Admitted boosts wait in their own queue until the next tick takes them.
    const status = await h.scheduler.fetch(new Request('https://insights-scheduler/status'));
    expect(await status.json()).toMatchObject({ boosts: 1 });
    // Self-hosted installs follow the same setting.
    expect(
      await requestInsightsDeployBoost(h.bound({ PLATFORM_INSTALLATION_ID: 'i' }), env.db, free.id),
    ).toBeNull();
    // Without the administrator's entry every plan boosts.
    await setPlatformSetting(env.db, INSIGHTS_CAPS_SETTING, {});
    expect(await requestInsightsDeployBoost(bindings, env.db, free.id)).toEqual({ ok: true });

    fake.events.push({
      project: paid.id,
      at: HOUR + 5 * MINUTE_MS,
      path: '/api/x',
      type: 'api',
      status: '500',
      latency: 80,
    });
    await h.tick(HOUR + 12 * MINUTE_MS);
    const boosted = queriesFor(fake, paid.id);
    expect(boosted.map(familyOf)).toEqual(['d5']);
    expect(h.state().lastTick?.boost).toEqual({ ok: 2, failed: 0 });
    const paths = await dimsRow(paid.id, '1h', HOUR, 'paths');
    expect(paths).toMatchObject({ provisional: true });
    expect(setOf(paths, 'failing_paths')!.rows.map((row) => [row[0], row[2]])).toEqual([
      ['/api/x', '500'],
    ]);
    // The next tick is within 15 minutes of the last boost run: no call.
    fake.queries.length = 0;
    await h.tick(HOUR + 17 * MINUTE_MS);
    expect(queriesFor(fake, paid.id)).toEqual([]);
    await h.tick(HOUR + 27 * MINUTE_MS);
    expect(queriesFor(fake, paid.id)).toHaveLength(1);
  });

  it('refuses a deploy boost the boost cap cannot run, and runs every boost it accepted', async () => {
    // A boost cap of 2 calls per window runs 3 boosts every 15 minutes.
    const h = harness({ capacity: { boostCap: 2 } });
    const fake = fakeAnalytics();
    const ids: Array<string> = [];
    for (let index = 0; index < 5; index++) {
      const { id } = await project();
      ids.push(id);
      // Older history, so the new-project pass stays out of this test.
      await writeCoreRows(env.db, '1d', [coreRow(id, TODAY - 3 * DAY_MS, 1)]);
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 11 * MINUTE_MS);
    const decisions = [];
    for (const id of ids) {
      decisions.push(await requestInsightsDeployBoost(h.bound(), env.db, id));
    }
    expect(decisions).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
      { ok: false, reason: 'full' },
      { ok: false, reason: 'full' },
    ]);
    // A new deploy of a boosted project restarts its boost.
    expect(await requestInsightsDeployBoost(h.bound(), env.db, ids[0])).toEqual({ ok: true });

    // Over the 2 hours, each accepted boost runs about every 15 minutes.
    for (
      let at = HOUR + 12 * MINUTE_MS;
      at < HOUR + 2 * HOUR_MS + 11 * MINUTE_MS;
      at += 5 * MINUTE_MS
    ) {
      await h.tick(at);
    }
    const runs = ids.map(
      (id) => queriesFor(fake, id).filter((query) => familyOf(query) === 'd5').length,
    );
    expect(runs.slice(0, 3).every((count) => count >= 7)).toBe(true);
    expect(runs.slice(3)).toEqual([0, 0]);
  });

  it('runs the boost run longest ago first when the boost cap was lowered', async () => {
    const ids: Array<string> = [];
    const state = backfilledState();
    for (let index = 0; index < 3; index++) {
      const { id, owner } = await project();
      ids.push(id);
      await writeCoreRows(env.db, '1d', [coreRow(id, TODAY - 3 * DAY_MS, 1)]);
      state.boosts.push({ projectId: id, ownerId: owner, startedAt: HOUR, lastRunAt: null });
    }
    // Admitted under a higher cap; 1 call per window now runs one boost every other tick.
    const h = harness({ state, capacity: { boostCap: 1 } });
    const fake = fakeAnalytics();
    for (let at = HOUR + 12 * MINUTE_MS; at <= HOUR + 32 * MINUTE_MS; at += 5 * MINUTE_MS) {
      await h.tick(at);
    }
    const runs = ids.map(
      (id) => queriesFor(fake, id).filter((query) => familyOf(query) === 'd5').length,
    );
    expect(runs).toEqual([1, 1, 1]);
  });
});

describe('launch day, boosts during a tick, sampling splits', () => {
  it('a mid-day launch reads the hours of today before its first bundle, so the day row adds up', async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    for (const at of [
      TODAY + 3 * HOUR_MS + 10 * MINUTE_MS,
      TODAY + 9 * HOUR_MS + 20 * MINUTE_MS,
      // The closed hour at launch: the first bundle settles it.
      TODAY + 13 * HOUR_MS + 30 * MINUTE_MS,
    ]) {
      fake.events.push({ project: id, at, path: '/', view: true });
    }
    const h = harness({ state: backfilledState({ dailyThrough: null }) });
    let at = TODAY + 14 * HOUR_MS + 17 * MINUTE_MS;
    await h.tick(at);
    for (let tick = 0; tick < 10; tick++) {
      const shard = h.state().shards[0];
      if (shard.missingSettle.length === 0 && shard.missingDims.length === 0) {
        break;
      }
      at += 5 * MINUTE_MS;
      await h.tick(at);
    }
    expect(h.state().shards[0]).toMatchObject({ missingSettle: [], missingDims: [] });
    // Hourly lists of the early hours exist too (the 24h and 7d lists read them).
    expect(setOf(await dimsRow(id, '1h', TODAY + 3 * HOUR_MS, 'pages'), 'pages')?.rows).toEqual([
      ['example.com', '/', 1, 0, 0],
    ]);

    // The daily pass in hour 0 compacts the day's 1h rows into its 1d row.
    await h.tick(TODAY + DAY_MS + 12 * MINUTE_MS);
    const day = await env.db
      .select({ requests: insightCore.requests })
      .from(insightCore)
      .where(
        and(
          eq(insightCore.project_id, id),
          eq(insightCore.grain, '1d'),
          sql`${insightCore.bucket_start} = ${new Date(TODAY).toISOString()}::timestamptz`,
        ),
      );
    expect(day.reduce((total, row) => total + row.requests, 0)).toBe(3);
  });

  it('keeps a deploy boost admitted while a tick waits on Analytics Engine', async () => {
    const paid = await project('pro');
    // Older history, so the new-project pass stays out of this test.
    await writeCoreRows(env.db, '1d', [coreRow(paid.id, TODAY - 3 * DAY_MS, 1)]);
    const fake = fakeAnalytics();
    const spy = vi.mocked(globalThis.fetch);
    const answer = spy.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    spy.mockImplementation(async (input, init) => {
      reached();
      await gate;
      return answer(input, init);
    });
    const h = harness();
    const bindings = h.bound();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 12 * MINUTE_MS);

    const tick = h.scheduler.alarm();
    await waiting;
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({ ok: true });
    release();
    await tick;

    fake.queries.length = 0;
    await h.tick(HOUR + 17 * MINUTE_MS);
    expect(h.state().boosts.map((boost) => boost.projectId)).toEqual([paid.id]);
    expect(h.state().boostLog.map(([owner]) => owner)).toEqual([paid.owner]);
    expect(h.state().lastTick?.boost).toEqual({ ok: 1, failed: 0 });
    expect(queriesFor(fake, paid.id)).toHaveLength(1);
    expect(h.storage.get('insights:boost-queue')).toEqual([]);
  });

  it('splits a shard on read-time sampling only when its answer holds more than one project', async () => {
    const one = await project();
    const fake = fakeAnalytics({ abr: '4' });
    fake.events.push({ project: one.id, at: HOUR + 3 * MINUTE_MS });
    const h = harness();
    // One busy project is sampled however small its shard: no split.
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(h.state().lastTick?.core).toEqual({ ok: 1, failed: 0 });
    expect(h.state().shards).toHaveLength(1);

    const two = await project();
    fake.events.push({ project: two.id, at: HOUR + 8 * MINUTE_MS });
    await h.tick(HOUR + 12 * MINUTE_MS);
    expect(h.state().lastTick?.splits).toBeGreaterThan(0);
    expect(h.state().shards.length).toBeGreaterThan(1);
  });
});

describe('degrade ladder', () => {
  it('walks the ladder on the planned peak and stops the provisional pass', async () => {
    const fake = fakeAnalytics();
    // One shard: peak 8 (CORE 2 + bundle 6). Dropping the D5 pass (step 1) does
    // not lower it; CORE at 15m (step 2) does.
    const h = harness({ capacity: { insightsSoftCap: 7 } });
    await h.tick(HOUR + 37 * MINUTE_MS);
    expect(h.state().lastTick).toMatchObject({
      degradeStep: 2,
      plannedPeak: 7,
      tiers: { core: '15m', d1d4: '1h', d5: '1h', bundleSlots: 10 },
      core: { ok: 0, failed: 0 },
      provisional: { ok: 0, failed: 0 },
    });
    expect(h.state().degradeStep).toBe(2);
    // :35 is not a 15-minute boundary, and D5 is hourly now: nothing to read.
    expect(fake.queries).toEqual([]);
    // With room, the same tick runs the provisional D5 pass for :00-:30.
    const roomy = harness();
    fake.queries.length = 0;
    await roomy.tick(HOUR + 37 * MINUTE_MS);
    expect(roomy.state().lastTick).toMatchObject({
      degradeStep: 0,
      provisional: { ok: 1, failed: 0 },
    });
    expect(fake.queries.find((query) => familyOf(query) === 'd5')).toContain(
      "timestamp >= toDateTime('2026-12-14 10:00:00') AND timestamp < toDateTime('2026-12-14 10:30:00')",
    );
  });
});

describe('read path', () => {
  it('merges hourly rows for 24h, serves a prebuilt 30d list, and caches for 60 s', async () => {
    const { id } = await project();
    const hourly = (path: string, count: number, provisional: boolean, bucketStart: number) =>
      seedDims(
        env.db,
        id,
        'd1',
        [{ key: ['example.com', path, 'document'], measures: [count, 0] }],
        {
          bucketStart,
          provisional,
        },
      );
    const read24h = (at: number) =>
      readInsightList(env.db, {
        projectId: id,
        list: 'pages',
        range: '24h',
        now: at,
        minimal: false,
      });
    await hourly('/a', 3, false, HOUR - 2 * HOUR_MS);
    await hourly('/a', 2, false, HOUR - HOUR_MS);
    await hourly('/b', 4, true, HOUR);
    // Older than 24 h: not part of the 24h list.
    await hourly('/old', 9, false, HOUR - 30 * HOUR_MS);
    const now = HOUR + 10 * MINUTE_MS;
    const day = await read24h(now);
    expect(day.body.rows.map((row) => [row[1], row[2]])).toEqual([
      ['/a', 5],
      ['/b', 4],
    ]);
    expect(day).toMatchObject({
      provisional: true,
      source: 'merged',
      body: { complete: true, buckets: 3 },
    });

    // Cached: a new row within 60 s is not seen, after 60 s it is.
    await hourly('/c', 50, false, HOUR - 3 * HOUR_MS);
    expect((await read24h(now + 30_000)).body.rows).toHaveLength(2);
    expect((await read24h(now + 61_000)).body.rows).toHaveLength(3);

    await seedDims(
      env.db,
      id,
      'd1',
      [{ key: ['docs.example.com', '/guide', 'document'], measures: [7, 2] }],
      { grain: '1d', bucketStart: TODAY - 2 * DAY_MS },
    );
    await rebuildLists(TODAY);
    const month = await readInsightList(env.db, {
      projectId: id,
      list: 'pages',
      range: '30d',
      now,
      minimal: false,
      host: 'docs.example.com',
    });
    // The stored list holds the closed days; today's hourly rows are added up to now.
    expect(month).toMatchObject({ source: 'prebuilt', hostFiltered: true, dataThrough: now });
    expect(month.body.rows).toEqual([['docs.example.com', '/guide', 7, 2, 0]]);
    expect(month.body.other).toBeNull();
  });
});
