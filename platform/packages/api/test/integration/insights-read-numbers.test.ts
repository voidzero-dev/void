// The numbers the Insights read path shows (PR #1270 review): each test builds the rollups
// the way the scheduler or a seeder writes them, then reads them through the route.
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
import type { TrafficReportBody } from '../../src/analytics/insights/report-types.ts';
import app from '../../src/index.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { HOUR, fakeAnalytics, schedulerHarness } from './insights-harness.ts';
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
