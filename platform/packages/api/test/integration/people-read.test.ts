// The People read path (design doc 0108): GET /projects/:id/analytics?report=people and
// the overview's `people` field come from people_stats alone.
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
import { clearInsightsFreshnessCache } from '../../src/analytics/insights/freshness.ts';
import { MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache } from '../../src/analytics/insights/read.ts';
import type { PeopleReportBody } from '../../src/analytics/insights/report-types.ts';
import { PeopleRangeError, readPeopleBody } from '../../src/analytics/people/read.ts';
import type { ProjectAnalyticsBody } from '../../src/analytics/visit-queries.ts';
import app from '../../src/index.ts';
import {
  domains,
  peopleDays,
  peopleStats,
  projectMembers,
  projectZeroTrust,
  projects,
} from '../../src/schema.ts';
import {
  captureQueries,
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { HOUR, schedulerAnswering, schedulerHarness } from './insights-harness.ts';

let env: TestEnv;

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

/** Monday 2026-12-14 10:07:30 UTC. */
const NOW = HOUR + 7.5 * MINUTE_MS;
const TODAY = '2026-12-14';

function actor(name: string): string {
  return name.padEnd(22, '_');
}

async function setup() {
  const owner = await createTestUser(env.db, `people-read-owner-${crypto.randomUUID()}`);
  const reader = await createTestUser(env.db, `people-read-reader-${crypto.randomUUID()}`);
  const project = await createTestProject(env.db, owner.id);
  await env.db.insert(projectMembers).values({
    project_id: project.id,
    user_id: reader.id,
    role: 'reader',
    added_by_user_id: owner.id,
  });
  await env.db.insert(domains).values({
    id: `dom_${project.id}`,
    project_id: project.id,
    hostname: 'shop.example.com',
    cf_hostname_id: 'cf-shop',
    status: 'active',
  });
  return { owner, reader, projectId: project.id };
}

async function get(
  projectId: string,
  jwt: string,
  query: string,
  extraEnv: Record<string, unknown> = {},
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics${query}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    { ...env, ...extraEnv },
  );
}

async function json<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  return response.json<T>();
}

/** Turns People on through the switch at `at`, then seeds days and runs the lane at NOW. */
async function peopleOn(projectId: string, jwt: string, at = Date.UTC(2026, 10, 30, 9)) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  const response = await app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics/people`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }),
    env,
  );
  expect(response.status).toBe(200);
  const six = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  await env.db.insert(peopleDays).values([
    ...six.map((name) => ({
      project_id: projectId,
      generation: 1,
      actor: actor(name),
      day: '2026-12-02',
      areas: ['docs'],
    })),
    {
      project_id: projectId,
      generation: 1,
      actor: actor('q1'),
      day: '2026-12-10',
      areas: ['admin'],
    },
    { project_id: projectId, generation: 1, actor: actor('p1'), day: TODAY, areas: [] },
    { project_id: projectId, generation: 1, actor: actor('q1'), day: TODAY, areas: [] },
  ]);
  const h = schedulerHarness(env, { capacity: { paused: true } });
  await h.tick(NOW);
  vi.setSystemTime(NOW);
}

describe('GET /projects/:id/analytics?report=people', () => {
  it('reads one people_stats row: no Cloudflare call, no KV read, no read unit, no hosts query', async () => {
    const { owner, reader, projectId } = await setup();
    await peopleOn(projectId, owner.jwt);
    const cf = mockCfApi();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const kvGet = vi.spyOn(env.ROUTING, 'get');
    const budget = readBudgetNamespace();
    const scheduler = schedulerAnswering({});

    const { result, queries } = await captureQueries(env.db, () =>
      get(projectId, reader.jwt, '?report=people&range=30d', {
        SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
        INSIGHTS_SCHEDULER: scheduler.namespace,
      }),
    );
    const body = await json<PeopleReportBody>(result);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cf.state.recordedCalls).toHaveLength(0);
    expect(kvGet).not.toHaveBeenCalled();
    expect(budget.calls.begin).toBe(0);
    expect(scheduler.calls).toEqual([]);
    expect(queries.filter((query) => query.includes('people_stats'))).toHaveLength(1);
    expect(queries.some((query) => query.includes('"domains"'))).toBe(false);
    expect(result.headers.get('Cache-Control')).toBe('private, max-age=60');
    expect(body.people.enabled).toBe(true);
  });

  it('answers the People body with the base fields, freshness and the 30d lists', async () => {
    const { owner, projectId } = await setup();
    await peopleOn(projectId, owner.jwt);
    await env.db
      .update(peopleStats)
      .set({ incomplete_days: ['2026-12-03', '2026-10-01'] })
      .where(eq(peopleStats.project_id, projectId));

    const body = await json<PeopleReportBody>(
      await get(projectId, owner.jwt, '?report=people&range=30d'),
    );

    expect(body).toMatchObject({
      projectId,
      report: 'people',
      range: '30d',
      from: '2026-11-15T00:00:00Z',
      to: '2026-12-14T10:07:30Z',
      bucketSeconds: 86_400,
      // The visit analytics switch, from its saved column.
      enabled: true,
      settingPending: false,
      pathsHidden: false,
      hosts: [],
      markers: [],
      filter: { host: null, path: null, traffic: 'human' },
      people: { enabled: true, startedAt: '2026-11-30T09:00:00Z' },
      since: '2026-11-30T00:00:00Z',
      tier: '1h',
      estimated: false,
      generatedAt: '2026-12-14T10:07:30Z',
      dataThrough: '2026-12-14T10:07:30Z',
      nextUpdateAt: '2026-12-14T11:02:00Z',
      gaps: [{ from: '2026-12-03T00:00:00Z', to: '2026-12-04T00:00:00Z' }],
      lists: {
        tier: '1d',
        dataThrough: '2026-12-14T00:00:00Z',
        nextUpdateAt: '2026-12-15T01:05:00Z',
        complete: true,
        provisional: false,
        prebuilt: true,
      },
      active: { day: TODAY, daily: 2, weekly: 2, monthly: 7 },
      areas: [{ area: 'docs', people: 6 }],
      areasHidden: 1,
    });
    expect(body.series).toHaveLength(30);
    expect(body.series[0]).toEqual({ day: '2026-11-15', daily: 0, weekly: 0, monthly: 0, new: 0 });
    expect(body.series.find((entry) => entry.day === '2026-12-02')).toMatchObject({
      daily: 6,
      new: 6,
    });
    expect(body.series.at(-1)).toEqual({
      day: TODAY,
      daily: 2,
      weekly: 2,
      monthly: 7,
      new: 0,
      partial: true,
    });
    expect(body.newByWeek).toEqual([
      { week: '2026-11-30', people: 6 },
      { week: '2026-12-07', people: 1 },
    ]);
    expect(body.cohorts).toEqual([
      { week: '2026-11-30', people: 6, weeks: [null] },
      { week: '2026-12-07', people: 1, weeks: [] },
    ]);

    // 7d: the days 12-08..12-14, and only q1 opened an area, which is too small to show.
    const week = await json<PeopleReportBody>(
      await get(projectId, owner.jwt, '?report=people&range=7d'),
    );
    expect(week.series.map((entry) => entry.day)).toEqual([
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
      TODAY,
    ]);
    expect(week).toMatchObject({ areas: [], areasHidden: 1, gaps: [] });
    expect(week).not.toHaveProperty('since');
  });

  it('refuses 24h, host and other traffic, and takes traffic=human', async () => {
    const { owner, projectId } = await setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const day = await get(projectId, owner.jwt, '?report=people&range=24h');
    expect(day.status).toBe(400);
    expect(await day.json()).toEqual({
      error: 'invalid_range',
      message: 'People are counted per UTC day; use 7d, 30d or 90d.',
    });
    const host = await get(projectId, owner.jwt, '?report=people&host=shop.example.com');
    expect(host.status).toBe(400);
    expect(await host.json()).toEqual({
      error: 'invalid_host',
      message: 'The people report covers all hosts; leave out host.',
    });
    const bots = await get(projectId, owner.jwt, '?report=people&traffic=bots');
    expect(bots.status).toBe(400);
    expect(await bots.json()).toMatchObject({ error: 'invalid_traffic' });
    expect((await get(projectId, owner.jwt, '?report=people&traffic=human')).status).toBe(200);
  });

  it('refuses 24h in the read itself, not only in the route', async () => {
    const { projectId } = await setup();
    const [project] = await env.db.select().from(projects).where(eq(projects.id, projectId));
    const read = readPeopleBody(env.db, project, '24h', NOW, false);
    await expect(read).rejects.toBeInstanceOf(PeopleRangeError);
    await expect(read).rejects.toThrow('People are counted per UTC day; use 7d, 30d or 90d.');
  });

  it('answers the off body with no people query while People is off or minimal', async () => {
    const { owner, projectId } = await setup();
    await env.db
      .update(projects)
      .set({ analytics_enabled: false })
      .where(eq(projects.id, projectId));
    const off = await captureQueries(env.db, async () =>
      json<PeopleReportBody>(await get(projectId, owner.jwt, '?report=people')),
    );
    expect(off.queries.some((query) => query.includes('people_stats'))).toBe(false);
    // While off, no protection read either.
    expect(off.result.people).toEqual({ enabled: false, startedAt: null });
    expect(off.result).toMatchObject({
      report: 'people',
      range: '7d',
      enabled: false,
      settingPending: false,
      pathsHidden: false,
      people: { enabled: false, startedAt: null },
      generatedAt: null,
      dataThrough: null,
      nextUpdateAt: null,
      gaps: [],
      active: null,
      series: [],
      newByWeek: [],
      cohorts: [],
      areas: null,
      areasHidden: 0,
    });

    // Minimal runtime logs: not offered, even with the column on.
    await env.db
      .update(projects)
      .set({ people_enabled: true, people_generation: 1, people_since: '2026-12-01T00:00:00Z' })
      .where(eq(projects.id, projectId));
    const minimal = await captureQueries(env.db, async () =>
      json<PeopleReportBody>(
        await get(projectId, owner.jwt, '?report=people', { PLATFORM_RUNTIME_LOGS: 'minimal' }),
      ),
    );
    expect(minimal.queries.some((query) => query.includes('people_stats'))).toBe(false);
    expect(minimal.result).toMatchObject({
      pathsHidden: true,
      people: { enabled: false, startedAt: null },
      active: null,
    });
  });

  it('says whether Project Zero Trust protects the project, before and after the first pass', async () => {
    const { owner, projectId } = await setup();
    await env.db
      .update(projects)
      .set({ people_enabled: true, people_generation: 1, people_since: '2026-12-01T00:00:00Z' })
      .where(eq(projects.id, projectId));
    const read = async () =>
      (await json<PeopleReportBody>(await get(projectId, owner.jwt, '?report=people'))).people;

    // No stats row yet, and no protection: nobody signs in through Access.
    expect(await read()).toEqual({
      enabled: true,
      startedAt: '2026-12-01T00:00:00Z',
      accessProtected: false,
    });
    await env.db
      .insert(projectZeroTrust)
      .values({ project_id: projectId, desired_protected: true, effective_protected: true });
    expect((await read()).accessProtected).toBe(true);

    await schedulerHarness(env, { capacity: { paused: true } }).tick(NOW);
    vi.setSystemTime(NOW);
    expect((await read()).accessProtected).toBe(true);
    await env.db
      .update(projectZeroTrust)
      .set({ desired_protected: false, effective_protected: false })
      .where(eq(projectZeroTrust.project_id, projectId));
    expect((await read()).accessProtected).toBe(false);
  });

  it('answers empty counts with the next update before the first pass of a new generation', async () => {
    const { owner, projectId } = await setup();
    await peopleOn(projectId, owner.jwt);
    // Off and on again: generation 2 has no stats yet.
    for (const enabled of [false, true]) {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${projectId}/analytics/people`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${owner.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        }),
        env,
      );
      expect(response.status).toBe(200);
    }
    await env.db.execute(sql`
      INSERT INTO people_stats (project_id, generation, body, generated_at)
      VALUES (${projectId}, 1, '{"series":[{"day":"2026-12-14","daily":9}]}'::jsonb, now())`);
    const body = await json<PeopleReportBody>(await get(projectId, owner.jwt, '?report=people'));
    expect(body).toMatchObject({
      people: { enabled: true, startedAt: '2026-12-14T10:07:30Z' },
      generatedAt: null,
      active: null,
      // This hour's pass ran at 10:02, before the switch, so the lane builds it next hour.
      nextUpdateAt: '2026-12-14T11:02:00Z',
      areas: null,
    });
    expect(body.series.every((entry) => entry.daily === 0)).toBe(true);
  });

  it('says when the lane builds a project turned on between 00:00 and 01:00 UTC', async () => {
    const { owner, projectId } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 14, 0, 20));
    const response = await app.fetch(
      new Request(`http://localhost/projects/${projectId}/analytics/people`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${owner.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      }),
      env,
    );
    expect(response.status).toBe(200);

    // The lane passed at 00:02, before the switch, so the next pass is 01:02.
    vi.setSystemTime(Date.UTC(2026, 11, 14, 0, 30));
    const body = await json<PeopleReportBody>(await get(projectId, owner.jwt, '?report=people'));
    expect(body.nextUpdateAt).toBe('2026-12-14T01:02:00Z');
    // The daily part waits for a full day since People started: tomorrow, not today.
    expect(body.lists).toMatchObject({ dataThrough: null, nextUpdateAt: '2026-12-15T01:05:00Z' });

    vi.setSystemTime(Date.UTC(2026, 11, 14, 1, 1));
    const early = await json<PeopleReportBody>(await get(projectId, owner.jwt, '?report=people'));
    expect(early.nextUpdateAt).toBe('2026-12-14T01:02:00Z');
  });
});

describe('GET /projects/:id/analytics overview people field', () => {
  it('adds People to the overview without changing its other fields', async () => {
    const { owner, projectId } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const scheduler = schedulerAnswering({});
    const read = async (extra: Record<string, unknown> = {}) =>
      json<ProjectAnalyticsBody>(
        await get(projectId, owner.jwt, '?range=7d', {
          INSIGHTS_SCHEDULER: scheduler.namespace,
          ...extra,
        }),
      );

    const off = await read();
    expect(off.people).toEqual({ enabled: false });

    await peopleOn(projectId, owner.jwt);
    const on = await read();
    expect(on.people).toEqual({
      enabled: true,
      startedAt: '2026-11-30T09:00:00Z',
      daily: 2,
      weekly: 2,
      monthly: 7,
    });
    const { people: _offPeople, ...offRest } = off;
    const { people: _onPeople, ...onRest } = on;
    expect(onRest).toEqual(offRest);

    // Minimal runtime logs do not offer People: no field at all.
    const minimal = await read({ PLATFORM_RUNTIME_LOGS: 'minimal' });
    expect(minimal).not.toHaveProperty('people');
  });
});
