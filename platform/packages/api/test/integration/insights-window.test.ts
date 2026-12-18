// One window per range (PR #1270 review): the overview, the host filter and both page lists
// count the same UTC days, and a project that went quiet keeps no expired list.
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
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
  DIM_OF_LIST,
  dimsParts,
  rebuildProjectLists,
} from '../../src/analytics/insights/dims-writer.ts';
import { clearInsightsFreshnessCache } from '../../src/analytics/insights/freshness.ts';
import { LIST_SPECS, mergeListSources, readStoredSet } from '../../src/analytics/insights/lists.ts';
import type { InsightListBody } from '../../src/analytics/insights/lists.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache, readInsightList } from '../../src/analytics/insights/read.ts';
import type { PagesReportBody } from '../../src/analytics/insights/report-types.ts';
import type { ProjectAnalyticsBody } from '../../src/analytics/visit-queries.ts';
import app from '../../src/index.ts';
import { insightDims, insightLists } from '../../src/schema.ts';
import {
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
  fakeAnalytics,
  schedulerHarness,
  seedCore,
  seedDims,
} from './insights-harness.ts';

let env: TestEnv;

/** 10:07:30 UTC: a 6 h grid of 28 buckets would start at noon 7 days ago. */
const NOW = Date.UTC(2026, 11, 14, 10, 7, 30);
const HOST = 'shop.void.app';

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  clearInsightListCache();
  clearInsightsFreshnessCache();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const day = (offset: number) => TODAY - offset * DAY_MS;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + 'Z';

async function project() {
  const owner = await createTestUser(env.db, 'insights-owner');
  const created = await createTestProject(env.db, owner.id, 'shop');
  return { id: created.id, jwt: owner.jwt };
}

async function get<T>(projectId: string, jwt: string, query: string): Promise<T> {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics${query}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    env,
  );
  expect(response.status).toBe(200);
  return response.json<T>();
}

/** Human page views on HOST in one 1h or 1d pages row. */
const seedPages = (
  projectId: string,
  grain: '1h' | '1d',
  at: number,
  rows: Array<[path: string, views: number]>,
) =>
  seedDims(
    env.db,
    projectId,
    'd1',
    rows.map(([path, views]) => ({ key: [HOST, path, 'document'], measures: [views, 1] })),
    { grain, bucketStart: at },
  );

/** Today's daily pass built the 30d and 90d lists up to `dayEnd`. */
const rebuildLists = (dayEnd: number) =>
  rebuildProjectLists(env.db, {
    range: { lo: null, hi: null },
    dayEnd,
    after: null,
    limit: 25,
    minimal: false,
    tier: '1d',
  });

const sum = (entries: ReadonlyArray<{ views: number }> | null) =>
  (entries ?? []).reduce((total, entry) => total + entry.views, 0);

/** The views each place counts: the overview, the only host, and both page lists. */
async function counts(projectId: string, jwt: string, range: string) {
  clearInsightListCache();
  const overview = await get<ProjectAnalyticsBody>(projectId, jwt, `?range=${range}`);
  const host = await get<ProjectAnalyticsBody>(projectId, jwt, `?range=${range}&host=${HOST}`);
  const pages = await get<PagesReportBody>(projectId, jwt, `?range=${range}&report=pages`);
  return {
    from: overview.from,
    hostFrom: host.from,
    overview: overview.totals.views,
    host: host.totals.views,
    topPages: sum(overview.topPages),
    pages: sum(pages.pages),
  };
}

describe('one window per range', () => {
  it('counts the same days in a 7d window whose 6 h grid starts at noon', async () => {
    const { id, jwt } = await project();
    // 100 views in the morning and 3 in the afternoon of the first day.
    await seedCore(env.db, id, [
      { grain: '1h', at: day(7) + 9 * HOUR_MS, requests: 100, views: 100 },
      { grain: '1h', at: day(7) + 15 * HOUR_MS, requests: 3, views: 3 },
      { grain: '1d', at: day(7), requests: 103, views: 103 },
    ]);
    await seedPages(id, '1d', day(7), [
      ['/morning', 100],
      ['/afternoon', 3],
    ]);

    // The window is 6 whole UTC days and today, as the lists read it: that day is out.
    expect(await counts(id, jwt, '7d')).toEqual({
      from: iso(day(6)),
      hostFrom: iso(day(6)),
      overview: 0,
      host: 0,
      topPages: 0,
      pages: 0,
    });
  });

  it('counts the same days in the overview, the only host and both page lists for every range', async () => {
    const { id, jwt } = await project();
    await seedCore(env.db, id, [
      { grain: '1d', at: day(90), requests: 13, views: 13 },
      { grain: '1d', at: day(89), requests: 17, views: 17 },
      { grain: '1d', at: day(30), requests: 7, views: 7 },
      { grain: '1d', at: day(29), requests: 11, views: 11 },
      // 1h core rows are kept 8 days, next to the day's 1d row.
      { grain: '1d', at: day(7), requests: 103, views: 103 },
      { grain: '1h', at: day(7) + 9 * HOUR_MS, requests: 100, views: 100 },
      { grain: '1h', at: day(7) + 15 * HOUR_MS, requests: 3, views: 3 },
      { grain: '1d', at: day(6), requests: 20, views: 20 },
      { grain: '1h', at: day(6) + 3 * HOUR_MS, requests: 20, views: 20 },
      { grain: '1h', at: HOUR - HOUR_MS, requests: 5, views: 5 },
    ]);
    await seedPages(id, '1d', day(90), [['/day-90', 13]]);
    await seedPages(id, '1d', day(89), [['/day-89', 17]]);
    await seedPages(id, '1d', day(30), [['/day-30', 7]]);
    await seedPages(id, '1d', day(29), [['/day-29', 11]]);
    await seedPages(id, '1d', day(7), [
      ['/morning', 100],
      ['/afternoon', 3],
    ]);
    await seedPages(id, '1d', day(6), [['/day-6', 20]]);
    await seedPages(id, '1h', HOUR - HOUR_MS, [['/today', 5]]);
    await rebuildLists(TODAY);

    const same = (views: number, from: number) => ({
      from: iso(from),
      hostFrom: iso(from),
      overview: views,
      host: views,
      topPages: views,
      pages: views,
    });
    const result: Record<string, unknown> = {};
    for (const range of ['24h', '7d', '30d', '90d']) {
      result[range] = await counts(id, jwt, range);
    }
    expect(result).toEqual({
      '24h': same(5, HOUR - 23 * HOUR_MS),
      // Day 6 and today.
      '7d': same(25, day(6)),
      // Day 29 to today: 11 + 103 + 20 + 5.
      '30d': same(139, day(29)),
      // Day 89 to today: 17 + 7 + 139.
      '90d': same(163, day(89)),
    });
  });

  it("skips a 30d list built yesterday until today's rebuild runs", async () => {
    const { id, jwt } = await project();
    await seedPages(id, '1d', day(30), [['/old', 4]]);
    await seedPages(id, '1d', day(2), [['/two', 6]]);
    // Yesterday is only in 1h rows until the daily pass compacts it.
    await seedPages(id, '1h', day(1) + 10 * HOUR_MS, [['/yday', 7]]);
    await rebuildLists(day(1));

    // 00:05, before today's daily pass: the stored list still holds day 30 and lacks yesterday.
    vi.setSystemTime(TODAY + 5 * MINUTE_MS);
    clearInsightListCache();
    const pages = await get<PagesReportBody>(id, jwt, '?range=30d&report=pages');
    expect(pages.pages?.map((entry) => [entry.path, entry.views])).toEqual([
      ['/yday', 7],
      ['/two', 6],
    ]);
  });

  it('moves a stored list to the new day when its body is unchanged', async () => {
    const { id } = await project();
    await seedPages(id, '1d', day(3), [['/a', 5]]);
    await rebuildLists(day(1));
    // The same closed days hold the same rows, so only data_through changes.
    const next = await rebuildLists(TODAY);
    expect(next.written).toBeGreaterThan(0);
    const stored = await env.db.select().from(insightLists).where(eq(insightLists.project_id, id));
    expect(stored.map((row) => new Date(row.data_through).getTime())).toEqual(
      stored.map(() => TODAY),
    );
  });

  it('serves no 90d page last seen 130 days ago after the daily rebuild and prune', async () => {
    const { id, jwt } = await project();
    const seen = day(130);
    await seedPages(id, '1d', seen, [['/gone', 4]]);
    // The last daily rebuild whose range still held that day.
    await rebuildLists(seen + 89 * DAY_MS);

    // Today's daily pass, then the list rebuild and the prune.
    fakeAnalytics();
    const h = schedulerHarness(env, { state: backfilledState({ dailyThrough: day(1) }) });
    await h.tick(TODAY + 12 * MINUTE_MS);
    expect(h.storage.get('insights:prune-day')).toBe(TODAY);

    vi.setSystemTime(TODAY + 30 * MINUTE_MS);
    clearInsightListCache();
    const pages = await get<PagesReportBody>(id, jwt, '?range=90d&report=pages');
    const overview = await get<ProjectAnalyticsBody>(id, jwt, '?range=90d');
    expect(pages.pages).toEqual([]);
    expect(overview.topPages).toEqual([]);
    // The rebuild no longer reaches the project, so the prune drops its lists.
    const stored = await env.db.select().from(insightLists).where(eq(insightLists.project_id, id));
    expect(stored).toEqual([]);
  });
  it('reads days in parts and still ranks a page split across parts first', async () => {
    const { id } = await project();
    // 300 long paths that barely compress, 1 view a day for 89 days: several MB of JSON.
    const filler = Array.from({ length: 300 }, (_, index) => {
      const hex = createHash('sha256').update(String(index)).digest('hex');
      return `/` + hex + hex;
    });
    // 1,200 one-off pages of 100 views (more than the list's 500), on days 89-87 and
    // 3-1, and /winner with 99 views on day 88, day 1 and today.
    const crowd = (offset: number): Array<[string, number]> =>
      Array.from({ length: 200 }, (_, index) => [`/crowd-${offset}-${index}`, 100]);
    for (let offset = 1; offset <= 89; offset++) {
      const rows: Array<[string, number]> = filler.map((path) => [path, 1]);
      if (offset <= 3 || offset >= 87) {
        rows.push(...crowd(offset));
      }
      if (offset === 1 || offset === 88) {
        rows.push(['/winner', 99]);
      }
      await seedPages(id, '1d', day(offset), rows);
    }
    await seedPages(id, '1h', HOUR - HOUR_MS, [['/winner', 99]]);
    const where = {
      projectId: id,
      grain: '1d' as const,
      from: day(89),
      to: TODAY,
      dim: DIM_OF_LIST.pages,
    };
    const parts: Array<number> = [];
    for await (const part of dimsParts(env.db, where)) {
      parts.push(part.length);
    }
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.reduce((total, count) => total + count, 0)).toBe(89);

    // What one merge of every stored day (and today's hours) gives.
    const spec = LIST_SPECS.pages;
    const rowsOf = async (grain: '1h' | '1d', from: number) =>
      (
        await env.db
          .select()
          .from(insightDims)
          .where(and(eq(insightDims.project_id, id), eq(insightDims.grain, grain)))
      )
        .filter((row) => new Date(row.bucket_start).getTime() >= from)
        .flatMap((row) => readStoredSet(spec, row.entries, row.other) ?? []);
    const oneMerge = async (from: number, hours: boolean) =>
      mergeListSources(
        spec,
        [...(await rowsOf('1d', from)), ...(hours ? await rowsOf('1h', TODAY) : [])],
        { limit: spec.daily },
      );
    const read = async (range: '7d' | '90d') => {
      clearInsightListCache();
      return readInsightList(env.db, {
        projectId: id,
        list: 'pages',
        range,
        now: NOW,
        minimal: false,
      });
    };
    const top = (body: InsightListBody) => body.rows[0];
    const sameList = (body: InsightListBody, like: InsightListBody) => ({
      ...body,
      buckets: like.buckets,
    });

    // 90d before today's rebuild, merged from the parts and today's hours.
    const whole90 = await oneMerge(day(89), true);
    expect(top(whole90)).toEqual([HOST, '/winner', 'document', 297, 3]);
    const merged = await read('90d');
    expect(merged.source).toBe('merged');
    expect(sameList(merged.body, whole90)).toEqual(whole90);
    // 7d: day 1 from its 1d row and today from hourly rows.
    const whole7 = await oneMerge(day(6), true);
    expect(top(whole7)).toEqual([HOST, '/winner', 'document', 198, 2]);
    expect(sameList((await read('7d')).body, whole7)).toEqual(whole7);

    // The daily rebuild folds the same parts.
    await rebuildLists(TODAY);
    const [stored] = await env.db
      .select()
      .from(insightLists)
      .where(
        and(
          eq(insightLists.project_id, id),
          eq(insightLists.list, 'pages'),
          eq(insightLists.range, '90d'),
        ),
      );
    expect(stored.body).toEqual(await oneMerge(day(89), false));
    expect(top((await read('90d')).body)).toEqual([HOST, '/winner', 'document', 297, 3]);
  });
});
