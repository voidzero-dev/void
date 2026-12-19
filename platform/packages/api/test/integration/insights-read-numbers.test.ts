// The numbers the Insights read path shows (PR #1270 review): each test builds the rollups
// the way the scheduler or a seeder writes them, then reads them through the route.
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
import { rebuildProjectLists } from '../../src/analytics/insights/dims-writer.ts';
import { clearInsightsFreshnessCache } from '../../src/analytics/insights/freshness.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache } from '../../src/analytics/insights/read.ts';
import type {
  BotsReportBody,
  ErrorsReportBody,
  PagesReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from '../../src/analytics/insights/report-types.ts';
import type { ProjectAnalyticsBody } from '../../src/analytics/visit-queries.ts';
import app from '../../src/index.ts';
import { insightCore } from '../../src/schema.ts';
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
  schedulerAnswering,
  schedulerHarness,
  seedCore,
  seedDims,
} from './insights-harness.ts';
import type { Event } from './insights-harness.ts';

let env: TestEnv;

/** 10:07:30 UTC. The current hour starts at HOUR; the last closed hour at HOUR - 1 h. */
const NOW = HOUR + 7.5 * MINUTE_MS;
const LAST_HOUR = HOUR - HOUR_MS;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  clearInsightListCache();
  clearInsightsFreshnessCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function project() {
  const owner = await createTestUser(env.db, `owner-${crypto.randomUUID()}`);
  const created = await createTestProject(env.db, owner.id, 'shop');
  return { id: created.id, jwt: owner.jwt };
}

/** Reads `query` through the route at NOW, with a cold list and freshness cache. */
async function get<T>(
  projectId: string,
  jwt: string,
  query: string,
  extraEnv: Record<string, unknown> = {},
): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  clearInsightListCache();
  clearInsightsFreshnessCache();
  const response = await app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics${query}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    { ...env, ...extraEnv },
  );
  expect(response.status).toBe(200);
  return response.json<T>();
}

describe('visits', () => {
  it('counts human visits only, with and without a host', async () => {
    const { id, jwt } = await project();
    const fake = fakeAnalytics();
    const events: Array<Event> = [];
    // 100 human views in the closed hour, 40 of them start a visit.
    for (let index = 0; index < 100; index++) {
      events.push({
        project: id,
        at: LAST_HOUR + (index % 50) * MINUTE_MS,
        host: 'shop.void.app',
        path: '/',
        view: true,
        visit: index < 40,
      });
    }
    // 500 Googlebot views: dispatch sets the visit flag on them too.
    for (let index = 0; index < 500; index++) {
      events.push({
        project: id,
        at: LAST_HOUR + (index % 50) * MINUTE_MS,
        host: 'shop.void.app',
        path: '/',
        view: true,
        visit: true,
        label: 'Googlebot',
        group: 'search',
      });
    }
    fake.events.push(...events);
    // The tick at :02 writes the closed hour: SETTLE and the hourly lists.
    await schedulerHarness(env).tick(HOUR + 2 * MINUTE_MS);

    const all = await get<TrafficReportBody>(id, jwt, '?range=24h&report=traffic');
    const host = await get<TrafficReportBody>(
      id,
      jwt,
      '?range=24h&report=traffic&host=shop.void.app',
    );

    expect(all.totals).toMatchObject({ views: 600, visits: 40 });
    expect(host.totals).toMatchObject({ visits: 40 });
    expect(all.series.at(-2)?.visits).toBe(40);
  });
});

describe('top lists', () => {
  it('ranks a page by its views over page loads and in-app navigations', async () => {
    const { id, jwt } = await project();
    // 100 pages with 10 page loads each fill the hourly list; /a has 8 loads and 8
    // in-app navigations, 16 views in all.
    await seedDims(env.db, id, 'd1', [
      ...Array.from({ length: 100 }, (_, index) => ({
        key: ['shop.void.app', `/p${index}`, 'document'],
        measures: [10, 1],
      })),
      { key: ['shop.void.app', '/a', 'document'], measures: [8, 1] },
      { key: ['shop.void.app', '/a', 'nav'], measures: [8, 0] },
    ]);

    const pages = await get<PagesReportBody>(id, jwt, '?range=24h&report=pages');

    expect(pages.pages?.[0]).toEqual({ host: 'shop.void.app', path: '/a', views: 16, visits: 1 });
    expect(pages.kinds).toEqual({ document: 998, nav: 8 });
  });

  it('keeps a rare 5xx and a human 404 among many bot 404s in the failing paths', async () => {
    const { id, jwt } = await project();
    await seedCore(env.db, id, [{ grain: '1h', at: LAST_HOUR, requests: 1000, s5xx: 2 }]);
    const failing = (path: string, status: string, bot: number, requests: number) => ({
      key: [path, 'ssr', status, bot],
      measures: [requests, 0, 0, 0, 0, 0, 0, 0, requests, Math.floor(LAST_HOUR / 1000)],
    });
    await seedDims(env.db, id, 'd5', [
      // A scanner: 150 paths with 3 bot 404s each.
      ...Array.from({ length: 150 }, (_, index) => failing(`/wp-${index}.php`, '404', 1, 3)),
      failing('/checkout', '500', 0, 2),
      failing('/old-link', '404', 0, 1),
    ]);

    const humans = await get<ErrorsReportBody>(id, jwt, '?range=24h&report=errors');
    const everyone = await get<ErrorsReportBody>(id, jwt, '?range=24h&report=errors&traffic=all');

    expect(humans.rate5xx).toBeGreaterThan(0);
    expect(humans.topPaths?.s5xx).toMatchObject([{ path: '/checkout', requests: 2 }]);
    expect(humans.topPaths?.s404).toMatchObject([{ path: '/old-link', requests: 1 }]);
    expect(everyone.topPaths?.s5xx).toMatchObject([{ path: '/checkout', requests: 2 }]);
    expect(everyone.topPaths?.s404).toHaveLength(20);
  });
});

describe('sources', () => {
  it('counts direct arrivals, not every page a visitor opens after arriving', async () => {
    const { id, jwt } = await project();
    // 1,000 visits of 5 pages each, 300 of them from Google. Dispatch keeps no referrer
    // for the 4 later pages of each visit, so they share the direct row.
    await seedDims(env.db, id, 'd2', [
      { key: ['shop.void.app', '', '/'], measures: [700 + 4000, 700] },
      { key: ['shop.void.app', 'www.google.com', '/'], measures: [300, 300] },
    ]);

    const sources = await get<SourcesReportBody>(id, jwt, '?range=24h&report=sources');
    const overview = await get<ProjectAnalyticsBody>(id, jwt, '?range=24h');

    expect(sources.groups).toMatchObject({
      direct: { views: 700, visits: 700 },
      search: { views: 300, visits: 300 },
    });
    expect(sources.directShare).toBeCloseTo(0.7);
    expect(sources.referrers?.find((entry) => entry.referrer === '')).toMatchObject({
      views: 700,
    });
    expect(overview.referrers?.find((entry) => entry.host === '')).toMatchObject({ views: 700 });
  });
});

describe('bots', () => {
  it('totals every crawler in a prebuilt 30d list, as the merge of its days does', async () => {
    const { id, jwt } = await project();
    // 3,000 crawler keys in one day: their 30d list is far over the 96 KiB list cap.
    await seedDims(
      env.db,
      id,
      'd4',
      Array.from({ length: 3000 }, (_, index) => ({
        key: ['shop.void.app', `Crawler-${index}`, index % 2 ? 'ai' : 'search', '/', 1, '2'],
        measures: [5, 1, 100, Math.floor(TODAY / 1000) - DAY_MS / 1000],
      })),
      { grain: '1d', bucketStart: TODAY - 2 * DAY_MS },
    );
    const totals = (body: BotsReportBody) => ({
      crawlers: body.crawlers.length,
      requests: body.crawlers.reduce((sum, entry) => sum + entry.requests, 0),
      groups: [...body.groups].sort((left, right) => (left.group < right.group ? -1 : 1)),
      series: body.series.reduce(
        (sum, point) => sum + Object.values(point.byGroup).reduce((a, b) => a + b, 0),
        0,
      ),
    });

    const merged = await get<BotsReportBody>(id, jwt, '?range=30d&report=bots');
    await rebuildProjectLists(env.db, {
      range: { lo: null, hi: null },
      dayEnd: TODAY,
      after: null,
      limit: 25,
      minimal: false,
      tier: '1d',
    });
    const prebuilt = await get<BotsReportBody>(id, jwt, '?range=30d&report=bots');

    expect(merged.lists?.prebuilt).toBe(false);
    expect(prebuilt.lists?.prebuilt).toBe(true);
    expect(totals(merged)).toEqual({
      crawlers: 3000,
      requests: 15_000,
      groups: [
        { group: 'ai', requests: 7500, views: 1500 },
        { group: 'search', requests: 7500, views: 1500 },
      ],
      series: 15_000,
    });
    expect(totals(prebuilt)).toEqual(totals(merged));
  });
});

describe('provisional rows', () => {
  it('an ordinary D5 pass never replaces a deploy boost that covers more of the hour', async () => {
    const { id, jwt } = await project();
    await seedCore(env.db, id, [{ grain: '5m', at: HOUR, requests: 100, s5xx: 9 }]);
    const failing = (requests: number) => [
      {
        key: ['/api/x', 'api', '500', 0],
        measures: [requests, 0, 0, 0, 0, 0, 0, 0, requests, Math.floor(HOUR / 1000)],
      },
    ];
    const pass = (requests: number, through: number) =>
      seedDims(env.db, id, 'd5', failing(requests), {
        bucketStart: HOUR,
        provisional: true,
        through,
      });
    const shown = async () =>
      (await get<ErrorsReportBody>(id, jwt, '?range=24h&report=errors')).topPaths?.s5xx[0]
        ?.requests;

    // A boost at :45 reads the hour up to :45: 9 failures.
    await pass(9, HOUR + 45 * MINUTE_MS);
    // The ordinary pass of a later shard slot reads only up to its :30 checkpoint.
    await pass(4, HOUR + 30 * MINUTE_MS);
    expect(await shown()).toBe(9);
    // A pass that covers as much or more replaces it.
    await pass(11, HOUR + 50 * MINUTE_MS);
    expect(await shown()).toBe(11);
    // The exact hour always wins.
    await seedDims(env.db, id, 'd5', failing(12), { bucketStart: HOUR });
    await pass(13, HOUR + HOUR_MS);
    expect(await shown()).toBe(12);
  });
});

describe('gaps', () => {
  it("shows a project only its own shard's gaps", async () => {
    fakeAnalytics();
    const state = backfilledState({
      shards: [
        { lo: null, hi: 'proj_m' },
        { lo: 'proj_m', hi: null },
      ],
    });
    // The second shard's CORE fell 2 days behind, past the 24 h catch-up horizon.
    state.shards[1].coreThrough = HOUR - 2 * DAY_MS;
    const h = schedulerHarness(env, { state });
    await h.tick(HOUR + 7 * MINUTE_MS);
    const gapsOf = async (projectId: string) => {
      const response = await h.scheduler.fetch(
        new Request(`https://insights-scheduler/freshness?project=${projectId}`),
      );
      return (await response.json<{ gaps: Array<{ family: string; from: number }> }>()).gaps;
    };

    expect(h.state().gaps).toMatchObject([
      { family: 'core', from: HOUR - 2 * DAY_MS, lo: 'proj_m', hi: null },
    ]);
    expect(await gapsOf('proj_aaaaaaaaaaaa')).toEqual([]);
    expect(await gapsOf('proj_zzzzzzzzzzzz')).toMatchObject([
      { family: 'core', from: HOUR - 2 * DAY_MS },
    ]);
  });
});

describe('change and the view split', () => {
  it('compares the same covered hours while the newest closed hour waits for its bundle', async () => {
    const { id, jwt } = await project();
    // Flat traffic: 120 requests an hour for 49 hours. The newest closed hour (09:00) has
    // no 1h row yet, only its 5m rows.
    await seedCore(env.db, id, [
      ...Array.from({ length: 48 }, (_, index) => ({
        grain: '1h' as const,
        at: HOUR - (index + 2) * HOUR_MS,
        requests: 120,
      })),
      ...Array.from({ length: 12 }, (_, index) => ({
        grain: '5m' as const,
        at: LAST_HOUR + index * 5 * MINUTE_MS,
        requests: 10,
      })),
    ]);

    const traffic = await get<TrafficReportBody>(id, jwt, '?range=24h&report=traffic');
    expect(traffic.totals.change.requests).toBe(0);

    // At 10:01 CORE has written up to 09:55 only: both windows end at 09:00.
    await env.db
      .delete(insightCore)
      .where(
        and(
          eq(insightCore.project_id, id),
          sql`${insightCore.bucket_start} = ${new Date(HOUR - 5 * MINUTE_MS).toISOString()}::timestamptz`,
        ),
      );
    const scheduler = schedulerAnswering({ coreThrough: HOUR - 5 * MINUTE_MS });
    const early = await get<TrafficReportBody>(id, jwt, '?range=24h&report=traffic', {
      INSIGHTS_SCHEDULER: scheduler.namespace,
    });
    expect(early.totals.change.requests).toBe(0);
  });

  it('splits page loads and in-app navigations over the hours the lists hold', async () => {
    const { id, jwt } = await project();
    await seedCore(env.db, id, [
      { grain: '1h', at: LAST_HOUR, requests: 100, views: 100 },
      // The current hour: CORE counts it, the hourly lists do not hold it yet.
      { grain: '5m', at: HOUR, requests: 50, views: 50 },
    ]);
    // requests · views · nav views of the closed hour.
    await seedDims(env.db, id, 'd3', [
      { key: ['shop.void.app', 'US', 'desktop', 'Chrome', 0], measures: [100, 100, 20] },
    ]);

    const overview = await get<ProjectAnalyticsBody>(id, jwt, '?range=24h');

    expect(overview.totals).toMatchObject({ views: 150, navViews: 20, documentViews: 80 });
  });
});

describe('estimated', () => {
  it('is set only when a body holds an estimate', async () => {
    const { id, jwt } = await project();
    await seedCore(env.db, id, [
      { grain: '1h', at: LAST_HOUR, requests: 100, views: 10, bins: [0, 0, 0, 100] },
    ]);
    await seedDims(env.db, id, 'd1', [
      { key: ['shop.void.app', '/', 'document'], measures: [10, 4] },
    ]);
    const estimated = async (query: string) =>
      (await get<{ estimated: boolean }>(id, jwt, query)).estimated;

    // Exact sums and complete lists.
    expect(await estimated('?range=24h&report=traffic')).toBe(false);
    expect(await estimated('?range=24h&report=pages')).toBe(false);
    expect(await estimated('?range=24h&report=errors')).toBe(false);
    // Percentiles merged from a histogram.
    expect(await estimated('?range=24h&report=performance')).toBe(true);

    // More pages than the hourly list keeps: the list is cut.
    await seedDims(
      env.db,
      id,
      'd1',
      Array.from({ length: 101 }, (_, index) => ({
        key: ['shop.void.app', `/p${index}`, 'document'],
        measures: [1, 0],
      })),
      { bucketStart: LAST_HOUR - HOUR_MS },
    );
    expect(await estimated('?range=24h&report=pages')).toBe(true);

    // A day of crawler data spread over the 6 h buckets of 7d.
    await seedDims(
      env.db,
      id,
      'd4',
      [{ key: ['shop.void.app', 'GPTBot', 'ai', '/', 1, '2'], measures: [4, 0, 0, 0] }],
      { grain: '1d', bucketStart: TODAY - DAY_MS },
    );
    expect(await estimated('?range=7d&report=bots')).toBe(true);
    expect(await estimated('?range=30d&report=bots')).toBe(false);
  });
});
