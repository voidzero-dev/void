// The Insights read path: GET /projects/:id/analytics without `path` (the overview)
// and with `report=<name>` read Postgres rollups only (design doc 0101 D13, D21, D22).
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
import { defaultInsightsCapacity } from '../../src/analytics/insights/capacity.ts';
import type { DimsFamily, DimsRow } from '../../src/analytics/insights/dims-query.ts';
import { writeDimsRecords } from '../../src/analytics/insights/dims-writer.ts';
import {
  clearInsightsFreshnessCache,
  computeInsightsFreshness,
} from '../../src/analytics/insights/freshness.ts';
import type { InsightsFreshness } from '../../src/analytics/insights/freshness.ts';
import { buildDims } from '../../src/analytics/insights/lists.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS, newShard } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache } from '../../src/analytics/insights/read.ts';
import { referrerGroup } from '../../src/analytics/insights/report-read.ts';
import type {
  AudienceReportBody,
  BotsReportBody,
  DeploysReportBody,
  ErrorsReportBody,
  InsightReportName,
  PagesReportBody,
  PerformanceReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from '../../src/analytics/insights/report-types.ts';
import { InsightsScheduler, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { ProjectAnalyticsBody } from '../../src/analytics/visit-queries.ts';
import app from '../../src/index.ts';
import { deployments, domains, insightCore } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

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
  vi.unstubAllGlobals();
});

/** 10:07:30 UTC. The current hour starts at HOUR; the last closed hour at HOUR - 1 h. */
const NOW = Date.UTC(2026, 11, 14, 10, 7, 30);
const HOUR = Date.UTC(2026, 11, 14, 10);
const LAST_HOUR = HOUR - HOUR_MS;
const SEEN = Math.floor((LAST_HOUR + 30 * MINUTE_MS) / 1000);

type CoreSeed = {
  grain: '5m' | '1h' | '1d';
  at: number;
  type?: string;
  deploy?: string;
  requests?: number;
  bytes?: number;
  views?: number;
  visits?: number;
  bot_requests?: number;
  bot_views?: number;
  s4xx?: number;
  s404?: number;
  bot_s4xx?: number;
  s5xx?: number;
  cache_hit?: number;
  cache_miss?: number;
  p50?: number;
  p95?: number;
  bins?: Array<number>;
};

async function seedCore(projectId: string, rows: ReadonlyArray<CoreSeed>) {
  await env.db.insert(insightCore).values(
    rows.map(({ grain, at, type, deploy, p50, p95, bins, ...measures }) => ({
      project_id: projectId,
      grain,
      bucket_start: new Date(at).toISOString(),
      type: type ?? 'ssr',
      deploy_id: deploy ?? 'dpl_new',
      ...measures,
      p50_ms: p50 ?? null,
      p95_ms: p95 ?? null,
      latency_bins: bins ?? [],
    })),
  );
}

async function seedDims(
  projectId: string,
  family: DimsFamily,
  rows: Array<Omit<DimsRow, 'projectId'>>,
  minimal = false,
) {
  const records = buildDims(
    family,
    rows.map((row) => ({ ...row, projectId })),
    { scale: 'hourly', minimal },
  );
  await writeDimsRecords(
    env.db,
    { grain: '1h', bucketStart: LAST_HOUR, provisional: false, source: 'hourly' },
    records.values(),
  );
}

/** 48 latency bins with `count` requests in bin `index`. */
function binsAt(index: number, count: number): Array<number> {
  return Array.from({ length: 49 }, (_, position) => (position === index ? count : 0));
}

/** 8 coarse D5 bins: `fast` under 50 ms, `slow` at or over 5 s. */
function coarse(fast: number, slow: number): Array<number> {
  return [fast, 0, 0, 0, 0, 0, 0, slow];
}

/** A project with two hosts and a full hour of rollups. */
async function seededProject() {
  const owner = await createTestUser(env.db, 'insights-owner');
  const project = await createTestProject(env.db, owner.id, 'shop');
  await env.db.insert(domains).values({
    id: 'dom_shop',
    project_id: project.id,
    hostname: 'shop.example.com',
    cf_hostname_id: 'cf-shop',
    status: 'active',
  });
  await seedCore(project.id, [
    {
      grain: '1h',
      at: LAST_HOUR,
      requests: 100,
      bytes: 1000,
      views: 40,
      visits: 12,
      bot_requests: 30,
      bot_views: 10,
      s4xx: 6,
      s404: 4,
      bot_s4xx: 3,
      s5xx: 2,
      cache_hit: 50,
      cache_miss: 50,
      p50: 20,
      p95: 80,
      bins: binsAt(10, 100),
    },
    {
      grain: '1h',
      at: LAST_HOUR - HOUR_MS,
      type: 'static',
      deploy: 'dpl_old',
      requests: 50,
      bytes: 500,
    },
    // SETTLE wrote the last hour, so its 5m rows do not count again.
    { grain: '5m', at: LAST_HOUR, requests: 999, views: 999 },
    // The current hour comes from 5m rows.
    { grain: '5m', at: HOUR, requests: 10, views: 5, bins: binsAt(12, 10) },
  ]);
  await seedDims(project.id, 'd1', [
    { key: ['shop.void.app', '/docs', 'document'], measures: [30, 10] },
    { key: ['shop.example.com', '/blog', 'nav'], measures: [5, 2] },
  ]);
  await seedDims(project.id, 'd2', [
    { key: ['shop.void.app', '', '/docs'], measures: [20, 8] },
    { key: ['shop.void.app', 'news.ycombinator.com', '/docs'], measures: [10, 2] },
    { key: ['shop.example.com', 'chatgpt.com', '/blog'], measures: [5, 2] },
    // A move between the project's own hosts is not a source.
    { key: ['shop.void.app', 'shop.example.com', '/docs'], measures: [3, 0] },
  ]);
  await seedDims(project.id, 'd3', [
    // requests · views · nav views
    { key: ['shop.void.app', 'DE', 'desktop', 'Chrome', 0], measures: [60, 30, 0] },
    { key: ['shop.example.com', 'US', 'mobile', 'Safari', 0], measures: [20, 5, 5] },
    { key: ['shop.void.app', 'US', 'desktop', 'Other', 1], measures: [30, 10, 0] },
  ]);
  await seedDims(project.id, 'd4', [
    { key: ['shop.void.app', 'GPTBot', 'ai', '/llms.txt', 3, '2'], measures: [5, 0, 500, SEEN] },
    { key: ['shop.void.app', 'GPTBot', 'ai', '/docs', 1, '2'], measures: [8, 8, 800, SEEN] },
    {
      key: ['shop.example.com', 'Googlebot', 'search', '/blog', 1, '2'],
      measures: [2, 2, 100, SEEN],
    },
    { key: ['shop.void.app', 'GPTBot', 'ai', '/app.js', 7, '2'], measures: [4, 0, 40, SEEN] },
  ]);
  await seedDims(project.id, 'd5', [
    { key: ['/api/x', 'api', '500', 0], measures: [30, ...coarse(30, 0), SEEN] },
    { key: ['/wp-login.php', 'ssr', '404', 1], measures: [12, ...coarse(12, 0), SEEN] },
    { key: ['/slow', 'ssr', '200', 0], measures: [25, ...coarse(0, 25), SEEN] },
  ]);
  return { owner, project };
}

async function get(
  projectId: string,
  jwt: string,
  query = '',
  extraEnv: Record<string, unknown> = {},
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics${query}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    { ...env, ...extraEnv },
  );
}

type Bodies = {
  overview: ProjectAnalyticsBody;
  traffic: TrafficReportBody;
  pages: PagesReportBody;
  sources: SourcesReportBody;
  audience: AudienceReportBody;
  bots: BotsReportBody;
  errors: ErrorsReportBody;
  performance: PerformanceReportBody;
  deploys: DeploysReportBody;
};

async function json<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  return response.json<T>();
}

/** A scheduler double that answers `/freshness` with `freshness`. */
function schedulerAnswering(freshness: Partial<InsightsFreshness>) {
  const calls: Array<string> = [];
  const value: InsightsFreshness = {
    lastTickAt: NOW - 3 * MINUTE_MS,
    coreThrough: HOUR + 5 * MINUTE_MS,
    dimsThrough: HOUR,
    dailyThrough: null,
    tiers: { core: '5m', d1d4: '1h', d5: '30m' },
    nextCoreAt: HOUR + 12 * MINUTE_MS,
    nextDimsAt: HOUR + HOUR_MS + 2 * MINUTE_MS,
    heldBack: null,
    gaps: [],
    ...freshness,
  };
  return {
    calls,
    namespace: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string) => {
          calls.push(url);
          return Response.json(value);
        },
      }),
    },
  };
}

describe('GET /projects/:id/analytics from the Insights rollups', () => {
  it('builds the overview from Postgres with no Cloudflare call and no read unit', async () => {
    const { owner, project } = await seededProject();
    const cf = mockCfApi();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const budget = readBudgetNamespace();

    const body = await json<Bodies['overview']>(
      await get(project.id, owner.jwt, '?range=24h', {
        SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
      }),
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cf.state.recordedCalls).toHaveLength(0);
    expect(budget.calls.begin).toBe(0);
    expect(body).toMatchObject({
      projectId: project.id,
      range: '24h',
      bucketSeconds: 3600,
      filter: { host: null, path: null, traffic: 'human' },
      totals: { views: 45, humanViews: 35, botViews: 10, navViews: 5, documentViews: 40 },
      topPages: [
        { path: '/docs', views: 30 },
        { path: '/blog', views: 5 },
      ],
      referrers: [
        { host: '', views: 20, visits: 8 },
        { host: 'news.ycombinator.com', views: 10, visits: 2 },
        { host: 'chatgpt.com', views: 5, visits: 2 },
      ],
      countries: [
        { code: 'DE', views: 30 },
        { code: 'US', views: 5 },
      ],
      devices: [
        { device: 'desktop', views: 30 },
        { device: 'mobile', views: 5 },
      ],
      tier: '5m',
      estimated: true,
      gaps: [],
      lists: { tier: '1h', complete: true },
    });
    expect(body.series).toHaveLength(24);
    expect(body.series.at(-2)).toMatchObject({ views: 40, botViews: 10 });
    expect(body.series.at(-1)).toMatchObject({ views: 5, botViews: 0 });
    expect(body.bots.labels).toEqual([
      { key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 8 },
      { key: 'Googlebot', name: 'Googlebot', category: 'search', views: 2 },
    ]);
    expect(body.bots.series.at(-2)).toMatchObject({
      human: 30,
      byLabel: { GPTBot: 8, Googlebot: 2 },
    });
    expect(typeof body.generatedAt).toBe('string');
    expect(body.dataThrough).toBe(new Date(HOUR + 5 * MINUTE_MS).toISOString().slice(0, 19) + 'Z');
    // Old CLIs print "platform is busy" for any `stale`: never set when not held back.
    expect(body).not.toHaveProperty('stale');
  });

  it('narrows the views series and every list with host', async () => {
    const { owner, project } = await seededProject();

    const body = await json<Bodies['overview']>(
      await get(project.id, owner.jwt, '?range=24h&host=shop.example.com&traffic=all'),
    );

    expect(body.filter).toEqual({ host: 'shop.example.com', path: null, traffic: 'all' });
    // shop.example.com: 5 human views (D1 host totals) + 2 bot views (D4 host totals).
    expect(body.series.at(-2)).toMatchObject({ views: 7, botViews: 2 });
    expect(body.totals).toMatchObject({ views: 7, botViews: 2 });
    expect(body.topPages).toEqual([{ path: '/blog', views: 7 }]);
    expect(body.referrers).toEqual([{ host: 'chatgpt.com', views: 5, visits: 2 }]);
    expect(body.countries).toEqual([{ code: 'US', views: 5 }]);
    expect(body.bots.labels).toEqual([
      { key: 'Googlebot', name: 'Googlebot', category: 'search', views: 2 },
    ]);
    // The lists lag an hour behind, so the series says which tier it follows.
    expect(body.tier).toBe('1h');

    const pages = await json<Bodies['pages']>(
      await get(project.id, owner.jwt, '?range=24h&host=shop.void.app&report=pages'),
    );
    expect(pages.pages).toEqual([{ host: 'shop.void.app', path: '/docs', views: 30, visits: 10 }]);
    const bots = await json<Bodies['bots']>(
      await get(project.id, owner.jwt, '?range=24h&host=shop.example.com&report=bots'),
    );
    expect(bots.crawlers.map((entry: { label: string }) => entry.label)).toEqual(['Googlebot']);
    const traffic = await json<Bodies['traffic']>(
      await get(project.id, owner.jwt, '?range=24h&host=shop.example.com&report=traffic'),
    );
    expect(traffic).toMatchObject({
      requestsWholeProject: true,
      totals: { requests: 160, views: 7, visits: 2 },
    });
  });

  it('returns no path or referrer cell from stored rows in minimal mode', async () => {
    const { owner, project } = await seededProject();
    const minimal = { PLATFORM_RUNTIME_LOGS: 'minimal' };
    const bodies: Partial<Bodies> = {};
    for (const report of [
      '' as const,
      'traffic' as const,
      'pages' as const,
      'sources' as const,
      'audience' as const,
      'bots' as const,
      'errors' as const,
      'performance' as const,
      'deploys' as const,
    ]) {
      const query = report ? `?range=24h&traffic=all&report=${report}` : '?range=24h&traffic=all';
      const name = report === '' ? 'overview' : report;
      bodies[name] = await json(await get(project.id, owner.jwt, query, minimal));
    }

    expect(bodies.overview).toMatchObject({ pathsHidden: true, topPages: null, referrers: null });
    expect(bodies.pages).toMatchObject({ hidden: 'not_recorded', pages: null, landing: null });
    expect(bodies.sources).toMatchObject({
      hidden: 'not_recorded',
      referrers: null,
      refPages: null,
    });
    expect(bodies.bots).toMatchObject({ hidden: 'not_recorded', files: null });
    expect(bodies.errors?.topPaths).toBeNull();
    expect(bodies.performance?.slowPaths).toBeNull();
    // What is not a path stays: countries, crawlers by label, counts.
    expect(bodies.audience?.countries).toHaveLength(2);
    expect(bodies.bots?.crawlers).toHaveLength(2);
    expect(bodies.errors?.count404).toBe(4);
    const text = JSON.stringify(bodies);
    for (const stored of [
      '/docs',
      '/blog',
      '/api/x',
      '/slow',
      '/llms.txt',
      'news.ycombinator.com',
      'chatgpt.com',
    ]) {
      expect(text).not.toContain(stored);
    }
  });

  it('serves each report from the rollups', async () => {
    const { owner, project } = await seededProject();
    await env.db.insert(deployments).values([
      {
        id: 'dpl_old',
        project_id: project.id,
        status: 'live',
        deployed_at: '2026-12-13 20:00:00',
        commit: 'abc1234',
      },
      {
        id: 'dpl_new',
        project_id: project.id,
        status: 'live',
        deployed_at: '2026-12-14 08:30:00',
        commit: 'def5678',
      },
    ]);
    const report = async <N extends InsightReportName>(name: N, query = '') =>
      json<Bodies[N]>(await get(project.id, owner.jwt, `?range=24h&report=${name}${query}`));

    const traffic = await report('traffic');
    expect(traffic).toMatchObject({
      report: 'traffic',
      requestsWholeProject: false,
      viewsHidden: false,
      totals: {
        requests: 160,
        bytes: 1500,
        views: 45,
        visits: 12,
        botRequests: 30,
        cachedShare: 0.5,
      },
    });
    expect(traffic.series.at(-2)?.byType).toEqual({ ssr: { requests: 100, bytes: 1000 } });
    // Production deploys inside the range, oldest first, for the dashboard chart markers.
    expect(traffic.markers).toEqual([
      { id: 'dpl_old', deployedAt: '2026-12-13T20:00:00Z' },
      { id: 'dpl_new', deployedAt: '2026-12-14T08:30:00Z' },
    ]);
    // 24h lists are merged at read time, never the daily build.
    expect((await report('pages')).lists?.prebuilt).toBe(false);
    // The overview body carries no markers; only report bodies read deploys.
    const overview = await json<Record<string, unknown>>(
      await get(project.id, owner.jwt, '?range=24h'),
    );
    expect(overview.markers).toBeUndefined();

    const errors = await report('errors');
    expect(errors).toMatchObject({ count404: 4, rate5xx: 2 / 160, bot4xxShare: 0.5 });
    expect(errors.topPaths?.s5xx).toMatchObject([{ path: '/api/x', status: '500', requests: 30 }]);
    // The default traffic is humans; the 404 came from a bot.
    expect(errors.topPaths?.s404).toEqual([]);
    expect((await report('errors', '&traffic=all')).topPaths?.s404).toMatchObject([
      { path: '/wp-login.php', requests: 12 },
    ]);

    const performance = await report('performance');
    // One 1h row for one deploy: the hour's p50/p95 are exact; the current hour merges 5m bins.
    expect(performance.series.at(-2)?.byType.ssr).toEqual({ p50: 20, p95: 80, exact: true });
    expect(performance.series.at(-1)?.byType.ssr?.exact).toBe(false);
    expect(performance.slowPaths?.[0]).toMatchObject({ path: '/slow', requests: 25 });
    expect(performance.slowPaths?.[0]?.p95).toBe(5000);

    const sources = await report('sources');
    expect(sources.referrers).toEqual([
      { referrer: '', group: 'direct', views: 20, visits: 8 },
      { referrer: 'news.ycombinator.com', group: 'social', views: 10, visits: 2 },
      { referrer: 'chatgpt.com', group: 'ai', views: 5, visits: 2 },
    ]);
    expect(sources.directShare).toBeCloseTo(8 / 12);

    const audience = await report('audience', '&traffic=all');
    expect(audience.countries).toEqual([
      { code: 'DE', views: 30, requests: 60 },
      { code: 'US', views: 15, requests: 50 },
    ]);

    const bots = await report('bots');
    expect(bots.crawlers[0]).toMatchObject({
      label: 'GPTBot',
      group: 'ai',
      requests: 17,
      classes: { llms: 5, page: 8, asset: 4 },
      status: { s2xx: 17 },
    });
    expect(bots.cards).toEqual({ llms: { requests: 5 }, robots: { requests: 0 } });
    // Static assets are left out of the files agents read.
    expect(bots.files?.map((entry: { path: string }) => entry.path)).toEqual([
      '/docs',
      '/llms.txt',
      '/blog',
    ]);

    const pages = await report('pages');
    expect(pages).toMatchObject({ hidden: null, kinds: { document: 30, nav: 5 } });
    expect(pages.landing).toEqual([
      { host: 'shop.void.app', path: '/docs', views: 30, visits: 10 },
      { host: 'shop.example.com', path: '/blog', views: 5, visits: 2 },
    ]);

    const deploys = await report('deploys');
    expect(deploys.deploys.map((entry: { id: string }) => entry.id)).toEqual([
      'dpl_new',
      'dpl_old',
    ]);
    expect(deploys.deploys[0]).toMatchObject({
      commit: 'def5678',
      deployedAt: '2026-12-14T08:30:00Z',
      requests: 110,
      rate5xx: 2 / 110,
    });
    expect(deploys.deploys[1]).toMatchObject({
      requests: 50,
      firstSeen: '2026-12-14T08:00:00Z',
      lastSeen: '2026-12-14T09:00:00Z',
      requestsPerHour: 50,
    });
    expect(deploys.series48h.at(-3)?.byDeploy).toEqual({ dpl_old: 50 });
    // The newer deploy took over: no rollback.
    expect(deploys.rollbacks).toEqual([]);
    expect(deploys.series48h).toHaveLength(48);
    expect(deploys.series48h.at(-1)?.byDeploy).toEqual({ dpl_new: 10 });
  });

  it('hides the page-view reports while analytics is off', async () => {
    const { owner, project } = await seededProject();
    await get(project.id, owner.jwt);
    const putOff = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/analytics/settings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${owner.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }),
      env,
    );
    expect(putOff.status).toBe(200);

    const pages = await json<Bodies['pages']>(
      await get(project.id, owner.jwt, '?range=24h&report=pages'),
    );
    expect(pages).toMatchObject({ enabled: false, hidden: 'analytics_off', pages: null });
    const traffic = await json<Bodies['traffic']>(
      await get(project.id, owner.jwt, '?range=24h&report=traffic'),
    );
    expect(traffic).toMatchObject({ viewsHidden: true, totals: { requests: 160, views: 0 } });
    const errors = await json<Bodies['errors']>(
      await get(project.id, owner.jwt, '?range=24h&report=errors'),
    );
    expect(errors.count404).toBe(4);
  });

  /**
   * More document paths than the hourly pages list keeps (100), client
   * navigations of humans and bots on two hosts.
   */
  async function seedNavigations(minimal: boolean) {
    const owner = await createTestUser(env.db, 'insights-nav-owner');
    const project = await createTestProject(env.db, owner.id, 'nav');
    await env.db.insert(domains).values({
      id: 'dom_nav',
      project_id: project.id,
      hostname: 'nav.example.com',
      cf_hostname_id: 'cf-nav',
      status: 'active',
    });
    await seedCore(project.id, [
      { grain: '1h', at: LAST_HOUR, requests: 500, views: 251, bot_requests: 13, bot_views: 13 },
    ]);
    await seedDims(
      project.id,
      'd1',
      [
        ...Array.from({ length: 101 }, (_, index) => ({
          key: ['nav.void.app', `/doc/${index}`, 'document'],
          measures: [2, 1],
        })),
        ...Array.from({ length: 30 }, (_, index) => ({
          key: ['nav.void.app', `/nav/${index}`, 'nav'],
          measures: [1, 0],
        })),
        { key: ['nav.example.com', '/blog', 'nav'], measures: [6, 1] },
      ],
      minimal,
    );
    await seedDims(
      project.id,
      'd3',
      [
        { key: ['nav.void.app', 'DE', 'desktop', 'Chrome', 0], measures: [400, 232, 30] },
        { key: ['nav.void.app', 'US', 'desktop', 'Other', 1], measures: [10, 10, 4] },
        { key: ['nav.example.com', 'US', 'mobile', 'Safari', 0], measures: [8, 6, 6] },
        { key: ['nav.example.com', 'US', 'desktop', 'Other', 1], measures: [3, 3, 1] },
      ],
      minimal,
    );
    await seedDims(
      project.id,
      'd4',
      [
        { key: ['nav.void.app', 'GPTBot', 'ai', '/docs', 1, '2'], measures: [10, 10, 100, SEEN] },
        {
          key: ['nav.example.com', 'Googlebot', 'search', '/blog', 1, '2'],
          measures: [3, 3, 30, SEEN],
        },
      ],
      minimal,
    );
    return { owner, project };
  }

  it.each([false, true])(
    'counts every client navigation of humans and bots (minimal logs: %s)',
    async (minimal) => {
      const { owner, project } = await seedNavigations(minimal);
      const extraEnv = minimal ? { PLATFORM_RUNTIME_LOGS: 'minimal' } : {};

      const body = await json<Bodies['overview']>(
        await get(project.id, owner.jwt, '?range=24h', extraEnv),
      );
      // 30 + 6 human and 4 + 1 bot nav views; the pages list holds few of them.
      expect(body.totals).toMatchObject({ views: 251, navViews: 41, documentViews: 210 });

      const host = await json<Bodies['overview']>(
        await get(project.id, owner.jwt, '?range=24h&host=nav.example.com&traffic=all', extraEnv),
      );
      expect(host.totals).toMatchObject({ views: 9, navViews: 7, documentViews: 2 });
    },
  );

  it.each([
    ['?report=visitors', 'invalid report parameter'],
    ['?report=pages&path=/docs', 'invalid path parameter'],
  ])('refuses %s', async (query, error) => {
    const { owner, project } = await seededProject();
    const res = await get(project.id, owner.jwt, query);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error });
  });
});

describe('7d bodies', () => {
  const TODAY = Date.UTC(2026, 11, 14);

  async function seedPages(
    projectId: string,
    grain: '1h' | '1d',
    bucketStart: number,
    path: string,
    views: number,
  ) {
    const records = buildDims(
      'd1',
      [{ projectId, key: ['shop.void.app', path, 'document'], measures: [views, 1] }],
      { scale: grain === '1d' ? 'daily' : 'hourly', minimal: false },
    );
    await writeDimsRecords(
      env.db,
      {
        grain,
        bucketStart,
        provisional: false,
        source: grain === '1d' ? 'daily_pass' : 'hourly',
      },
      records.values(),
    );
  }

  it('counts a closed day from its hourly lists until its daily pass has run', async () => {
    const owner = await createTestUser(env.db, 'insights-owner');
    const project = await createTestProject(env.db, owner.id, 'shop');
    // Today 00:05: yesterday has 24 hourly rows and no 1d row yet.
    vi.setSystemTime(TODAY + 5 * MINUTE_MS);
    for (let hour = 0; hour < 24; hour++) {
      await seedPages(project.id, '1h', TODAY - DAY_MS + hour * HOUR_MS, '/yesterday', 10);
    }
    // A day with its 1d row: the 1d row wins, its hourly row does not count again.
    await seedPages(project.id, '1d', TODAY - 2 * DAY_MS, '/older', 5);
    await seedPages(project.id, '1h', TODAY - 2 * DAY_MS + HOUR_MS, '/older', 99);

    const body = await json<Bodies['overview']>(await get(project.id, owner.jwt, '?range=7d'));

    expect(body.topPages).toEqual([
      { path: '/yesterday', views: 240 },
      { path: '/older', views: 5 },
    ]);
    // Yesterday's list is not final until its daily pass.
    expect(body.lists).toMatchObject({ provisional: true });
  });

  it('compares 7 whole UTC days with the 7 before them', async () => {
    const owner = await createTestUser(env.db, 'insights-owner');
    const project = await createTestProject(env.db, owner.id, 'shop');
    const days: Array<CoreSeed> = [];
    for (let day = 1; day <= 14; day++) {
      days.push({ grain: '1d', at: TODAY - day * DAY_MS, requests: day <= 7 ? 20 : 10 });
    }
    await seedCore(project.id, days);

    const traffic = await json<Bodies['traffic']>(
      await get(project.id, owner.jwt, '?range=7d&report=traffic'),
    );

    expect(traffic.totals.change.requests).toBe(1);
  });
});

describe('Insights freshness and the legacy stale field', () => {
  it('takes generatedAt, dataThrough and the next run from the scheduler', async () => {
    const { owner, project } = await seededProject();
    const scheduler = schedulerAnswering({});

    const body = await json<Bodies['overview']>(
      await get(project.id, owner.jwt, '?range=24h', { INSIGHTS_SCHEDULER: scheduler.namespace }),
    );

    expect(scheduler.calls).toEqual([`https://insights-scheduler/freshness?project=${project.id}`]);
    expect(body).toMatchObject({
      generatedAt: '2026-12-14T10:04:30Z',
      dataThrough: '2026-12-14T10:05:00Z',
      tier: '5m',
      nextUpdateAt: '2026-12-14T10:12:00Z',
      lists: { dataThrough: '2026-12-14T10:00:00Z', nextUpdateAt: '2026-12-14T11:02:00Z' },
    });
    expect(body).not.toHaveProperty('stale');
  });

  it.each(['rate_limited', 'paused', 'degraded'] as const)(
    'sets stale only while the scheduler is held back (%s)',
    async (reason) => {
      const { owner, project } = await seededProject();
      const until = NOW + 4 * MINUTE_MS;
      const scheduler = schedulerAnswering({ heldBack: { reason, until } });

      const body = await json<Bodies['errors']>(
        await get(project.id, owner.jwt, '?range=24h&report=errors', {
          INSIGHTS_SCHEDULER: scheduler.namespace,
        }),
      );

      expect(body.stale).toEqual({
        cachedAt: '2026-12-14T10:04:30Z',
        reason: 'rate_limited',
        retryAfterSeconds: 240,
      });
    },
  );

  it('reports the gaps that overlap the range', async () => {
    const { owner, project } = await seededProject();
    const scheduler = schedulerAnswering({
      gaps: [
        { family: 'core', from: LAST_HOUR - 3 * HOUR_MS, to: LAST_HOUR - 2 * HOUR_MS },
        { family: 'core', from: NOW - 3 * 24 * HOUR_MS, to: NOW - 2.5 * 24 * HOUR_MS },
        { family: 'dims', from: LAST_HOUR - HOUR_MS, to: LAST_HOUR },
      ],
    });

    const body = await json<Bodies['traffic']>(
      await get(project.id, owner.jwt, '?range=24h&report=traffic', {
        INSIGHTS_SCHEDULER: scheduler.namespace,
      }),
    );

    expect(body.gaps).toEqual([{ from: '2026-12-14T06:00:00Z', to: '2026-12-14T07:00:00Z' }]);
  });

  it('answers /freshness from the scheduler state of the project shard', async () => {
    const storage = new Map<string, unknown>();
    const state: InsightsState = emptyInsightsState();
    state.shards = [
      { ...newShard({ lo: null, hi: 'proj_m' }), coreThrough: HOUR, dimsThrough: LAST_HOUR },
      {
        ...newShard({ lo: 'proj_m', hi: null }),
        coreThrough: HOUR - 5 * MINUTE_MS,
        dimsThrough: HOUR,
      },
    ];
    state.pausedUntil = NOW + 2 * MINUTE_MS;
    storage.set('insights:state', state);
    const ctx = {
      storage: {
        get: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
        put: async () => {},
        getAlarm: async () => null,
        setAlarm: async () => {},
      },
    };
    const scheduler = new InsightsScheduler(ctx as unknown as DurableObjectState, env as never);

    const res = await scheduler.fetch(
      new Request('https://insights-scheduler/freshness?project=proj_zzzzzzzzzzzz'),
    );
    const body = await res.json<InsightsFreshness>();

    expect(body).toMatchObject({
      coreThrough: HOUR - 5 * MINUTE_MS,
      dimsThrough: HOUR,
      tiers: { core: '5m', d1d4: '1h', d5: '30m' },
      heldBack: { reason: 'rate_limited', until: NOW + 2 * MINUTE_MS },
    });
    // The second of two shards bundles in slot 5: 25 min after the hour, plus the lag.
    expect(body.nextDimsAt).toBe(HOUR + HOUR_MS + 25 * MINUTE_MS + 2 * MINUTE_MS);
  });

  it('marks a degraded or paused scheduler as held back', () => {
    const state = emptyInsightsState();
    const capacity = defaultInsightsCapacity(false);
    // Step 1 only slows the lists, so released CLIs must not print "platform is busy".
    state.degradeStep = 1;
    const tickWith = (core: typeof capacity.coreTier) =>
      ({
        tiers: { core, d1d4: '1h', d5: '1h', bundleSlots: capacity.bundleSlots },
      }) as unknown as NonNullable<typeof state.lastTick>;
    state.lastTick = tickWith(capacity.coreTier);
    expect(computeInsightsFreshness(state, capacity, null, NOW, 2 * MINUTE_MS).heldBack).toBeNull();
    state.degradeStep = 2;
    state.lastTick = tickWith('15m');
    // CORE now runs every 15 min, so the next run is the 15-min boundary plus the lag.
    expect(computeInsightsFreshness(state, capacity, null, NOW, 2 * MINUTE_MS).heldBack).toEqual({
      reason: 'degraded',
      until: HOUR + 17 * MINUTE_MS,
    });
    state.degradeStep = 0;
    expect(
      computeInsightsFreshness(state, { ...capacity, paused: true }, null, NOW, 2 * MINUTE_MS)
        .heldBack?.reason,
    ).toBe('paused');
    expect(computeInsightsFreshness(state, capacity, null, NOW, 2 * MINUTE_MS).heldBack).toBeNull();
  });
});

describe('referrer groups', () => {
  it.each([
    ['', 'direct'],
    ['www.google.com', 'search'],
    ['google.co.uk', 'search'],
    ['gemini.google.com', 'ai'],
    ['chatgpt.com', 'ai'],
    ['old.reddit.com', 'social'],
    ['docs.example.com', 'other'],
  ])('%s is %s', (host, group) => {
    expect(referrerGroup(host)).toBe(group);
  });
});
