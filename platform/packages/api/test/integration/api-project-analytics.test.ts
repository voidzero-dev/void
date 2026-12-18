import { eq } from 'drizzle-orm';
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import { CACHE_MAX_BODY_BYTES } from '../../src/cloudflare-read-budget-store.ts';
import app from '../../src/index.ts';
import { PEOPLE_ROOT_KV_KEY } from '../../src/people-actor.ts';
import { VISIT_QUERIES_TIMEOUT_MS } from '../../src/routes/project-analytics.ts';
import { projectAnalyticsOffKey, projectPeopleKey } from '../../src/routing-records.ts';
import { domains, peopleStats, projectMembers, projects } from '../../src/schema.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  mockCfApi,
  readBudgetNamespace,
  skipOrphanSweepDelay,
  withTestTransaction,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { setTestDb } from './setup.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type AnalyticsBody = {
  projectId: string;
  range: string;
  bucketSeconds: number;
  enabled: boolean;
  settingPending: boolean;
  pathsHidden: boolean;
  hosts: Array<string>;
  filter: { host: string | null; path: string | null; traffic: string };
  totals: Record<string, number>;
  series: Array<{ t: string; views: number; botViews: number }>;
  bots: { labels: Array<{ key: string }>; series: Array<unknown> };
  topPages: Array<{ path: string; views: number }> | null;
  referrers: Array<{ host: string; views: number }> | null;
  countries: Array<{ code: string; views: number }>;
};

/** Answer each Analytics Engine query by the column it groups on, recording the SQL. */
function mockAnalytics(
  answers: Partial<Record<'series' | 'blob8' | 'blob10' | 'blob11', Array<unknown>>> = {},
): Array<string> {
  const queries: Array<string> = [];
  mockCfApi({
    analyticsQuery: (_url, init) => {
      const sql = String(init?.body);
      queries.push(sql);
      const name = sql.includes('AS bucket')
        ? 'series'
        : (['blob8', 'blob10', 'blob11'] as const).find((column) =>
            sql.includes(`${column} AS value`),
          );
      return Response.json({ data: (name && answers[name]) ?? [] });
    },
  });
  return queries;
}

async function getAnalytics(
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

/** The documented per-page example: `void project analytics --path /blog/hello`. */
const LIVE_PATH = '/blog/hello';

/**
 * The live read: the overview with a `path` (design doc 0107 D13). Without one the overview
 * comes from the Insights rollups. Adds `path=/blog/hello` unless the query names a path.
 */
async function getLiveAnalytics(
  projectId: string,
  jwt: string,
  query = '',
  extraEnv: Record<string, unknown> = {},
): Promise<Response> {
  const withPath = query.includes('path=')
    ? query
    : `${query ? `${query}&` : '?'}path=${encodeURIComponent(LIVE_PATH)}`;
  return getAnalytics(projectId, jwt, withPath, extraEnv);
}

async function putSettings(projectId: string, jwt: string, body: unknown): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  );
}

async function setup(slug = 'shop') {
  const owner = await createTestUser(env.db, `${slug}-owner`);
  const reader = await createTestUser(env.db, `${slug}-reader`);
  const project = await createTestProject(env.db, owner.id, slug);
  await env.db.insert(projectMembers).values({
    project_id: project.id,
    user_id: reader.id,
    role: 'reader',
    added_by_user_id: owner.id,
  });
  return { owner, reader, project };
}

describe('GET /projects/:id/analytics', () => {
  it('refuses a non-member without querying analytics', async () => {
    const { project } = await setup();
    const stranger = await createTestUser(env.db, 'stranger');
    const queries = mockAnalytics();

    const res = await getAnalytics(project.id, stranger.jwt);

    expect(res.status).toBe(403);
    expect(queries).toHaveLength(0);
  });

  it('answers a reader with the full shape of the live per-page read', async () => {
    const { reader, project } = await setup();
    await env.db.insert(domains).values({
      id: 'dom_shop',
      project_id: project.id,
      hostname: 'shop.example.com',
      cf_hostname_id: 'cf-shop',
      status: 'active',
    });
    const now = Math.floor(Date.now() / 1000 / 21_600) * 21_600;
    const queries = mockAnalytics({
      series: [
        { bucket: String(now), kind: 'document', bot_label: '', bot_group: '', views: 5 },
        { bucket: now, kind: 'nav', bot_label: '', bot_group: '', views: 2 },
        { bucket: now, kind: 'document', bot_label: 'GPTBot', bot_group: 'ai', views: 4 },
      ],
      blob8: [{ value: '/', views: 7 }],
      blob10: [
        { value: '', views: 3 },
        { value: 'shop.example.com', views: 2 },
        { value: 'shop.void.app', views: 1 },
        { value: 'news.ycombinator.com', views: 1 },
      ],
      blob11: [{ value: 'DE', views: 7 }],
    });

    const res = await getLiveAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    const body = await res.json<AnalyticsBody>();
    expect(body).toMatchObject({
      projectId: project.id,
      range: '7d',
      bucketSeconds: 21_600,
      enabled: true,
      settingPending: false,
      pathsHidden: false,
      hosts: ['shop.void.app', 'shop.example.com'],
      filter: { host: null, path: LIVE_PATH, traffic: 'human' },
      totals: { views: 11, humanViews: 7, botViews: 4, documentViews: 9, navViews: 2 },
      topPages: [{ path: '/', views: 7 }],
      countries: [{ code: 'DE', views: 7 }],
      devices: [],
      browsers: [],
    });
    expect(body.series).toHaveLength(28);
    expect(body.series.at(-1)).toMatchObject({ views: 11, botViews: 4 });
    expect(body.bots.labels).toEqual([{ key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 4 }]);
    // Self-referrals from the project's own hosts are dropped; direct visits stay.
    expect(body.referrers).toEqual([
      { host: '', views: 3 },
      { host: 'news.ycombinator.com', views: 1 },
    ]);
    expect(queries).toHaveLength(6);
    for (const sql of queries) {
      expect(sql).toContain('SUM(_sample_interval * double5)');
      expect(sql).toContain('double5 > 0');
      expect(sql).toContain(`blob1 = '${project.id}'`);
      expect(sql).toContain("AND blob8 = '/blog/hello'");
    }
    // The live body carries none of the Insights fields: the same body as before.
    for (const key of ['generatedAt', 'dataThrough', 'tier', 'gaps', 'nextUpdateAt', 'lists']) {
      expect(body).not.toHaveProperty(key);
    }
    // Referrers ask for room to drop the project's two hosts.
    expect(queries.find((sql) => sql.includes('blob10 AS value'))).toContain('LIMIT 12');
  });

  it.each([
    ['24h', 3600, 24],
    // 6 whole UTC days and today's buckets up to 10:07.
    ['7d', 21_600, 26],
    ['30d', 86_400, 30],
    ['90d', 86_400, 90],
  ])('zero-fills every %s bucket', async (range, bucketSeconds, buckets) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 14, 10, 7, 30));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { reader, project } = await setup();
    mockAnalytics();

    const res = await getAnalytics(project.id, reader.jwt, `?range=${range}`);

    expect(res.status).toBe(200);
    const body = await res.json<AnalyticsBody>();
    expect(body.bucketSeconds).toBe(bucketSeconds);
    expect(body.series).toHaveLength(buckets);
    expect(body.bots.series).toHaveLength(buckets);
    expect(body.series.every((point) => point.views === 0 && point.botViews === 0)).toBe(true);
    const times = body.series.map((point) => Date.parse(point.t));
    expect(
      times.every((time, index) => index === 0 || time - times[index - 1] === bucketSeconds * 1000),
    ).toBe(true);
  });

  it.each([
    ['?range=1y', 'invalid_range'],
    ['?traffic=robots', 'invalid_traffic'],
    ['?host=evil.example.com', 'invalid_host'],
    ['?path=no-slash', 'invalid_path'],
    [`?path=/${'a'.repeat(1024)}`, 'invalid_path'],
    ['?path=/a%0Ab', 'invalid_path'],
    ['?path=/a%7Fb', 'invalid_path'],
    ["?path=/it's", 'invalid_path'],
    ['?path=/a%27b', 'invalid_path'],
    ['?path=/a%5Cb', 'invalid_path'],
  ])('rejects %s without querying analytics', async (query, error) => {
    const { reader, project } = await setup();
    const queries = mockAnalytics();

    const res = await getAnalytics(project.id, reader.jwt, query);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error });
    expect(queries).toHaveLength(0);
  });

  it('quotes the path and filters by a project host', async () => {
    const { reader, project } = await setup();
    const queries = mockAnalytics();
    const path = '/docs/guide';

    const res = await getAnalytics(
      project.id,
      reader.jwt,
      `?path=${encodeURIComponent(path)}&host=SHOP.void.app&traffic=all`,
    );

    expect(res.status).toBe(200);
    expect((await res.json<AnalyticsBody>()).filter).toEqual({
      host: 'shop.void.app',
      path,
      traffic: 'all',
    });
    expect(queries).toHaveLength(6);
    for (const sql of queries) {
      expect(sql).toContain("AND blob8 = '/docs/guide'");
      expect(sql).toContain("AND blob9 = 'shop.void.app'");
    }
  });

  it('hides paths and referrers in minimal runtime-log mode', async () => {
    const { reader, project } = await setup();
    const queries = mockAnalytics();
    const minimal = { PLATFORM_RUNTIME_LOGS: 'minimal' };

    const res = await getAnalytics(project.id, reader.jwt, '', minimal);
    expect(res.status).toBe(200);
    const body = await res.json<AnalyticsBody>();
    expect(body).toMatchObject({ pathsHidden: true, topPages: null, referrers: null });
    expect(queries).toHaveLength(0);

    const filtered = await getAnalytics(project.id, reader.jwt, '?path=/', minimal);
    expect(filtered.status).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('answers 503 without the Analytics Engine body when a query fails', async () => {
    const { reader, project } = await setup();
    const secret = 'upstream detail with account test-account-id';
    mockCfApi({ analyticsQuery: () => new Response(secret, { status: 500 }) });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await getLiveAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
    expect(text).not.toContain('upstream');
  });

  it('still returns stored data while analytics is off', async () => {
    const { reader, project } = await setup();
    await env.db
      .update(projects)
      .set({ analytics_enabled: false })
      .where(eq(projects.id, project.id));
    mockAnalytics({ blob11: [{ value: 'US', views: 3 }] });

    const res = await getLiveAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      enabled: false,
      settingPending: false,
      countries: [{ code: 'US', views: 3 }],
    });
  });

  it('reports off and pending while the column is on but the off marker remains', async () => {
    const { reader, project } = await setup();
    await env.ROUTING.put(projectAnalyticsOffKey(project.id), '1');
    mockAnalytics();

    const res = await getAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false, settingPending: true });
  });

  it('reports the saved setting when the off marker cannot be read', async () => {
    const { reader, project } = await setup();
    vi.spyOn(env.ROUTING, 'get').mockRejectedValue(new Error('KV GET failed: 500'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockAnalytics();

    const res = await getAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: true, settingPending: false });
  });

  it('returns zeros under the dev bypass without querying analytics', async () => {
    const { reader, project } = await setup();
    const queries = mockAnalytics();

    const res = await getAnalytics(project.id, reader.jwt, '?range=24h', {
      DEV_AUTH_BYPASS: 'true',
    });

    expect(res.status).toBe(200);
    const body = await res.json<AnalyticsBody>();
    expect(body.series).toHaveLength(24);
    expect(body.totals.views).toBe(0);
    expect(queries).toHaveLength(0);
  });
});

type StaleBody = AnalyticsBody & {
  stale?: { cachedAt: string; reason: string; retryAfterSeconds: number };
};

/** Fake only `Date`, so the database driver keeps its real timers. */
/** Fake timers that keep running in real time, so a test can jump past a deadline. */
function useDeadlineClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function freezeTime(): { advance(ms: number): void } {
  let now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return {
    advance(ms: number) {
      now += ms;
      vi.setSystemTime(now);
    },
  };
}

describe('GET /projects/:id/analytics cache and read budget', () => {
  // Only the per-page read (with a path) is live and capped; see insights-read.test.ts.
  const getAnalytics = getLiveAnalytics;

  it('serves a repeat within 60 s from the cache and reads again after it', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    const clock = freezeTime();
    const queries = mockAnalytics({ blob11: [{ value: 'DE', views: 7 }] });

    const first = await getAnalytics(project.id, reader.jwt, '', counter);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, max-age=60');
    expect(queries).toHaveLength(6);
    expect(budget.calls.store).toBe(1);

    clock.advance(20_000);
    const second = await getAnalytics(project.id, reader.jwt, '', counter);
    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('private, max-age=40');
    expect(await second.json()).toMatchObject({ countries: [{ code: 'DE', views: 7 }] });
    expect(queries).toHaveLength(6);

    clock.advance(41_000);
    const third = await getAnalytics(project.id, reader.jwt, '', counter);
    expect(third.status).toBe(200);
    expect(queries).toHaveLength(12);
  });

  it('keys the cache by range, traffic, host, path, hosts and project', async () => {
    const { reader, project } = await setup();
    const other = await createTestProject(env.db, reader.id, 'other');
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    const queries = mockAnalytics();
    const count = async (projectId: string, query: string) => {
      const before = queries.length;
      const res = await getAnalytics(projectId, reader.jwt, query, counter);
      expect(res.status).toBe(200);
      return queries.length - before;
    };

    expect(await count(project.id, '')).toBe(6);
    expect(await count(project.id, '')).toBe(0);
    expect(await count(project.id, '?range=24h')).toBe(6);
    expect(await count(project.id, '?traffic=all')).toBe(6);
    expect(await count(project.id, '?host=shop.void.app')).toBe(6);
    expect(await count(project.id, '?path=/a')).toBe(6);
    await env.db.insert(domains).values({
      id: 'dom_shop_cache',
      project_id: project.id,
      hostname: 'shop.example.com',
      cf_hostname_id: 'cf-shop',
      status: 'active',
    });
    expect(await count(project.id, '')).toBe(6);
    expect(await count(other.id, '')).toBe(6);
  });

  it('still refuses a non-member when the cache is warm', async () => {
    const { reader, project } = await setup();
    const stranger = await createTestUser(env.db, 'stranger');
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    const queries = mockAnalytics();
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);

    const res = await getAnalytics(project.id, stranger.jwt, '', counter);

    expect(res.status).toBe(403);
    expect(queries).toHaveLength(6);
  });

  it('shows a settings change on the next read of a cached copy', async () => {
    const { owner, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    const queries = mockAnalytics();
    expect(await (await getAnalytics(project.id, owner.jwt, '', counter)).json()).toMatchObject({
      enabled: true,
    });

    expect((await putSettings(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    const res = await getAnalytics(project.id, owner.jwt, '', counter);

    expect(await res.json()).toMatchObject({ enabled: false, settingPending: false });
    expect(queries).toHaveLength(6);
  });

  it('serves the last copy, marked stale, when the budget is used up', async () => {
    const { reader, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace({ limit: 6 }).namespace };
    const clock = freezeTime();
    const queries = mockAnalytics({ blob11: [{ value: 'DE', views: 7 }] });
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
    const cachedAt = new Date().toISOString();

    clock.advance(61_000);
    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await res.json<StaleBody>();
    expect(body).toMatchObject({ enabled: true, countries: [{ code: 'DE', views: 7 }] });
    // The units free 300-310 s after they were taken (10 s slots); 61 s have passed.
    expect(body.stale).toMatchObject({ cachedAt, reason: 'rate_limited' });
    expect(body.stale?.retryAfterSeconds).toBeGreaterThanOrEqual(239);
    expect(body.stale?.retryAfterSeconds).toBeLessThanOrEqual(249);
    expect(queries).toHaveLength(6);
  });

  it('answers 503 platform busy with Retry-After when the budget is used up and nothing is cached', async () => {
    const { reader, project } = await setup();
    const other = await createTestProject(env.db, reader.id, 'other');
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace({ limit: 6 }).namespace };
    freezeTime();
    const queries = mockAnalytics();
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);

    const res = await getAnalytics(other.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const retryAfter = Number(res.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThanOrEqual(300);
    expect(retryAfter).toBeLessThanOrEqual(310);
    expect(await res.json()).toEqual({
      error: 'platform_busy',
      message: 'The platform is busy right now. Try again in about 6 minutes.',
      retryAfterSeconds: retryAfter,
    });
    expect(queries).toHaveLength(6);
  });

  it('serves the stale copy after a Cloudflare 429 and stops reading while blocked', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    const clock = freezeTime();
    mockAnalytics({ blob11: [{ value: 'DE', views: 7 }] });
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
    clock.advance(61_000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let limited = 0;
    mockCfApi({
      analyticsQuery: () => {
        limited++;
        return new Response('slow down', { status: 429, headers: { 'Retry-After': '120' } });
      },
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(200);
    expect((await res.json<StaleBody>()).stale).toMatchObject({
      reason: 'rate_limited',
      retryAfterSeconds: 120,
    });
    expect(budget.calls.rateLimit).toBe(1);
    const afterFirst = limited;

    const next = await getAnalytics(project.id, reader.jwt, '?range=7d', counter);
    expect(next.status).toBe(200);
    expect((await next.json<StaleBody>()).stale?.retryAfterSeconds).toBe(120);
    const fresh = await getAnalytics(project.id, reader.jwt, '?range=24h', counter);
    expect(fresh.status).toBe(503);
    expect(limited).toBe(afterFirst);
  });

  it('answers 503 platform busy after a Cloudflare 429 with nothing cached', async () => {
    const { reader, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCfApi({ analyticsQuery: () => new Response('slow down', { status: 429 }) });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('300');
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 300 });
    expect(text).not.toContain('slow down');
  });

  it('stops the remaining queries after the first 429', async () => {
    const { reader, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    mockCfApi({
      analyticsQuery: () => {
        calls++;
        return new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
      },
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(6);
  });

  it('records a 429 and answers at once, aborting a sibling query that never answers', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const siblings: Array<AbortSignal | undefined> = [];
    let calls = 0;
    mockCfApi({
      analyticsQuery: async (_url, init) => {
        calls++;
        if (calls > 1) {
          // Never answers, even when aborted.
          siblings.push(init?.signal ?? undefined);
          return new Promise<Response>(() => {});
        }
        await vi.waitFor(() => {
          expect(siblings).toHaveLength(2);
        });
        return new Response('slow down', { status: 429, headers: { 'Retry-After': '60' } });
      },
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 60 });
    expect(budget.calls.rateLimit).toBe(1);
    expect(calls).toBe(3);
    expect(siblings.every((signal) => signal?.aborted === true)).toBe(true);
  });

  it('answers analytics unavailable when the queries miss the deadline', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useDeadlineClock();
    const signals: Array<AbortSignal | undefined> = [];
    mockCfApi({
      analyticsQuery: async (_url, init) => {
        signals.push(init?.signal ?? undefined);
        if (signals.length === 3) {
          vi.advanceTimersByTime(VISIT_QUERIES_TIMEOUT_MS);
        }
        return new Promise<Response>(() => {});
      },
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
    expect(budget.calls.rateLimit).toBe(0);
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
    // Like any failed read, its refresh lease runs out on its own.
    const held = await getAnalytics(project.id, reader.jwt, '', counter);
    expect(held.status).toBe(503);
    expect(await held.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 5 });
    expect(signals).toHaveLength(3);
  });

  it('keeps answering analytics unavailable, not stale, when Analytics Engine fails', async () => {
    const { reader, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    const clock = freezeTime();
    mockAnalytics();
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
    clock.advance(61_000);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockCfApi({ analyticsQuery: () => new Response('boom', { status: 500 }) });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
  });

  it.each([
    'Resource limit: Your query requires too much memory. Try simplifying the query or narrowing the time range.',
    'Resource limit: Your query timed out. Try simplifying the query or narrowing the time range.',
    'Resource limit: Too many queries queued for this account. Please try again later.',
    'Resource limit: Your query result is too large. Try adding a LIMIT clause or narrowing your query.\n',
  ])('fails only this read, blocking nothing, on the Analytics Engine 429 %j', async (message) => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    const clock = freezeTime();
    mockAnalytics();
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
    clock.advance(61_000);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCfApi({
      analyticsQuery: () =>
        new Response(message, { status: 429, headers: { 'Content-Type': 'text/plain' } }),
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
    expect(budget.calls.rateLimit).toBe(0);
    // Another report still reads: nothing is blocked. (The failed report's
    // own refresh lease runs out on its own.)
    const queries = mockAnalytics();
    expect((await getAnalytics(project.id, reader.jwt, '?range=30d', counter)).status).toBe(200);
    expect(queries).toHaveLength(6);
  });

  it('blocks every capped read on an Analytics Engine 429 with any other body', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCfApi({
      analyticsQuery: () =>
        new Response('Resource limit: something new', {
          status: 429,
          headers: { 'Retry-After': '60' },
        }),
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 60 });
    expect(budget.calls.rateLimit).toBe(1);
  });

  it('still records a 429 whose body fails to read or cancel', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCfApi({
      analyticsQuery: () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('body broke'));
            },
            cancel() {
              throw new Error('cancel broke');
            },
          }),
          { status: 429, headers: { 'Retry-After': '90' } },
        ),
    });

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 90 });
    expect(budget.calls.rateLimit).toBe(1);
  });

  it('makes no Cloudflare call when the counter fails', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace({ throws: true });
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queries = mockAnalytics();

    for (const query of ['', '?range=7d', '?traffic=bots']) {
      const res = await getAnalytics(project.id, reader.jwt, query, counter);
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('30');
      expect(await res.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 30 });
    }
    expect(queries).toHaveLength(0);
    expect(budget.calls.begin).toBe(3);
    expect(budget.calls.store).toBe(0);
  });

  it("serves this isolate's last copy as stale when the counter fails", async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    const clock = freezeTime();
    const queries = mockAnalytics({ blob11: [{ value: 'DE', views: 7 }] });
    expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
    expect(queries).toHaveLength(6);
    clock.advance(61_000);
    budget.setThrows(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await getAnalytics(project.id, reader.jwt, '', counter);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await res.json<StaleBody>();
    expect(body.stale).toMatchObject({ reason: 'rate_limited', retryAfterSeconds: 30 });
    expect(queries).toHaveLength(6);
  });

  describe('one refresh per report', () => {
    /** Analytics Engine answers only after `release()`, so reads overlap. */
    function gatedAnalytics(): { queries: Array<string>; release(): void } {
      const queries: Array<string> = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockCfApi({
        analyticsQuery: async (_url, init) => {
          queries.push(String(init?.body));
          await gate;
          return Response.json({ data: [] });
        },
      });
      return { queries, release };
    }

    /** Starts every read, waits until all but `granted` have answered, then lets Cloudflare answer. */
    async function overlapping(
      reads: ReadonlyArray<() => Promise<Response>>,
      granted: number,
      release: () => void,
    ): Promise<Array<Response>> {
      let answered = 0;
      const running = reads.map(async (read) => {
        const res = await read();
        answered++;
        return res;
      });
      await vi.waitFor(() => {
        expect(answered).toBe(reads.length - granted);
      });
      release();
      return Promise.all(running);
    }

    function spent(budget: ReturnType<typeof readBudgetNamespace>): number {
      const state = budget.storage.get('cf-read-budget-v1') as
        | { slots: Array<Array<number>> }
        | undefined;
      return (state?.slots ?? []).reduce((sum, slot) => sum + slot[1], 0);
    }

    it('reads a cold report once for concurrent misses; another report is not held up', async () => {
      const { reader, project } = await setup();
      const budget = readBudgetNamespace();
      const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
      const { queries, release } = gatedAnalytics();
      const same = () => getAnalytics(project.id, reader.jwt, '', counter);
      const other = () => getAnalytics(project.id, reader.jwt, '?range=24h', counter);

      const answers = await overlapping([same, same, same, same, other], 2, release);

      expect(queries).toHaveLength(12);
      expect(spent(budget)).toBe(12);
      expect(answers[4].status).toBe(200);
      const statuses = answers.slice(0, 4).map((res) => res.status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      expect(statuses.filter((status) => status === 503)).toHaveLength(3);
      for (const res of answers.slice(0, 4)) {
        if (res.status !== 503) {
          continue;
        }
        expect(res.headers.get('Retry-After')).toBe('5');
        expect(await res.json()).toEqual({
          error: 'platform_busy',
          message: 'The platform is busy right now. Try again in about a minute.',
          retryAfterSeconds: 5,
        });
      }
    });

    it('serves the stale copy to a caller that waits on another refresh', async () => {
      const { reader, project } = await setup();
      const budget = readBudgetNamespace();
      const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
      const clock = freezeTime();
      mockAnalytics({ blob11: [{ value: 'DE', views: 7 }] });
      expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
      clock.advance(61_000);
      const { queries, release } = gatedAnalytics();
      const read = () => getAnalytics(project.id, reader.jwt, '', counter);

      const answers = await overlapping([read, read, read], 1, release);

      expect(queries).toHaveLength(6);
      expect(spent(budget)).toBe(12);
      const stale = answers.filter(
        (res) => res.headers.get('Cache-Control') === 'private, no-store',
      );
      expect(stale).toHaveLength(2);
      for (const res of stale) {
        expect(res.status).toBe(200);
        expect(await res.json<StaleBody>()).toMatchObject({
          countries: [{ code: 'DE', views: 7 }],
          stale: { reason: 'rate_limited', retryAfterSeconds: 5 },
        });
      }
    });

    it('lets a failed refresh be retried once its lease runs out', async () => {
      const { reader, project } = await setup();
      const budget = readBudgetNamespace();
      const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
      const clock = freezeTime();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mockCfApi({ analyticsQuery: () => new Response('boom', { status: 500 }) });
      expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(503);
      const queries = mockAnalytics();

      const held = await getAnalytics(project.id, reader.jwt, '', counter);
      expect(held.status).toBe(503);
      expect(await held.json()).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 5 });
      expect(queries).toHaveLength(0);

      clock.advance(30_000);
      expect((await getAnalytics(project.id, reader.jwt, '', counter)).status).toBe(200);
      expect(queries).toHaveLength(6);
    });
  });
});

type BreakdownBody = {
  projectId: string;
  range: string;
  by: Array<string>;
  limit: number;
  estimated: boolean;
  enabled: boolean;
  settingPending: boolean;
  pathsHidden: boolean;
  hosts: Array<string>;
  filter: { host: string | null; path: string | null; traffic: string };
  rows: Array<{ path?: string; userAgent?: string; views: number }> | null;
  truncated: boolean;
  stale?: { cachedAt: string; reason: string; retryAfterSeconds: number };
};

/** Answer every Analytics Engine query with `rows`, recording the SQL. */
function mockBreakdown(rows: Array<unknown> = []): Array<string> {
  const queries: Array<string> = [];
  mockCfApi({
    analyticsQuery: (_url, init) => {
      queries.push(String(init?.body));
      return Response.json({ data: rows });
    },
  });
  return queries;
}

async function getBreakdown(
  projectId: string,
  jwt: string,
  query = '',
  extraEnv: Record<string, unknown> = {},
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics/breakdown${query}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    { ...env, ...extraEnv },
  );
}

describe('GET /projects/:id/analytics/breakdown', () => {
  it('refuses a non-member without querying analytics', async () => {
    const { project } = await setup();
    const stranger = await createTestUser(env.db, 'stranger');
    const queries = mockBreakdown();

    const res = await getBreakdown(project.id, stranger.jwt, '?by=path');

    expect(res.status).toBe(403);
    expect(queries).toHaveLength(0);
  });

  it('groups views by path and user agent in one query', async () => {
    const { reader, project } = await setup();
    const queries = mockBreakdown([
      { path: '/', userAgent: 'Mozilla/5.0 Chrome/131', views: '12.6' },
      { path: '/docs', userAgent: '', views: 3 },
    ]);

    const res = await getBreakdown(project.id, reader.jwt, '?by=path,userAgent');

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    const body = await res.json<BreakdownBody>();
    expect(body).toMatchObject({
      projectId: project.id,
      range: '7d',
      by: ['path', 'userAgent'],
      limit: 100,
      estimated: true,
      enabled: true,
      settingPending: false,
      pathsHidden: false,
      hosts: ['shop.void.app'],
      filter: { host: null, path: null, traffic: 'human' },
    });
    // A row written before dispatch stored the user agent keeps ''.
    expect(body.rows).toEqual([
      { path: '/', userAgent: 'Mozilla/5.0 Chrome/131', views: 13 },
      { path: '/docs', userAgent: '', views: 3 },
    ]);
    expect(queries).toHaveLength(1);
    const [sql] = queries;
    expect(sql).toContain('blob8 AS path');
    expect(sql).toContain('blob16 AS userAgent');
    expect(sql).toContain('SUM(_sample_interval * double5) AS views');
    expect(sql).toContain(`blob1 = '${project.id}'`);
    expect(sql).toContain('AND double5 > 0');
    expect(sql).toContain("AND blob15 = ''");
    expect(sql).toContain('GROUP BY path, userAgent');
    expect(sql).toContain('ORDER BY views DESC, path ASC, userAgent ASC');
    // Every limit reads the largest one; the answer is sliced to `limit`.
    expect(sql).toContain('LIMIT 1000');
  });

  it.each([
    ['path', ['path'], 'blob8 AS path', 'blob16'],
    ['userAgent', ['userAgent'], 'blob16 AS userAgent', 'blob8'],
  ])('groups by %s alone', async (by, columns, select, absent) => {
    const { reader, project } = await setup();
    const row = by === 'path' ? { path: '/', views: 4 } : { userAgent: 'curl/8.0', views: 4 };
    const queries = mockBreakdown([row]);

    const res = await getBreakdown(project.id, reader.jwt, `?by=${by}&limit=5&traffic=all`);

    expect(res.status).toBe(200);
    const body = await res.json<BreakdownBody>();
    expect(body.by).toEqual(columns);
    expect(body.limit).toBe(5);
    expect(body.rows).toEqual([row]);
    const [sql] = queries;
    expect(sql).toContain(select);
    expect(sql).not.toContain(absent);
    expect(sql).toContain(`GROUP BY ${by}`);
    expect(sql).toContain(`ORDER BY views DESC, ${by} ASC`);
    expect(sql).toContain('LIMIT 1000');
    expect(sql).not.toContain('blob15');
  });

  it('filters bots, a project host and a path', async () => {
    const { reader, project } = await setup();
    const queries = mockBreakdown();
    const path = '/docs/guide';

    const res = await getBreakdown(
      project.id,
      reader.jwt,
      `?by=userAgent&traffic=bots&host=SHOP.void.app&path=${encodeURIComponent(path)}`,
    );

    expect(res.status).toBe(200);
    expect((await res.json<BreakdownBody>()).filter).toEqual({
      host: 'shop.void.app',
      path,
      traffic: 'bots',
    });
    const [sql] = queries;
    expect(sql).toContain("AND blob15 != ''");
    expect(sql).toContain("AND blob9 = 'shop.void.app'");
    expect(sql).toContain("AND blob8 = '/docs/guide'");
  });

  it.each([
    ['', 'invalid_by'],
    ['?by=ua', 'invalid_by'],
    ['?by=userAgent,path', 'invalid_by'],
    ['?by=path,path', 'invalid_by'],
    ['?by=blob1', 'invalid_by'],
    ['?by=path&limit=0', 'invalid_limit'],
    ['?by=path&limit=1001', 'invalid_limit'],
    ['?by=path&limit=-1', 'invalid_limit'],
    ['?by=path&limit=1.5', 'invalid_limit'],
    ['?by=path&limit=1e2', 'invalid_limit'],
    ['?by=path&limit=abc', 'invalid_limit'],
    ['?by=path&range=1y', 'invalid_range'],
    ['?by=path&traffic=robots', 'invalid_traffic'],
    ['?by=path&host=evil.example.com', 'invalid_host'],
    ['?by=path&path=no-slash', 'invalid_path'],
    ['?by=path&path=/a%0Ab', 'invalid_path'],
    ['?by=path&path=/a%27b', 'invalid_path'],
    ['?by=path&path=/a%5Cb', 'invalid_path'],
  ])('rejects %s without querying analytics', async (query, error) => {
    const { reader, project } = await setup();
    const queries = mockBreakdown();

    const res = await getBreakdown(project.id, reader.jwt, query);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error });
    expect(queries).toHaveLength(0);
  });

  it('accepts the largest limit', async () => {
    const { reader, project } = await setup();
    const queries = mockBreakdown();

    const res = await getBreakdown(project.id, reader.jwt, '?by=path&limit=1000');

    expect(res.status).toBe(200);
    expect(queries[0]).toContain('LIMIT 1000');
  });

  it.each(['path', 'userAgent', 'path,userAgent'])(
    'reads nothing for by=%s in minimal runtime-log mode',
    async (by) => {
      const { reader, project } = await setup();
      const budget = readBudgetNamespace();
      // Rows written before the switch to minimal still hold paths and user agents.
      const queries = mockBreakdown([{ path: '/old', userAgent: 'old', views: 2 }]);
      const minimal = {
        PLATFORM_RUNTIME_LOGS: 'minimal',
        SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
      };

      const res = await getBreakdown(project.id, reader.jwt, `?by=${by}`, minimal);

      expect(res.status).toBe(200);
      expect(await res.json<BreakdownBody>()).toMatchObject({ pathsHidden: true, rows: null });
      expect(queries).toHaveLength(0);
      expect(budget.calls.begin).toBe(0);

      const filtered = await getBreakdown(project.id, reader.jwt, `?by=${by}&path=/`, minimal);
      expect(filtered.status).toBe(400);
      expect(await filtered.json()).toMatchObject({ error: 'invalid_path' });
    },
  );

  it('still returns stored views while analytics is off', async () => {
    const { reader, project } = await setup();
    await env.db
      .update(projects)
      .set({ analytics_enabled: false })
      .where(eq(projects.id, project.id));
    mockBreakdown([{ path: '/', views: 3 }]);

    const res = await getBreakdown(project.id, reader.jwt, '?by=path');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      enabled: false,
      settingPending: false,
      rows: [{ path: '/', views: 3 }],
    });
  });

  it('answers 503 without the Analytics Engine body when the query fails', async () => {
    const { reader, project } = await setup();
    mockCfApi({ analyticsQuery: () => new Response('upstream secret', { status: 500 }) });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await getBreakdown(project.id, reader.jwt, '?by=path');

    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
    expect(text).not.toContain('upstream');
  });

  it('answers analytics unavailable on an Analytics Engine query-limit 429', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockCfApi({
      analyticsQuery: () =>
        new Response(
          'Resource limit: Your query requires too much memory. Try simplifying the query or narrowing the time range.',
          { status: 429, headers: { 'Content-Type': 'text/plain' } },
        ),
    });

    const res = await getBreakdown(project.id, reader.jwt, '?by=path,userAgent', counter);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
    expect(budget.calls.rateLimit).toBe(0);
  });

  it('answers analytics unavailable when the query misses the deadline', async () => {
    const { reader, project } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useDeadlineClock();
    let signal: AbortSignal | undefined;
    mockCfApi({
      analyticsQuery: async (_url, init) => {
        signal = init?.signal ?? undefined;
        vi.advanceTimersByTime(VISIT_QUERIES_TIMEOUT_MS);
        return new Promise<Response>(() => {});
      },
    });

    const res = await getBreakdown(project.id, reader.jwt, '?by=path');

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'analytics_unavailable',
      message: 'Analytics is unavailable right now. Try again in a minute.',
    });
    expect(signal?.aborted).toBe(true);
  });

  it('returns no rows under the dev bypass without querying analytics', async () => {
    const { reader, project } = await setup();
    const queries = mockBreakdown();

    const res = await getBreakdown(project.id, reader.jwt, '?by=userAgent', {
      DEV_AUTH_BYPASS: 'true',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ rows: [], by: ['userAgent'] });
    expect(queries).toHaveLength(0);
  });
});

describe('GET /projects/:id/analytics/breakdown cache and read budget', () => {
  it('spends one unit and serves a repeat within 60 s from the cache', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    const clock = freezeTime();
    const queries = mockBreakdown([{ path: '/', views: 7 }]);

    const first = await getBreakdown(project.id, reader.jwt, '?by=path', counter);
    expect(first.status).toBe(200);
    expect(queries).toHaveLength(1);
    const state = budget.storage.get('cf-read-budget-v1') as { slots: Array<Array<number>> };
    expect(state.slots.reduce((sum, slot) => sum + slot[1], 0)).toBe(1);

    clock.advance(20_000);
    const second = await getBreakdown(project.id, reader.jwt, '?by=path', counter);
    expect(second.headers.get('Cache-Control')).toBe('private, max-age=40');
    expect(await second.json()).toMatchObject({ rows: [{ path: '/', views: 7 }] });
    expect(queries).toHaveLength(1);
  });

  it('keys the cache by by, range, traffic, host, path and project, apart from /analytics', async () => {
    const { reader, project } = await setup();
    const other = await createTestProject(env.db, reader.id, 'other');
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    const queries = mockBreakdown();
    const count = async (read: () => Promise<Response>) => {
      const before = queries.length;
      expect((await read()).status).toBe(200);
      return queries.length - before;
    };
    const breakdown = (projectId: string, query: string) => () =>
      getBreakdown(projectId, reader.jwt, query, counter);

    expect(await count(breakdown(project.id, '?by=path'))).toBe(1);
    expect(await count(breakdown(project.id, '?by=path'))).toBe(0);
    expect(await count(breakdown(project.id, '?by=userAgent'))).toBe(1);
    expect(await count(breakdown(project.id, '?by=path,userAgent'))).toBe(1);
    // `limit` only slices the cached copy.
    expect(await count(breakdown(project.id, '?by=path&limit=10'))).toBe(0);
    expect(await count(breakdown(project.id, '?by=path&range=24h'))).toBe(1);
    expect(await count(breakdown(project.id, '?by=path&traffic=all'))).toBe(1);
    expect(await count(breakdown(project.id, '?by=path&host=shop.void.app'))).toBe(1);
    expect(await count(breakdown(project.id, '?by=path&path=/a'))).toBe(1);
    expect(await count(breakdown(other.id, '?by=path'))).toBe(1);
    // The per-page report has its own entry: 6 queries, not a cached breakdown.
    expect(await count(() => getLiveAnalytics(project.id, reader.jwt, '', counter))).toBe(6);
    expect(await count(breakdown(project.id, '?by=path'))).toBe(0);
  });

  it('serves the last copy, marked stale, when the budget is used up', async () => {
    const { reader, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace({ limit: 1 }).namespace };
    const clock = freezeTime();
    const queries = mockBreakdown([{ userAgent: 'curl/8.0', views: 2 }]);
    expect((await getBreakdown(project.id, reader.jwt, '?by=userAgent', counter)).status).toBe(200);
    const cachedAt = new Date().toISOString();

    clock.advance(61_000);
    const res = await getBreakdown(project.id, reader.jwt, '?by=userAgent', counter);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await res.json<BreakdownBody>();
    expect(body).toMatchObject({ rows: [{ userAgent: 'curl/8.0', views: 2 }], enabled: true });
    expect(body.stale).toMatchObject({ cachedAt, reason: 'rate_limited' });
    expect(queries).toHaveLength(1);
  });

  it('serves every limit from one read, one budget unit and one cached copy', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace({ limit: 1 });
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    freezeTime();
    const rows = Array.from({ length: 5 }, (_, index) => ({ path: `/${index}`, views: 5 - index }));
    const queries = mockBreakdown(rows);

    const two = await getBreakdown(project.id, reader.jwt, '?by=path&limit=2', counter);
    expect(two.status).toBe(200);
    expect(await two.json()).toMatchObject({ limit: 2, rows: rows.slice(0, 2), truncated: false });

    const four = await getBreakdown(project.id, reader.jwt, '?by=path&limit=4', counter);
    expect(four.status).toBe(200);
    expect(await four.json()).toMatchObject({ limit: 4, rows: rows.slice(0, 4), truncated: false });

    const all = await getBreakdown(project.id, reader.jwt, '?by=path&limit=1000', counter);
    expect(all.status).toBe(200);
    expect(await all.json()).toMatchObject({ limit: 1000, rows, truncated: false });

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('LIMIT 1000');
    expect(budget.calls.begin).toBe(1);
    const state = budget.storage.get('cf-read-budget-v1') as { slots: Array<Array<number>> };
    expect(state.slots.reduce((sum, slot) => sum + slot[1], 0)).toBe(1);
  });

  it('cuts a breakdown too large for the shared cache, so its copy is still stored', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace({ limit: 1 });
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    const clock = freezeTime();
    // 1000 rows of a 512-byte path and user agent: about 1 MB unless cut.
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      path: `/${String(index).padStart(4, '0')}${'p'.repeat(507)}`,
      userAgent: 'u'.repeat(512),
      views: 1000 - index,
    }));
    const queries = mockBreakdown(rows);

    const first = await getBreakdown(
      project.id,
      reader.jwt,
      '?by=path,userAgent&limit=1000',
      counter,
    );
    expect(first.status).toBe(200);
    const text = await first.text();
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(CACHE_MAX_BODY_BYTES);
    const body = JSON.parse(text) as BreakdownBody;
    expect(body.truncated).toBe(true);
    expect(body.rows?.length).toBeGreaterThan(0);
    expect(body.rows?.length).toBeLessThan(1000);
    expect(body.rows?.[0]?.views).toBe(1000);

    // The budget is spent; the copy comes from the counter, not this isolate.
    clock.advance(61_000);
    const stale = await getBreakdown(
      project.id,
      reader.jwt,
      '?by=path,userAgent&limit=1000',
      counter,
    );
    expect(stale.status).toBe(200);
    const staleBody = await stale.json<BreakdownBody>();
    expect(staleBody.stale).toMatchObject({ reason: 'rate_limited' });
    expect(staleBody.rows).toEqual(body.rows);
    expect(staleBody.truncated).toBe(true);

    // A limit the cut copy still fills is not truncated, fresh or stale.
    const kept = body.rows?.length ?? 0;
    const staleFew = await getBreakdown(
      project.id,
      reader.jwt,
      '?by=path,userAgent&limit=3',
      counter,
    );
    expect(staleFew.status).toBe(200);
    const staleFewBody = await staleFew.json<BreakdownBody>();
    expect(staleFewBody.stale).toMatchObject({ reason: 'rate_limited' });
    expect(staleFewBody).toMatchObject({
      limit: 3,
      rows: body.rows?.slice(0, 3),
      truncated: false,
    });
    const staleFull = await getBreakdown(
      project.id,
      reader.jwt,
      `?by=path,userAgent&limit=${kept}`,
      counter,
    );
    expect(await staleFull.json()).toMatchObject({
      limit: kept,
      rows: body.rows,
      truncated: false,
    });
    const staleOver = await getBreakdown(
      project.id,
      reader.jwt,
      `?by=path,userAgent&limit=${kept + 1}`,
      counter,
    );
    expect(await staleOver.json()).toMatchObject({
      limit: kept + 1,
      rows: body.rows,
      truncated: true,
    });
    expect(queries).toHaveLength(1);
  });

  it('marks a sliced breakdown truncated only when the cut left fewer than limit rows', async () => {
    const { reader, project } = await setup();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace };
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      path: `/${String(index).padStart(4, '0')}${'p'.repeat(507)}`,
      userAgent: 'u'.repeat(512),
      views: 1000 - index,
    }));
    const queries = mockBreakdown(rows);

    const few = await getBreakdown(project.id, reader.jwt, '?by=path,userAgent&limit=3', counter);
    expect(few.status).toBe(200);
    const fewBody = await few.json<BreakdownBody>();
    expect(fewBody).toMatchObject({ limit: 3, truncated: false });
    expect(fewBody.rows?.map((row) => row.views)).toEqual([1000, 999, 998]);

    const many = await getBreakdown(
      project.id,
      reader.jwt,
      '?by=path,userAgent&limit=1000',
      counter,
    );
    const manyBody = await many.json<BreakdownBody>();
    expect(manyBody.limit).toBe(1000);
    expect(manyBody.truncated).toBe(true);
    expect(manyBody.rows?.length).toBeLessThan(1000);
    expect(manyBody.rows?.slice(0, 3)).toEqual(fewBody.rows);
    expect(queries).toHaveLength(1);
  });

  it('answers 503 platform busy after a Cloudflare 429 with nothing cached', async () => {
    const { reader, project } = await setup();
    const budget = readBudgetNamespace();
    const counter = { SANDBOX_CONCURRENCY_COUNTER: budget.namespace };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCfApi({
      analyticsQuery: () =>
        new Response('slow down', { status: 429, headers: { 'Retry-After': '120' } }),
    });

    const res = await getBreakdown(project.id, reader.jwt, '?by=path', counter);

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('120');
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: 'platform_busy', retryAfterSeconds: 120 });
    expect(text).not.toContain('slow down');
    expect(budget.calls.rateLimit).toBe(1);
  });
});

/**
 * The stored column and whether dispatch would see the off marker. Every test
 * also checks that dispatch never collects while the column says off.
 */
async function storedState(projectId: string): Promise<{ enabled: boolean; marker: boolean }> {
  const [row] = await env.db.select().from(projects).where(eq(projects.id, projectId));
  const marker = (await env.ROUTING.get(projectAnalyticsOffKey(projectId))) !== null;
  expect(row.analytics_enabled || marker).toBe(true);
  return { enabled: row.analytics_enabled, marker };
}

/** Make the next transaction fail at commit: its work, KV writes included, runs first. */
function failNextCommit(): void {
  const realTransaction = env.db.transaction.bind(env.db);
  let failed = false;
  setTestDb(
    withTestTransaction(env.db, async (fn) => {
      if (failed) {
        return realTransaction(fn);
      }
      failed = true;
      return realTransaction(async (tx) => {
        await fn(tx);
        throw new Error('COMMIT failed');
      });
    }),
  );
  onTestFinished(() => setTestDb(env.db));
}

describe('PUT /projects/:id/analytics/settings', () => {
  it('is on by default', async () => {
    const { project } = await setup();
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.analytics_enabled).toBe(true);
    expect(await env.ROUTING.get(projectAnalyticsOffKey(project.id))).toBeNull();
  });

  it('refuses a reader without changing anything', async () => {
    const { reader, project } = await setup();

    const res = await putSettings(project.id, reader.jwt, { enabled: false });

    expect(res.status).toBe(403);
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.analytics_enabled).toBe(true);
    expect(await env.ROUTING.get(projectAnalyticsOffKey(project.id))).toBeNull();
  });

  it('rejects a body without a boolean', async () => {
    const { owner, project } = await setup();
    const res = await putSettings(project.id, owner.jwt, { enabled: 'no' });
    expect(res.status).toBe(400);
  });

  it('writes and removes the column and the routing marker', async () => {
    const { owner, project } = await setup();
    const key = projectAnalyticsOffKey(project.id);

    const off = await putSettings(project.id, owner.jwt, { enabled: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ projectId: project.id, enabled: false });
    let [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.analytics_enabled).toBe(false);
    expect(await env.ROUTING.get(key)).not.toBeNull();

    const on = await putSettings(project.id, owner.jwt, { enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ projectId: project.id, enabled: true });
    [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.analytics_enabled).toBe(true);
    expect(await env.ROUTING.get(key)).toBeNull();
  });

  it('retries a failed marker write', async () => {
    const { owner, project } = await setup();
    const put = env.ROUTING.put.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put')
      .mockRejectedValueOnce(new Error('KV PUT failed: 500'))
      .mockImplementation(put);

    const res = await putSettings(project.id, owner.jwt, { enabled: false });

    expect(res.status).toBe(200);
    expect(await env.ROUTING.get(projectAnalyticsOffKey(project.id))).not.toBeNull();
  });

  it('keeps the column when the marker cannot be written', async () => {
    const { owner, project } = await setup();
    vi.spyOn(env.ROUTING, 'put').mockRejectedValue(new Error('KV PUT failed: 500'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await putSettings(project.id, owner.jwt, { enabled: false });

    expect(res.status).toBe(503);
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.analytics_enabled).toBe(true);
  });

  it('keeps collection off when committing "on" fails', async () => {
    const { owner, project } = await setup();
    expect((await putSettings(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failNextCommit();

    const res = await putSettings(project.id, owner.jwt, { enabled: true });

    expect(res.status).toBe(500);
    expect(await storedState(project.id)).toEqual({ enabled: false, marker: true });
  });

  it('keeps collection off when committing "off" fails', async () => {
    const { owner, project } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failNextCommit();

    const res = await putSettings(project.id, owner.jwt, { enabled: false });

    expect(res.status).toBe(500);
    // The column stays on, but the marker already stops collection.
    expect(await storedState(project.id)).toEqual({ enabled: true, marker: true });
    expect((await putSettings(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    expect(await storedState(project.id)).toEqual({ enabled: false, marker: true });
  });

  it('keeps collection off when the marker cannot be removed after "on" commits', async () => {
    const { owner, project } = await setup();
    expect((await putSettings(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    const remove = vi
      .spyOn(env.ROUTING, 'delete')
      .mockRejectedValue(new Error('KV DELETE failed: 500'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await putSettings(project.id, owner.jwt, { enabled: true });

    expect(res.status).toBe(503);
    expect(await storedState(project.id)).toEqual({ enabled: true, marker: true });
    mockAnalytics();
    expect(await (await getAnalytics(project.id, owner.jwt)).json()).toMatchObject({
      enabled: false,
      settingPending: true,
    });
    // Sending the setting again repairs it.
    remove.mockRestore();
    expect((await putSettings(project.id, owner.jwt, { enabled: true })).status).toBe(200);
    expect(await storedState(project.id)).toEqual({ enabled: true, marker: false });
    expect(await (await getAnalytics(project.id, owner.jwt)).json()).toMatchObject({
      enabled: true,
      settingPending: false,
    });
  });

  it('keeps the marker when "off" commits between "on" and its marker removal', async () => {
    const { owner, project } = await setup();
    expect((await putSettings(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    const realTransaction = env.db.transaction.bind(env.db);
    let calls = 0;
    setTestDb(
      withTestTransaction(env.db, async (fn) => {
        calls++;
        if (calls === 2) {
          // A concurrent "off" commits after "on" but before its marker removal.
          await env.db
            .update(projects)
            .set({ analytics_enabled: false })
            .where(eq(projects.id, project.id));
        }
        return realTransaction(fn);
      }),
    );
    try {
      expect((await putSettings(project.id, owner.jwt, { enabled: true })).status).toBe(200);
    } finally {
      setTestDb(env.db);
    }

    expect(calls).toBe(2);
    expect(await storedState(project.id)).toEqual({ enabled: false, marker: true });
  });

  it('removes the marker when the project is deleted', async () => {
    skipOrphanSweepDelay();
    const { owner, project } = await setup();
    mockCfApi();
    expect((await putSettings(project.id, owner.jwt, { enabled: false })).status).toBe(200);

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${owner.jwt}` },
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(await env.ROUTING.get(projectAnalyticsOffKey(project.id))).toBeNull();
  });
});

describe('PUT /projects/:id/analytics/people', () => {
  async function putPeople(
    projectId: string,
    jwt: string,
    body: unknown,
    extraEnv: Record<string, unknown> = {},
  ): Promise<Response> {
    return app.fetch(
      new Request(`http://localhost/projects/${projectId}/analytics/people`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { ...env, ...extraEnv },
    );
  }

  async function peopleState(projectId: string) {
    const [row] = await env.db.select().from(projects).where(eq(projects.id, projectId));
    return {
      enabled: row.people_enabled,
      generation: row.people_generation,
      since: row.people_since === null ? null : new Date(row.people_since).toISOString(),
      marker: await env.ROUTING.get(projectPeopleKey(projectId)),
    };
  }

  async function member(projectId: string, ownerId: string, role: 'collaborator' | 'admin') {
    const user = await createTestUser(env.db, `people-${role}-${crypto.randomUUID()}`);
    await env.db.insert(projectMembers).values({
      project_id: projectId,
      user_id: user.id,
      role,
      added_by_user_id: ownerId,
    });
    return user;
  }

  const OFF = { enabled: false, generation: 0, since: null, marker: null };

  beforeEach(async () => {
    // ROUTING outlives a test; each test starts before the first "on" wrote the root.
    await env.ROUTING.delete(PEOPLE_ROOT_KV_KEY);
  });

  it('is off by default; readers and collaborators get 403, admins can turn it on', async () => {
    const { owner, reader, project } = await setup();
    const collaborator = await member(project.id, owner.id, 'collaborator');
    const admin = await member(project.id, owner.id, 'admin');
    expect(await peopleState(project.id)).toEqual(OFF);

    for (const user of [reader, collaborator]) {
      const res = await putPeople(project.id, user.jwt, { enabled: true });
      expect(res.status).toBe(403);
    }
    expect(await peopleState(project.id)).toEqual(OFF);
    expect(await env.ROUTING.get(PEOPLE_ROOT_KV_KEY)).toBeNull();

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 14, 10, 7, 30));
    const on = await putPeople(project.id, admin.jwt, { enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({
      projectId: project.id,
      enabled: true,
      startedAt: '2026-12-14T10:07:30Z',
    });
    expect(await peopleState(project.id)).toEqual({
      enabled: true,
      generation: 1,
      since: '2026-12-14T10:07:30.000Z',
      marker: '1',
    });
    expect(await env.ROUTING.get(PEOPLE_ROOT_KV_KEY)).not.toBeNull();
    vi.useRealTimers();
  });

  it('adds 1 to the generation only from off to on, and off deletes the stats row and the marker', async () => {
    const { owner, project } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 14, 10));
    expect((await putPeople(project.id, owner.jwt, { enabled: true })).status).toBe(200);
    vi.setSystemTime(Date.UTC(2026, 11, 14, 11));
    // On again: same generation and start time.
    const again = await putPeople(project.id, owner.jwt, { enabled: true });
    expect(await again.json()).toMatchObject({ enabled: true, startedAt: '2026-12-14T10:00:00Z' });
    expect(await peopleState(project.id)).toMatchObject({ generation: 1, marker: '1' });

    await env.db.insert(peopleStats).values({ project_id: project.id, generation: 1 });
    const off = await putPeople(project.id, owner.jwt, { enabled: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ projectId: project.id, enabled: false, startedAt: null });
    expect(await peopleState(project.id)).toEqual({ ...OFF, generation: 1 });
    expect(await env.db.select().from(peopleStats)).toEqual([]);
    // Off twice changes nothing more.
    expect((await putPeople(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    expect(await peopleState(project.id)).toEqual({ ...OFF, generation: 1 });

    vi.setSystemTime(Date.UTC(2026, 11, 14, 12));
    const back = await putPeople(project.id, owner.jwt, { enabled: true });
    expect(await back.json()).toMatchObject({ startedAt: '2026-12-14T12:00:00Z' });
    expect(await peopleState(project.id)).toMatchObject({
      enabled: true,
      generation: 2,
      marker: '2',
    });
    vi.useRealTimers();
  });

  it('answers 409 under minimal runtime logs without changing anything', async () => {
    const { owner, project } = await setup();
    const res = await putPeople(
      project.id,
      owner.jwt,
      { enabled: true },
      { PLATFORM_RUNTIME_LOGS: 'minimal' },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'people_analytics_unavailable' });
    expect(await peopleState(project.id)).toEqual(OFF);
  });

  it('answers 503 and changes nothing when the people root cannot be stored', async () => {
    const { owner, project } = await setup();
    vi.spyOn(env.ROUTING, 'put').mockRejectedValue(new Error('KV PUT failed: 500'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await putPeople(project.id, owner.jwt, { enabled: true });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'people_setting_unavailable',
      message: 'The People setting could not be saved. Try again.',
    });
    expect(await peopleState(project.id)).toEqual(OFF);
  });

  it('still saves the switch when the marker cannot be written, after one retry', async () => {
    const { owner, project } = await setup();
    const put = env.ROUTING.put.bind(env.ROUTING);
    const markerPut = vi.fn();
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value) => {
      if (key === projectPeopleKey(project.id)) {
        markerPut();
        throw new Error('KV PUT failed: 500');
      }
      return put(key, value);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await putPeople(project.id, owner.jwt, { enabled: true });

    expect(res.status).toBe(200);
    expect(markerPut).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledWith(
      '[people] marker write failed; the hourly prune repairs it',
      { project: project.id, code: 'Error' },
    );
    expect(await peopleState(project.id)).toMatchObject({
      enabled: true,
      generation: 1,
      marker: null,
    });
  });

  it('keeps the marker of an "on" that commits after an "off" but writes its marker first', async () => {
    const { owner, project } = await setup();
    expect((await putPeople(project.id, owner.jwt, { enabled: true })).status).toBe(200);
    // The "off" commits, then a second "on" runs in full before the "off" writes its marker.
    let after: (() => Promise<unknown>) | null = null;
    const realTransaction = env.db.transaction.bind(env.db);
    setTestDb(
      withTestTransaction(env.db, async (fn, config) => {
        const result = await realTransaction(fn, config);
        const change = after;
        after = null;
        await change?.();
        return result;
      }),
    );
    onTestFinished(() => setTestDb(env.db));

    after = async () => {
      expect((await putPeople(project.id, owner.jwt, { enabled: true })).status).toBe(200);
      expect(await peopleState(project.id)).toMatchObject({ generation: 2, marker: '2' });
    };
    const off = await putPeople(project.id, owner.jwt, { enabled: false });

    expect(off.status).toBe(200);
    expect(after).toBeNull();
    // The last commit is the "on", so dispatch must still see generation 2.
    expect(await peopleState(project.id)).toMatchObject({
      enabled: true,
      generation: 2,
      marker: '2',
    });
  });

  it('writes the marker of an "on" sent right after an "off", within one KV write per key per second', async () => {
    const { owner, project } = await setup();
    expect((await putPeople(project.id, owner.jwt, { enabled: true })).status).toBe(200);
    // Workers KV takes one write per key per second and answers 429 to the next one inside it.
    const lastWrite = new Map<string, number>();
    const limit = (key: string) => {
      const last = lastWrite.get(key);
      if (last !== undefined && Date.now() - last < 1000) {
        throw new Error('KV PUT failed: 429 Too Many Requests');
      }
      lastWrite.set(key, Date.now());
    };
    const put = env.ROUTING.put.bind(env.ROUTING);
    const remove = env.ROUTING.delete.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value) => {
      limit(key);
      return put(key, value);
    });
    vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
      limit(key);
      return remove(key);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await putPeople(project.id, owner.jwt, { enabled: false })).status).toBe(200);
    expect((await putPeople(project.id, owner.jwt, { enabled: true })).status).toBe(200);

    expect(await peopleState(project.id)).toMatchObject({
      enabled: true,
      generation: 2,
      marker: '2',
    });
    expect(errors).not.toHaveBeenCalled();
  });

  it('rejects a body without a boolean', async () => {
    const { owner, project } = await setup();
    const res = await putPeople(project.id, owner.jwt, { enabled: 'yes' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_request' });
    expect(await peopleState(project.id)).toEqual(OFF);
  });

  it('answers 403 and changes nothing when an admin is removed or demoted before the save', async () => {
    const { owner, project } = await setup();
    const removed = await member(project.id, owner.id, 'admin');
    const demoted = await member(project.id, owner.id, 'admin');
    // The change commits after the admin passed the first check, before the save.
    let before: (() => Promise<unknown>) | null = null;
    const realTransaction = env.db.transaction.bind(env.db);
    setTestDb(
      withTestTransaction(env.db, async (fn) => {
        const change = before;
        before = null;
        await change?.();
        return realTransaction(fn);
      }),
    );
    onTestFinished(() => setTestDb(env.db));

    before = () => env.db.delete(projectMembers).where(eq(projectMembers.user_id, removed.id));
    expect((await putPeople(project.id, removed.jwt, { enabled: true })).status).toBe(403);
    expect(before).toBeNull();
    expect(await peopleState(project.id)).toEqual(OFF);

    expect((await putPeople(project.id, owner.jwt, { enabled: true })).status).toBe(200);
    const on = await peopleState(project.id);
    before = () =>
      env.db
        .update(projectMembers)
        .set({ role: 'collaborator' })
        .where(eq(projectMembers.user_id, demoted.id));
    expect((await putPeople(project.id, demoted.jwt, { enabled: false })).status).toBe(403);
    expect(before).toBeNull();
    expect(await peopleState(project.id)).toEqual(on);
  });
});
