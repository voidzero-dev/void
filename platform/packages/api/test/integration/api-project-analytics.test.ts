import { eq } from 'drizzle-orm';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vite-plus/test';
import app from '../../src/index.ts';
import { projectAnalyticsOffKey } from '../../src/routing-records.ts';
import { domains, projectMembers, projects } from '../../src/schema.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  mockCfApi,
  skipOrphanSweepDelay,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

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

  it('answers a reader with the full shape', async () => {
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

    const res = await getAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    const body = await res.json<AnalyticsBody>();
    expect(body).toMatchObject({
      projectId: project.id,
      range: '7d',
      bucketSeconds: 21_600,
      enabled: true,
      pathsHidden: false,
      hosts: ['shop.void.app', 'shop.example.com'],
      filter: { host: null, path: null, traffic: 'human' },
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
    }
    // Referrers ask for room to drop the project's two hosts.
    expect(queries.find((sql) => sql.includes('blob10 AS value'))).toContain('LIMIT 12');
  });

  it.each([
    ['24h', 3600, 24],
    ['7d', 21_600, 28],
    ['30d', 86_400, 30],
    ['90d', 86_400, 90],
  ])('zero-fills every %s bucket', async (range, bucketSeconds, buckets) => {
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
    ['?range=1y', 'invalid range parameter'],
    ['?traffic=robots', 'invalid traffic parameter'],
    ['?host=evil.example.com', 'invalid host parameter'],
    ['?path=no-slash', 'invalid path parameter'],
    [`?path=/${'a'.repeat(1024)}`, 'invalid path parameter'],
    ['?path=/a%0Ab', 'invalid path parameter'],
    ['?path=/a%7Fb', 'invalid path parameter'],
  ])('rejects %s without querying analytics', async (query, error) => {
    const { reader, project } = await setup();
    const queries = mockAnalytics();

    const res = await getAnalytics(project.id, reader.jwt, query);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error });
    expect(queries).toHaveLength(0);
  });

  it('escapes the path and filters by a project host', async () => {
    const { reader, project } = await setup();
    const queries = mockAnalytics();
    const path = String.raw`/it's\here`;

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
      expect(sql).toContain(String.raw`AND blob8 = '/it\'s\\here'`);
      expect(sql).toContain("AND blob9 = 'shop.void.app'");
      expect(sql).not.toContain(path);
    }
  });

  it('hides paths and referrers in minimal runtime-log mode', async () => {
    const { reader, project } = await setup();
    // Rows written before the switch to minimal still hold paths and referrers.
    const queries = mockAnalytics({
      blob8: [{ value: '/old', views: 2 }],
      blob10: [{ value: 'news.ycombinator.com', views: 2 }],
    });
    const minimal = { PLATFORM_RUNTIME_LOGS: 'minimal' };

    const res = await getAnalytics(project.id, reader.jwt, '', minimal);
    expect(res.status).toBe(200);
    const body = await res.json<AnalyticsBody>();
    expect(body).toMatchObject({ pathsHidden: true, topPages: null, referrers: null });
    expect(queries).toHaveLength(4);
    for (const sql of queries) {
      expect(sql).not.toContain('blob8');
      expect(sql).not.toContain('blob10');
    }

    queries.length = 0;
    const filtered = await getAnalytics(project.id, reader.jwt, '?path=/', minimal);
    expect(filtered.status).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('answers 503 without the Analytics Engine body when a query fails', async () => {
    const { reader, project } = await setup();
    const secret = 'upstream detail with account test-account-id';
    mockCfApi({ analyticsQuery: () => new Response(secret, { status: 500 }) });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await getAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'analytics unavailable' });
    expect(text).not.toContain('upstream');
  });

  it('still returns stored data while analytics is off', async () => {
    const { reader, project } = await setup();
    await env.db
      .update(projects)
      .set({ analytics_enabled: false })
      .where(eq(projects.id, project.id));
    mockAnalytics({ blob11: [{ value: 'US', views: 3 }] });

    const res = await getAnalytics(project.id, reader.jwt);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      enabled: false,
      countries: [{ code: 'US', views: 3 }],
    });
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
