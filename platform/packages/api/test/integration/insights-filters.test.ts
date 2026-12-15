// Filters an Insights report cannot apply are refused (PR #1270 review). insight_core and
// the D5 path lists have no host, D2 referrers hold human views only and D4 bots only, so
// a report never answers with numbers that ignore the host or traffic it was asked for.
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
import { clearInsightsFreshnessCache } from '../../src/analytics/insights/freshness.ts';
import { HOUR_MS, MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache } from '../../src/analytics/insights/read.ts';
import type {
  BotsReportBody,
  ErrorsReportBody,
  InsightReportName,
  PerformanceReportBody,
  SourcesReportBody,
} from '../../src/analytics/insights/report-types.ts';
import app from '../../src/index.ts';
import { domains } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { HOUR, seedCore, seedDims } from './insights-harness.ts';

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
});

const NOW = Date.UTC(2026, 11, 14, 10, 7, 30);
const LAST_HOUR = HOUR - HOUR_MS;
const SEEN = Math.floor((LAST_HOUR + 30 * MINUTE_MS) / 1000);
const A = 'shop.void.app';
const B = 'shop.example.com';

/** Two hosts. Each host has its own referrers and bots; errors and latency have no host. */
async function twoHostProject() {
  const owner = await createTestUser(env.db, 'filters-owner');
  const project = await createTestProject(env.db, owner.id, 'shop');
  await env.db.insert(domains).values({
    id: 'dom_shop',
    project_id: project.id,
    hostname: B,
    cf_hostname_id: 'cf-shop',
    status: 'active',
  });
  await seedCore(env.db, project.id, [
    {
      grain: '1h',
      at: LAST_HOUR,
      requests: 100,
      views: 40,
      bot_requests: 30,
      s4xx: 6,
      s404: 4,
      bot_s4xx: 3,
      s5xx: 2,
      p50: 20,
      p95: 80,
    },
  ]);
  await seedDims(env.db, project.id, 'd2', [
    { key: [A, 'news.ycombinator.com', '/docs'], measures: [10, 2] },
    { key: [B, 'chatgpt.com', '/blog'], measures: [5, 2] },
  ]);
  await seedDims(env.db, project.id, 'd4', [
    { key: [A, 'GPTBot', 'ai', '/docs', 1, '2'], measures: [8, 8, 800, SEEN] },
    { key: [B, 'Googlebot', 'search', '/blog', 1, '2'], measures: [2, 2, 100, SEEN] },
  ]);
  await seedDims(env.db, project.id, 'd5', [
    { key: ['/api/x', 'api', '500', 0], measures: [30, 30, 0, 0, 0, 0, 0, 0, 0, SEEN] },
    { key: ['/wp-login.php', 'ssr', '404', 1], measures: [12, 12, 0, 0, 0, 0, 0, 0, 0, SEEN] },
  ]);
  return { owner, project };
}

async function read(projectId: string, jwt: string, report: InsightReportName, query = '') {
  return app.fetch(
    new Request(
      `http://localhost/projects/${projectId}/analytics?range=24h&report=${report}${query}`,
      {
        headers: { Authorization: `Bearer ${jwt}` },
      },
    ),
    env,
  );
}

async function refusal(response: Response) {
  expect(response.status).toBe(400);
  return response.json<{ error: string; message: string }>();
}

describe('Insights report filters', () => {
  it.each(['errors', 'performance', 'deploys'] as const)(
    'refuses a host for the %s report, whose numbers cover every host',
    async (report) => {
      const { owner, project } = await twoHostProject();
      for (const host of [A, B]) {
        expect(await refusal(await read(project.id, owner.jwt, report, `&host=${host}`))).toEqual({
          error: 'invalid host parameter',
          message: `The ${report} report covers all hosts; leave out host.`,
        });
      }
      // Without a host the report says it covers all hosts.
      const body = await read(project.id, owner.jwt, report);
      expect(body.status).toBe(200);
      expect((await body.json<ErrorsReportBody | PerformanceReportBody>()).filter.host).toBeNull();
    },
  );

  it('refuses bots and everyone for the sources report: referrers are human views only', async () => {
    const { owner, project } = await twoHostProject();
    for (const traffic of ['bots', 'all']) {
      expect(
        await refusal(await read(project.id, owner.jwt, 'sources', `&traffic=${traffic}`)),
      ).toEqual({
        error: 'invalid traffic parameter',
        message: 'The sources report counts humans only; leave out traffic or use human.',
      });
    }
    for (const query of ['', '&traffic=human']) {
      const response = await read(project.id, owner.jwt, 'sources', query);
      expect(response.status).toBe(200);
      const body = await response.json<SourcesReportBody>();
      expect(body.filter.traffic).toBe('human');
      expect(body.referrers?.map((entry) => entry.referrer)).toEqual([
        'news.ycombinator.com',
        'chatgpt.com',
      ]);
    }
    // The host filter still applies.
    const host = await read(project.id, owner.jwt, 'sources', `&host=${B}`);
    expect((await host.json<SourcesReportBody>()).referrers).toEqual([
      { referrer: 'chatgpt.com', group: 'ai', views: 5, visits: 2 },
    ]);
  });

  it('answers the bots report for bots only and takes a host', async () => {
    const { owner, project } = await twoHostProject();
    for (const traffic of ['human', 'all']) {
      expect(
        await refusal(await read(project.id, owner.jwt, 'bots', `&traffic=${traffic}`)),
      ).toEqual({
        error: 'invalid traffic parameter',
        message: 'The bots report counts AI & bots only; leave out traffic or use bots.',
      });
    }
    const response = await read(project.id, owner.jwt, 'bots', `&host=${B}`);
    expect(response.status).toBe(200);
    const body = await response.json<BotsReportBody>();
    expect(body.filter).toEqual({ host: B, path: null, traffic: 'bots' });
    expect(body.crawlers.map((entry) => entry.label)).toEqual(['Googlebot']);
  });

  it.each(['traffic', 'performance', 'deploys'] as const)(
    'refuses a traffic filter for the %s report, which counts humans and bots',
    async (report) => {
      const { owner, project } = await twoHostProject();
      for (const traffic of ['human', 'bots']) {
        expect(
          await refusal(await read(project.id, owner.jwt, report, `&traffic=${traffic}`)),
        ).toEqual({
          error: 'invalid traffic parameter',
          message: `The ${report} report counts humans and bots; leave out traffic or use all.`,
        });
      }
      for (const query of ['', '&traffic=all']) {
        const response = await read(project.id, owner.jwt, report, query);
        expect(response.status).toBe(200);
        expect((await response.json<PerformanceReportBody>()).filter.traffic).toBe('all');
      }
    },
  );

  it('applies traffic to the failing paths of the errors report and says the rates count everyone', async () => {
    const { owner, project } = await twoHostProject();
    const bots = await read(project.id, owner.jwt, 'errors', '&traffic=bots');
    expect(bots.status).toBe(200);
    const body = await bots.json<ErrorsReportBody>();
    expect(body).toMatchObject({
      filter: { host: null, path: null, traffic: 'bots' },
      totalsAllTraffic: true,
      totals: { requests: 100, s5xx: 2, s404: 4 },
    });
    expect(body.topPaths?.s5xx).toEqual([]);
    expect(body.topPaths?.s404).toMatchObject([{ path: '/wp-login.php', requests: 12 }]);

    const humans = await read(project.id, owner.jwt, 'errors');
    expect(await humans.json<ErrorsReportBody>()).toMatchObject({
      filter: { traffic: 'human' },
      totalsAllTraffic: true,
      topPaths: { s5xx: [{ path: '/api/x' }], s404: [] },
    });
    const all = await read(project.id, owner.jwt, 'errors', '&traffic=all');
    expect((await all.json<ErrorsReportBody>()).totalsAllTraffic).toBe(false);
  });

  it('keeps the overview filters as they were', async () => {
    const { owner, project } = await twoHostProject();
    const response = await app.fetch(
      new Request(
        `http://localhost/projects/${project.id}/analytics?range=24h&host=${B}&traffic=bots`,
        { headers: { Authorization: `Bearer ${owner.jwt}` } },
      ),
      env,
    );
    expect(response.status).toBe(200);
    expect((await response.json<{ filter: unknown }>()).filter).toEqual({
      host: B,
      path: null,
      traffic: 'bots',
    });
  });
});
