// The People lane (design doc 0108): the InsightsScheduler alarm builds people_stats from
// people_days after the Insights tick, on the 1h tier plus a daily part, from Postgres only.
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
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
import { HOUR_MS, MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { PEOPLE_DAYS_KEPT } from '../../src/analytics/people/schema.ts';
import { PEOPLE_PROJECTS_PER_PASS, addDays } from '../../src/analytics/people/stats.ts';
import type { StoredPeopleBody } from '../../src/analytics/people/stats.ts';
import type { Db, DbOrTx, Tx } from '../../src/db.ts';
import app from '../../src/index.ts';
import { peopleDays, peopleFirstSeen, peopleStats, projects } from '../../src/schema.ts';
import {
  captureQueries,
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
  withTestTransaction,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { HOUR, backfilledState, fakeAnalytics, schedulerHarness } from './insights-harness.ts';
import { setTestDb } from './setup.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
});
afterEach(() => {
  setTestDb(env.db);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** HOUR is Monday 2026-12-14 10:00 UTC. */
const TODAY = '2026-12-14';
const PAUSED = { capacity: { paused: true } };

/** A 22-character actor, the length dispatch makes. */
function actor(name: string): string {
  return name.padEnd(22, '_');
}

async function owner() {
  return createTestUser(env.db, `people-owner-${crypto.randomUUID()}`);
}

/** A project with People on since `since`. */
async function peopleProject(
  userId: string,
  since = '2026-12-01T09:00:00Z',
  generation = 1,
): Promise<string> {
  const project = await createTestProject(env.db, userId);
  await env.db
    .update(projects)
    .set({ people_enabled: true, people_generation: generation, people_since: since })
    .where(eq(projects.id, project.id));
  return project.id;
}

async function seedDays(
  projectId: string,
  rows: ReadonlyArray<[name: string, day: string, areas?: Array<string>]>,
  generation = 1,
) {
  await env.db.insert(peopleDays).values(
    rows.map(([name, day, areas]) => ({
      project_id: projectId,
      generation,
      actor: actor(name),
      day,
      areas: areas ?? [],
    })),
  );
}

async function statsOf(projectId: string) {
  const [row] = await env.db
    .select()
    .from(peopleStats)
    .where(eq(peopleStats.project_id, projectId));
  return row ? { ...row, body: row.body as StoredPeopleBody } : undefined;
}

async function statsCount(): Promise<number> {
  const result = await env.db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM people_stats`,
  );
  return Number(result.rows[0].count);
}

/**
 * The test database with each `execute` run through `execute(query, target)`, for the
 * database and for every transaction it opens, so a lane query is seen wherever it runs.
 */
function withExecute(execute: (query: SQL, target: DbOrTx) => Promise<unknown>): Db {
  const wrap = <T extends DbOrTx>(target: T): T =>
    new Proxy(target, {
      get(object, property, receiver): unknown {
        if (property === 'execute') {
          return (query: SQL) => execute(query, object);
        }
        if (property === 'transaction') {
          return (run: (tx: Tx) => Promise<unknown>, config?: PgTransactionConfig) =>
            (object as Db).transaction((tx) => run(wrap(tx)), config);
        }
        // oxlint-disable-next-line quality/no-reflect-get -- Keep the receiver for every other database property.
        return Reflect.get(object, property, receiver);
      },
    });
  return wrap(env.db);
}

/** The test database, with `before` run just before each people_stats write of the lane. */
function beforeEachStatsWrite(before: () => Promise<void>): Db {
  const dialect = new PgDialect();
  return withExecute(async (query, target) => {
    if (dialect.sqlToQuery(query).sql.includes('INSERT INTO people_stats')) {
      await before();
    }
    return target.execute(query);
  });
}

/**
 * The test database, with `after` run once, when the lane's first snapshot read has committed
 * and before it writes the stats.
 */
function afterFirstRead(after: () => Promise<void>): Db {
  let done = false;
  return withTestTransaction(env.db, async (run, config) => {
    const result = await env.db.transaction(run, config);
    if (!done && config?.isolationLevel === 'repeatable read') {
      done = true;
      await after();
    }
    return result;
  });
}

/** The test database, failing every people query (the lane) and passing the rest. */
function failingPeopleDb(onFail: () => void): Db {
  const dialect = new PgDialect();
  return withExecute(async (query, target) => {
    if (dialect.sqlToQuery(query).sql.includes('people_')) {
      onFail();
      throw Object.assign(new Error('people lane down'), { code: '57P01' });
    }
    return target.execute(query);
  });
}

/**
 * The test database, where the build of `projectId` never returns, as when the runtime kills
 * the alarm during it: its first query rolls its transaction back and the call never settles.
 */
function stuckProjectDb(projectId: string, onStuck: () => void): Db {
  const dialect = new PgDialect();
  const killed = new Error('alarm killed');
  const never = () => new Promise<never>(() => {});
  const db = withExecute(async (query, target) => {
    if (dialect.sqlToQuery(query).params.includes(projectId)) {
      onStuck();
      if (target === env.db) {
        return never();
      }
      throw killed;
    }
    return target.execute(query);
  });
  return withTestTransaction(db, async (run, config) => {
    try {
      return await db.transaction(run, config);
    } catch (error) {
      if (error === killed) {
        return never();
      }
      throw error;
    }
  });
}

/**
 * The test database, where each query about `projectId` takes 25 s of the faked clock (past
 * the lane's 20 s budget) and then fails; every other call passes through.
 */
function slowFailingProjectDb(projectId: string, onFail: () => void): Db {
  const dialect = new PgDialect();
  return new Proxy(env.db, {
    get(target, property, receiver): unknown {
      if (property === 'transaction') {
        // The first-seen merge runs in a transaction; its queries come through here too.
        return async (run: (tx: unknown) => Promise<unknown>) => run(receiver);
      }
      if (property === 'execute') {
        return async (query: SQL) => {
          if (dialect.sqlToQuery(query).params.includes(projectId)) {
            onFail();
            vi.advanceTimersByTime(25_000);
            throw Object.assign(new Error('statement timeout'), { code: '57014' });
          }
          return target.execute(query);
        };
      }
      // oxlint-disable-next-line quality/no-reflect-get -- Keep the receiver for every other database property.
      return Reflect.get(target, property, receiver);
    },
  });
}

/**
 * The test database, keeping the plan of each lane query that reads a range of first days
 * (planned with sequential scans off, so it shows which index serves it).
 */
function firstDayPlans(plans: Array<string>): Db {
  const dialect = new PgDialect();
  return withExecute(async (query, target) => {
    const text = dialect.sqlToQuery(query).sql;
    if (text.includes('FROM people_first_seen') && text.includes('first_day >=')) {
      // The lane reads these in its snapshot transaction; plan them there.
      await target.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await target.execute<{ 'QUERY PLAN': string }>(sql`EXPLAIN ${query}`);
      await target.execute(sql`SET LOCAL enable_seqscan = on`);
      plans.push(plan.rows.map((row) => row['QUERY PLAN']).join('\n'));
    }
    return target.execute(query);
  });
}

/** The most rows any step of a query plan handled, from EXPLAIN ANALYZE JSON. */
function largestStep(plan: unknown): number {
  if (Array.isArray(plan)) {
    return Math.max(0, ...plan.map(largestStep));
  }
  if (typeof plan !== 'object' || plan === null) {
    return 0;
  }
  const node = plan as Record<string, unknown>;
  const rows =
    typeof node['Actual Rows'] === 'number'
      ? Number(node['Actual Rows']) * Number(node['Actual Loops'] ?? 1)
      : 0;
  return Math.max(rows, ...Object.values(node).map(largestStep));
}

/**
 * The test database, keeping per project the most rows any step of each lane statement over
 * people_days or people_first_seen handled. EXPLAIN ANALYZE runs the statement once before
 * the lane does; the merge ends the same when run twice.
 */
function rowsByStatement(reads: Map<string, Array<number>>): Db {
  const dialect = new PgDialect();
  return withExecute(async (query, target) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    const projectId = [...reads.keys()].find((id) => params.includes(id));
    if (
      projectId !== undefined &&
      (text.includes('people_days') || text.includes('FROM people_first_seen'))
    ) {
      const plan = await target.execute<{ 'QUERY PLAN': unknown }>(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
      );
      const json = plan.rows[0]['QUERY PLAN'];
      reads.get(projectId)?.push(largestStep(typeof json === 'string' ? JSON.parse(json) : json));
    }
    return target.execute(query);
  });
}

/**
 * Runs `statement` in a transaction of its own that stays open until `release`, so its locks
 * are held meanwhile. PostgreSQL only: PGlite has one connection.
 */
function holdInOtherSession(statement: SQL) {
  let ready!: () => void;
  const holding = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = env.db
    .transaction(async (tx) => {
      await tx.execute(statement);
      ready();
      await released;
      tx.rollback();
    })
    .catch(() => {});
  return {
    ready: holding,
    release: async () => {
      release();
      await done;
    },
  };
}

describe('People lane in the InsightsScheduler alarm', () => {
  it('opens no Postgres on a later alarm in the same hour', async () => {
    const user = await owner();
    await peopleProject(user.id);
    const h = schedulerHarness(env, PAUSED);

    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: false });
    expect(await statsCount()).toBe(1);

    const quiet = await captureQueries(env.db, () => h.tick(HOUR + 7 * MINUTE_MS));
    expect(quiet.queries).toEqual([]);

    // The next hour opens Postgres again.
    const next = await captureQueries(env.db, () => h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS));
    expect(next.queries.some((query) => query.includes('people_stats'))).toBe(true);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR + HOUR_MS, more: false });
  });

  it('builds 50 projects a pass, finishes the rest with more, then merges new days', async () => {
    const user = await owner();
    const ids: Array<string> = [];
    for (let index = 0; index <= PEOPLE_PROJECTS_PER_PASS; index++) {
      ids.push(await peopleProject(user.id));
    }
    const [first] = ids;
    await seedDays(first, [
      ['a1', '2026-12-01'],
      ['a1', '2026-12-10'],
      ['a1', TODAY],
      ['a2', '2026-12-13'],
      ['a2', TODAY],
      ['a3', '2026-12-08'],
    ]);
    const h = schedulerHarness(env, PAUSED);

    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(await statsCount()).toBe(PEOPLE_PROJECTS_PER_PASS);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: true });

    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(await statsCount()).toBe(PEOPLE_PROJECTS_PER_PASS + 1);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: false });
    const quiet = await captureQueries(env.db, () => h.tick(HOUR + 12 * MINUTE_MS));
    expect(quiet.queries).toEqual([]);

    const stats = await statsOf(first);
    // 10:02 UTC is after 01:00, so the first pass also ran the daily part through yesterday.
    expect(stats).toMatchObject({
      generation: 1,
      daily_through: '2026-12-13',
      first_seen_through: TODAY,
    });
    expect(stats?.generated_at).not.toBeNull();
    // One entry per day since People started on 12-01.
    expect(stats?.body.series).toHaveLength(14);
    expect(stats?.body.series[0]).toEqual({
      day: '2026-12-01',
      daily: 1,
      weekly: 1,
      monthly: 1,
      new: 1,
    });
    expect(stats?.body.series.at(-2)).toEqual({
      day: '2026-12-13',
      daily: 1,
      weekly: 3,
      monthly: 3,
      new: 1,
    });
    expect(stats?.body.series.at(-1)).toEqual({
      day: TODAY,
      daily: 2,
      weekly: 3,
      monthly: 3,
      new: 0,
    });
    expect(stats?.body.areas).toEqual({ '7d': [], '30d': [], '90d': [] });
    const firstSeen = await env.db
      .select()
      .from(peopleFirstSeen)
      .where(eq(peopleFirstSeen.project_id, first))
      .orderBy(peopleFirstSeen.actor);
    expect(firstSeen.map((row) => [row.actor, row.first_day, row.last_day])).toEqual([
      [actor('a1'), '2026-12-01', TODAY],
      [actor('a2'), '2026-12-13', TODAY],
      [actor('a3'), '2026-12-08', '2026-12-08'],
    ]);

    // An hour later: a new person today, and the older days keep their counts.
    await seedDays(first, [['a4', TODAY]]);
    await h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS);
    const later = await statsOf(first);
    expect(later?.body.series).toHaveLength(14);
    expect(later?.body.series[0]).toEqual(stats?.body.series[0]);
    expect(later?.body.series.at(-1)).toEqual({
      day: TODAY,
      daily: 3,
      weekly: 4,
      monthly: 4,
      new: 1,
    });
  });

  it('adds areas, new people per week and cohorts on the first pass at or after 01:00 UTC', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id, '2026-11-02T08:00:00Z');
    const six = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    await seedDays(projectId, [
      ...six.map((name): [string, string, Array<string>] => [name, '2026-11-02', ['docs']]),
      ...six.slice(0, 5).map((name): [string, string] => [name, '2026-11-10']),
      ...six.slice(0, 3).map((name): [string, string] => [name, '2026-11-17']),
      ...six
        .slice(0, 5)
        .map((name): [string, string, Array<string>] => [name, '2026-12-08', ['app']]),
      ['q1', '2026-12-01', ['app']],
      ['q2', '2026-12-01', ['app']],
      ['q1', '2026-12-09', ['admin']],
      ['p1', TODAY],
    ]);
    const midnight = Date.UTC(2026, 11, 14);
    const h = schedulerHarness(env, PAUSED);

    // 00:30 UTC: the hourly part only.
    await h.tick(midnight + 30 * MINUTE_MS);
    const before = await statsOf(projectId);
    expect(before).toMatchObject({ daily_through: null });
    expect(before?.body).toMatchObject({ areas: null, newByWeek: [], cohorts: [] });

    // 01:02 UTC: the daily part covers the days through yesterday (Sunday 12-13).
    await h.tick(midnight + HOUR_MS + 2 * MINUTE_MS);
    const after = await statsOf(projectId);
    expect(after?.daily_through).toBe('2026-12-13');
    expect(after?.body.areas).toEqual({
      '7d': [{ area: 'app', people: 5 }],
      '30d': [{ area: 'app', people: 7 }],
      '90d': [
        { area: 'app', people: 7 },
        { area: 'docs', people: 6 },
      ],
    });
    // `admin` has one person: left out and counted.
    expect(after?.body.areasHidden).toEqual({ '7d': 1, '30d': 1, '90d': 1 });
    // Finished ISO weeks since People started; the week of 12-14 is not over.
    expect(after?.body.newByWeek).toEqual([
      { week: '2026-11-02', people: 6 },
      { week: '2026-11-09', people: 0 },
      { week: '2026-11-16', people: 0 },
      { week: '2026-11-23', people: 0 },
      { week: '2026-11-30', people: 2 },
      { week: '2026-12-07', people: 0 },
    ]);
    // Cells under 5 are null; weeks not over yet are left out.
    expect(after?.body.cohorts).toEqual([
      { week: '2026-11-02', people: 6, weeks: [5, null, null, null, 5] },
      { week: '2026-11-30', people: 2, weeks: [null] },
    ]);

    // Later the same day the daily part does not run again.
    const queries = await captureQueries(env.db, () =>
      h.tick(midnight + 2 * HOUR_MS + 2 * MINUTE_MS),
    );
    expect(queries.queries.some((query) => query.includes('unnest(pd.areas)'))).toBe(false);
    expect((await statsOf(projectId))?.body.areas).toEqual(after?.body.areas);
  });

  it('adds a visit that arrives days late to its own day, its first seen and its week', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id);
    await seedDays(projectId, [
      ['a1', '2026-12-02'],
      ['a1', TODAY],
    ]);
    const h = schedulerHarness(env, PAUSED);
    const dayOf = async (day: string) =>
      (await statsOf(projectId))?.body.series.find((entry) => entry.day === day);

    await h.tick(HOUR + 2 * MINUTE_MS);
    expect(await dayOf('2026-12-11')).toEqual({
      day: '2026-12-11',
      daily: 0,
      weekly: 0,
      monthly: 1,
      new: 0,
    });

    // A queued visit of a new person on Friday 12-11 is written 3 days later.
    await seedDays(projectId, [['late', '2026-12-11']]);
    await h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS);
    expect(await dayOf('2026-12-11')).toEqual({
      day: '2026-12-11',
      daily: 1,
      weekly: 1,
      monthly: 2,
      new: 1,
    });
    const [firstSeen] = await env.db
      .select()
      .from(peopleFirstSeen)
      .where(eq(peopleFirstSeen.actor, actor('late')));
    expect(firstSeen).toMatchObject({ first_day: '2026-12-11', last_day: '2026-12-11' });

    // Queued late on 12-09 and delivered at the end of the queue's 4 days, late on 12-13:
    // the first pass to see it runs after midnight, 5 days after its day.
    await seedDays(projectId, [['edge', '2026-12-09']]);
    await h.tick(HOUR + 2 * HOUR_MS + 2 * MINUTE_MS);
    expect((await dayOf('2026-12-09'))?.daily).toBe(1);

    // The next daily part counts both people in the week of 12-07.
    await h.tick(Date.UTC(2026, 11, 15, 1, 2));
    expect((await statsOf(projectId))?.body.newByWeek.at(-1)).toEqual({
      week: '2026-12-07',
      people: 2,
    });
  });

  it('builds a project far behind a week at a time, no more per statement than a current one', async () => {
    const user = await owner();
    // People on for all 120 kept days, never built (the lane did not run), next to a project
    // built yesterday. Both have a regular every day and someone new each day.
    const first = addDays(TODAY, -(PEOPLE_DAYS_KEPT - 1));
    const behind = await peopleProject(user.id, `${first}T00:00:00Z`);
    const current = await peopleProject(user.id, `${first}T00:00:00Z`);
    for (const projectId of [behind, current]) {
      const rows: Array<[string, string]> = [];
      for (let k = 0; k < PEOPLE_DAYS_KEPT; k++) {
        rows.push(['regular', addDays(first, k)], [`new${k}`, addDays(first, k)]);
      }
      await seedDays(projectId, rows);
    }
    const midnight = Date.UTC(2026, 11, 14);
    await env.db.insert(peopleStats).values({
      project_id: current,
      generation: 1,
      body: {},
      generated_at: new Date(midnight - HOUR_MS).toISOString(),
      first_seen_through: addDays(TODAY, -1),
    });
    const reads = new Map<string, Array<number>>([
      [behind, []],
      [current, []],
    ]);
    setTestDb(rowsByStatement(reads));

    // 00:32 UTC: the hourly part only.
    await schedulerHarness(env, PAUSED).tick(midnight + 32 * MINUTE_MS);

    // Catching up takes more statements, none handling more rows than a current project's, so
    // the statement timeout that a current project fits under holds for it too.
    const behindReads = reads.get(behind) ?? [];
    const currentReads = reads.get(current) ?? [];
    expect(currentReads.length).toBeGreaterThan(0);
    expect(Math.max(...behindReads)).toBeLessThanOrEqual(Math.max(...currentReads));
    expect(behindReads.length).toBeGreaterThan(currentReads.length);
    const series = (await statsOf(behind))?.body.series ?? [];
    expect(series).toHaveLength(PEOPLE_DAYS_KEPT);
    expect(series).toEqual(
      series.map((_, k) => ({
        day: addDays(first, k),
        daily: 2,
        weekly: 1 + Math.min(7, k + 1),
        monthly: 1 + Math.min(30, k + 1),
        new: k === 0 ? 2 : 1,
      })),
    );
  });

  it('runs while paused, without Cloudflare credentials and under a 429, with no Analytics Engine call', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id);
    await seedDays(projectId, [['a1', TODAY]]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the People lane must not call Cloudflare');
    });
    const now = HOUR + 2 * MINUTE_MS;
    const harnesses = {
      paused: schedulerHarness(env, PAUSED),
      'no credentials': schedulerHarness(env, { bindings: { CF_API_TOKEN: '' } }),
      'rate limited': schedulerHarness(env, {
        state: { ...backfilledState(), pausedUntil: now + 10 * MINUTE_MS },
      }),
    };
    for (const [name, h] of Object.entries(harnesses)) {
      await env.db.delete(peopleStats);
      await h.tick(now);
      expect((await statsOf(projectId))?.body.series.at(-1), name).toMatchObject({
        day: TODAY,
        daily: 1,
      });
      expect(h.alarm.at, name).not.toBeNull();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('wakes for the next hour while a 429 pauses Insights for longer, with no Analytics Engine call', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id);
    await seedDays(projectId, [['a1', TODAY]]);
    const fake = fakeAnalytics();
    const now = HOUR + 2 * MINUTE_MS;
    const pausedUntil = now + 3 * HOUR_MS;
    const h = schedulerHarness(env, { state: { ...backfilledState(), pausedUntil } });

    await h.tick(now);
    // Not the end of the pause: the first alarm of the next hour.
    expect(h.alarm.at).toBe(HOUR + HOUR_MS + 2 * MINUTE_MS);

    await seedDays(projectId, [['a2', TODAY]]);
    await h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS);
    const stats = await statsOf(projectId);
    expect(Date.parse(stats?.generated_at ?? '')).toBe(HOUR + HOUR_MS + 2 * MINUTE_MS);
    expect(stats?.body.series.at(-1)).toMatchObject({ day: TODAY, daily: 2 });
    expect(h.alarm.at).toBe(HOUR + 2 * HOUR_MS + 2 * MINUTE_MS);
    // Insights stayed paused: no query, and the pause itself is unchanged.
    expect(fake.queries).toEqual([]);
    expect(h.state().pausedUntil).toBe(pausedUntil);

    // A short pause keeps its own alarm.
    const short = schedulerHarness(env, {
      state: { ...backfilledState(), pausedUntil: now + 10 * MINUTE_MS },
    });
    await short.tick(now);
    expect(short.alarm.at).toBe(now + 10 * MINUTE_MS);
  });

  it('a failing lane leaves the tick that already ran and set its alarm', async () => {
    const user = await owner();
    await peopleProject(user.id);
    const fake = fakeAnalytics();
    const h = schedulerHarness(env);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let alarmWhenLaneRan: number | null | undefined;
    setTestDb(
      failingPeopleDb(() => {
        alarmWhenLaneRan ??= h.alarm.at;
      }),
    );

    await expect(h.tick(HOUR + 2 * MINUTE_MS)).resolves.toBeUndefined();

    // The tick read Analytics Engine and armed its next alarm before the lane started.
    expect(fake.queries).toHaveLength(7);
    expect(h.alarm.at).toBe(HOUR + 7 * MINUTE_MS);
    expect(alarmWhenLaneRan).toBe(HOUR + 7 * MINUTE_MS);
    expect(errors).toHaveBeenCalledWith('[people] lane failed', { code: '57P01' });
    // The pass did not finish, so the next alarm tries again.
    expect(h.storage.has('insights:people')).toBe(false);
  });

  it('a failing tick still runs the lane', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id);
    const h = schedulerHarness(env);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // A failed capacity read is caught (the tick retries in 30 s), so fail the state read.
    const scheduler = h.scheduler as unknown as { state(): Promise<unknown> };
    vi.spyOn(scheduler, 'state').mockRejectedValue(new Error('storage down'));

    await expect(h.tick(HOUR + 2 * MINUTE_MS)).rejects.toThrow('storage down');
    expect(await statsOf(projectId)).toBeDefined();
  });

  it('stops at its 20 s budget and goes on at the next alarm', async () => {
    const user = await owner();
    for (let index = 0; index < 3; index++) {
      await peopleProject(user.id);
    }
    const h = schedulerHarness(env, PAUSED);
    // Each stats write takes 15 s of the faked clock, so a pass starts only 2 projects.
    setTestDb(
      beforeEachStatsWrite(async () => {
        vi.advanceTimersByTime(15_000);
      }),
    );

    await h.tick(HOUR + 2 * MINUTE_MS, true);
    expect(await statsCount()).toBe(2);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: true });

    await h.tick(HOUR + 7 * MINUTE_MS, true);
    expect(await statsCount()).toBe(3);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: false });
  });

  it('takes the oldest stats first, so a backlog that outlasts the hour reaches every project', async () => {
    const user = await owner();
    const ids: Array<string> = [];
    for (let index = 0; index <= PEOPLE_PROJECTS_PER_PASS; index++) {
      ids.push(await peopleProject(user.id));
    }
    const h = schedulerHarness(env, PAUSED);
    await h.tick(HOUR + 2 * MINUTE_MS);
    const left: Array<string> = [];
    for (const id of ids) {
      if (!(await statsOf(id))) {
        left.push(id);
      }
    }
    expect(left).toHaveLength(1);

    // The hour ends before the next pass, so every project is due again.
    await h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS);
    expect(await statsOf(left[0])).toBeDefined();
  });

  it('a project that fails slowly waits for the next hour and does not hold up the rest', async () => {
    const user = await owner();
    const ids: Array<string> = [];
    for (let index = 0; index < 4; index++) {
      ids.push(await peopleProject(user.id));
    }
    // With no stats yet, the lowest ID comes first.
    const [failing, ...rest] = [...ids].sort();
    const h = schedulerHarness(env, PAUSED);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    setTestDb(
      slowFailingProjectDb(failing, () => {
        attempts++;
      }),
    );

    // Its build fails after the budget is used up, so the first pass builds nothing else.
    await h.tick(HOUR + 2 * MINUTE_MS, true);
    expect(attempts).toBe(1);
    expect(await statsCount()).toBe(0);
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: true, failed: [failing] });
    expect(errors).toHaveBeenCalledWith('[people] stats build failed', {
      project: failing,
      code: '57014',
    });

    // The next alarm skips it and builds the rest.
    await h.tick(HOUR + 7 * MINUTE_MS, true);
    expect(attempts).toBe(1);
    expect(await statsCount()).toBe(3);
    expect(h.storage.get('insights:people')).toEqual({
      hour: HOUR,
      more: false,
      failed: [failing],
    });

    // The next hour tries it once more, and the rest are still built.
    await h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS, true);
    await h.tick(HOUR + HOUR_MS + 7 * MINUTE_MS, true);
    expect(attempts).toBe(2);
    for (const id of rest) {
      const stats = await statsOf(id);
      expect(Date.parse(stats?.generated_at ?? '')).toBeGreaterThanOrEqual(HOUR + HOUR_MS);
    }
  });

  it('leaves a project whose build the runtime killed for the next hour, and builds the rest', async () => {
    const user = await owner();
    const ids: Array<string> = [];
    for (let index = 0; index < 3; index++) {
      ids.push(await peopleProject(user.id));
    }
    // With no stats yet, the lowest ID comes first.
    const [stuck, ...rest] = [...ids].sort();
    const h = schedulerHarness(env, PAUSED);
    let started!: () => void;
    const building = new Promise<void>((resolve) => {
      started = resolve;
    });
    setTestDb(stuckProjectDb(stuck, () => started()));

    // This alarm never ends: the runtime kills it during the build of `stuck`.
    void h.tick(HOUR + 2 * MINUTE_MS);
    await building;
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: true, failed: [stuck] });

    // The next alarm goes on without it.
    setTestDb(env.db);
    await h.tick(HOUR + 7 * MINUTE_MS);
    expect(await statsOf(stuck)).toBeUndefined();
    for (const id of rest) {
      expect(await statsOf(id)).toBeDefined();
    }
    expect(h.storage.get('insights:people')).toEqual({ hour: HOUR, more: false, failed: [stuck] });

    // The next hour builds it.
    await h.tick(HOUR + HOUR_MS + 2 * MINUTE_MS);
    expect(await statsOf(stuck)).toBeDefined();
  });

  // Lock and statement timeouts need PostgreSQL: PGlite has one connection and no timers.
  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'gives up on a build that waits for a lock, and builds the rest',
    async () => {
      const user = await owner();
      const ids: Array<string> = [];
      for (let index = 0; index < 3; index++) {
        ids.push(await peopleProject(user.id));
      }
      const [blocked, ...rest] = [...ids].sort();
      await seedDays(blocked, [['a1', TODAY]]);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      // Another session holds the project row and does not finish, so the build waits.
      const hold = holdInOtherSession(
        sql`SELECT id FROM projects WHERE id = ${blocked} FOR UPDATE`,
      );
      const h = schedulerHarness(env, PAUSED);
      try {
        await hold.ready;
        await h.tick(HOUR + 2 * MINUTE_MS);
      } finally {
        await hold.release();
      }

      expect(errors).toHaveBeenCalledWith('[people] stats build failed', {
        project: blocked,
        code: '55P03',
      });
      expect(h.storage.get('insights:people')).toEqual({
        hour: HOUR,
        more: false,
        failed: [blocked],
      });
      for (const id of rest) {
        expect(await statsOf(id)).toBeDefined();
      }
    },
    20_000,
  );

  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'gives up on the due projects query when it waits for a lock, and tries again next alarm',
    async () => {
      const user = await owner();
      const projectId = await peopleProject(user.id);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      // A migration holds people_stats and does not finish.
      const hold = holdInOtherSession(sql`LOCK TABLE people_stats IN ACCESS EXCLUSIVE MODE`);
      const h = schedulerHarness(env, PAUSED);
      try {
        await hold.ready;
        await h.tick(HOUR + 2 * MINUTE_MS);
      } finally {
        await hold.release();
      }

      expect(errors).toHaveBeenCalledWith('[people] lane failed', { code: '55P03' });
      expect(h.storage.has('insights:people')).toBe(false);
      await h.tick(HOUR + 7 * MINUTE_MS);
      expect(await statsOf(projectId)).toBeDefined();
    },
    20_000,
  );

  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'reads actives and new people, and cohorts and their returns, from one snapshot',
    async () => {
      const user = await owner();
      const projectId = await peopleProject(user.id, '2026-11-30T08:00:00Z');
      const six = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
      // Six new people on Monday 11-30, and all six back the next week.
      await seedDays(projectId, [
        ...six.map((name): [string, string] => [name, '2026-11-30']),
        ...six.map((name): [string, string] => [name, '2026-12-07']),
      ]);
      // An erase commits after the first read of each pair and before the second: p6 between
      // actives and new people, p5 between cohort sizes and returns.
      const dialect = new PgDialect();
      const pairOf = (text: string) =>
        text.includes('AS monthly') || text.includes('GROUP BY first_day')
          ? 'counts'
          : text.includes('weeks_after') || text.includes('AS week, count(*)')
            ? 'cohorts'
            : null;
      const erasedFor = { counts: 'p6', cohorts: 'p5' } as const;
      const erases = new Map<'counts' | 'cohorts', Promise<void>>();
      setTestDb(
        withExecute(async (query, target) => {
          const pair = pairOf(dialect.sqlToQuery(query).sql);
          if (pair === null) {
            return target.execute(query);
          }
          const erase = erases.get(pair);
          if (erase) {
            await erase;
            return target.execute(query);
          }
          let done!: () => void;
          erases.set(
            pair,
            new Promise<void>((resolve) => {
              done = resolve;
            }),
          );
          const result = await target.execute(query);
          const gone = actor(erasedFor[pair]);
          await env.db.delete(peopleDays).where(eq(peopleDays.actor, gone));
          await env.db.delete(peopleFirstSeen).where(eq(peopleFirstSeen.actor, gone));
          done();
          return result;
        }),
      );

      await schedulerHarness(env, PAUSED).tick(HOUR + 2 * MINUTE_MS);

      expect([...erases.keys()].sort()).toEqual(['cohorts', 'counts']);
      const body = (await statsOf(projectId))?.body;
      const monday = body?.series.find((entry) => entry.day === '2026-11-30');
      expect(monday?.new).toBe(monday?.daily);
      const [cohort] = body?.cohorts ?? [];
      expect(cohort?.week).toBe('2026-11-30');
      expect(cohort?.weeks[0]).toBe(cohort?.people);
    },
    20_000,
  );

  it('leaves no stats row when People is turned off during a pass', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id);
    await seedDays(projectId, [['a1', TODAY]]);
    const h = schedulerHarness(env, PAUSED);
    setTestDb(
      afterFirstRead(async () => {
        const response = await app.fetch(
          new Request(`http://localhost/projects/${projectId}/analytics/people`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
          }),
          env,
        );
        expect(response.status).toBe(200);
      }),
    );

    await h.tick(HOUR + 2 * MINUTE_MS);

    expect(await statsCount()).toBe(0);
    const [project] = await env.db.select().from(projects).where(eq(projects.id, projectId));
    expect(project.people_enabled).toBe(false);
  });

  it('reads new people per day and per week through the first-day index', async () => {
    const user = await owner();
    const projectId = await peopleProject(user.id, '2026-11-02T08:00:00Z');
    await seedDays(projectId, [
      ['p1', '2026-11-02'],
      ['p2', '2026-11-10'],
      ['p3', TODAY],
    ]);
    // A year of people who first came before these weeks, so the plan reflects a project
    // whose first-seen rows mostly fall outside the range the lane reads.
    await env.db.execute(sql`
      INSERT INTO people_first_seen (project_id, generation, actor, first_day, last_day)
      SELECT ${projectId}, 1, lpad(n::text, 22, 'x'), date '2025-11-01' + n % 360,
        date '2026-12-01'
      FROM generate_series(1, 3000) AS n`);
    await env.db.execute(sql`ANALYZE people_first_seen`);
    const plans: Array<string> = [];
    setTestDb(firstDayPlans(plans));

    await schedulerHarness(env, PAUSED).tick(HOUR + 2 * MINUTE_MS);

    // New people per day, a statement for each 7 of the 43 days since 11-02, then the cohort
    // sizes and the cohort members.
    expect(plans).toHaveLength(7 + 2);
    for (const plan of plans) {
      expect(plan).toContain('idx_people_first_seen_project_first_day');
    }
    expect((await statsOf(projectId))?.body.newByWeek.length).toBeGreaterThan(0);
  });

  it('does nothing under minimal runtime logs', async () => {
    const user = await owner();
    await peopleProject(user.id);
    const h = schedulerHarness(env, {
      capacity: { paused: true },
      bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' },
    });
    // Minimal mode's own cleanup runs first; the lane adds no people query.
    const { queries } = await captureQueries(env.db, () => h.tick(HOUR + 2 * MINUTE_MS));
    expect(queries.some((query) => query.includes('people_'))).toBe(false);
    expect(await statsCount()).toBe(0);
    expect(h.storage.has('insights:people')).toBe(false);
  });
});
