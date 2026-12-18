// Erase one person (design doc 0108): POST /operator/v1/people/erase makes the person's
// actor again for every project and generation and deletes their rows by primary key.
import { inspect } from 'node:util';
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
import { buildPeopleStats } from '../../src/analytics/people/stats.ts';
import type { DuePeopleProject } from '../../src/analytics/people/stats.ts';
import type { ApiEnv } from '../../src/env.ts';
import { app } from '../../src/index.ts';
import {
  PEOPLE_ROOT_KV_KEY,
  ensurePeopleRoot,
  peopleActor,
  peopleProjectKey,
} from '../../src/people-actor.ts';
import {
  operatorEvents,
  peopleDays,
  peopleFirstSeen,
  peopleStats,
  projects,
} from '../../src/schema.ts';
import { ensureUsageSigningKey, signUsageEvent } from '../../src/usage-auth.ts';
import { processUsageEventBatch } from '../../src/usage-queue.ts';
import {
  clearTables,
  createOperatorToken,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let token: string;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  const admin = await createTestUser(env.db, 'people-admin', 'github', undefined, 'free', 'admin');
  token = await createOperatorToken(env.db, admin);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const SUB = 'a1b2c3d4-0000-4000-8000-access-user';
const OTHER = 'f9e8d7c6-0000-4000-8000-someone-else';
const DAY = '2026-12-14';
const NOW = Date.UTC(2026, 11, 14, 10, 2);

function erase(body: unknown) {
  return app.fetch(
    new Request('http://localhost/operator/v1/people/erase', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  );
}

/** The People switch, through its route, as the project owner `jwt`. */
async function switchPeople(projectId: string, jwt: string, enabled: boolean) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${projectId}/analytics/people`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }),
    env,
  );
  expect(response.status).toBe(200);
}

/** The actor dispatch makes for `sub` in this project and generation. */
async function actorOf(projectId: string, generation: number, sub: string): Promise<string> {
  const root = await ensurePeopleRoot(env.ROUTING, env.JWT_SECRET);
  return peopleActor(await peopleProjectKey(root, projectId, generation), sub);
}

/** Rows for SUB and OTHER in every generation up to `generations`. */
async function seed(projectId: string, generations: number) {
  await env.db
    .update(projects)
    .set({ people_enabled: true, people_generation: generations })
    .where(eq(projects.id, projectId));
  for (let generation = 1; generation <= generations; generation++) {
    for (const sub of [SUB, OTHER]) {
      const actor = await actorOf(projectId, generation, sub);
      await env.db.insert(peopleDays).values([
        { project_id: projectId, generation, actor, day: '2026-12-13', areas: ['docs'] },
        { project_id: projectId, generation, actor, day: '2026-12-14' },
      ]);
      await env.db.insert(peopleFirstSeen).values({
        project_id: projectId,
        generation,
        actor,
        first_day: '2026-12-13',
        last_day: '2026-12-14',
      });
    }
  }
  await env.db.insert(peopleStats).values({ project_id: projectId, generation: generations });
}

async function rowCounts() {
  const result = await env.db.execute<{ days: number; first_seen: number; stats: number }>(sql`
    SELECT (SELECT count(*) FROM people_days)::int AS days,
      (SELECT count(*) FROM people_first_seen)::int AS first_seen,
      (SELECT count(*) FROM people_stats)::int AS stats`);
  return result.rows[0];
}

/** A project with People on at generation 1 and one day row of SUB, not merged yet. */
async function dayOfSub(): Promise<DuePeopleProject> {
  const owner = await createTestUser(env.db, `people-owner-${crypto.randomUUID()}`);
  const project = await createTestProject(env.db, owner.id);
  await env.db
    .update(projects)
    .set({ people_enabled: true, people_generation: 1 })
    .where(eq(projects.id, project.id));
  await env.db.insert(peopleDays).values({
    project_id: project.id,
    generation: 1,
    actor: await actorOf(project.id, 1, SUB),
    day: DAY,
  });
  return {
    id: project.id,
    generation: 1,
    sinceMs: null,
    statsGeneration: null,
    dailyThrough: null,
    firstSeenThrough: null,
  };
}

async function personRows(projectId: string) {
  const result = await env.db.execute<{ days: number; first_seen: number }>(sql`
    SELECT (SELECT count(*) FROM people_days WHERE project_id = ${projectId})::int AS days,
      (SELECT count(*) FROM people_first_seen WHERE project_id = ${projectId})::int AS first_seen`);
  return result.rows[0];
}

/** Sessions other than this one that wait for a lock. */
async function lockWaiters(): Promise<number> {
  const result = await env.db.execute<{ waiters: number }>(sql`
    SELECT count(*)::int AS waiters FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
  return Number(result.rows[0]?.waiters ?? 0);
}

async function waitUntil(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await ready())) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

/** The erase cutoffs, by project and generation. */
async function cutoffs() {
  const result = await env.db.execute<{
    project_id: string;
    generation: number;
    actor: string;
    erased_ms: number;
  }>(sql`
    SELECT project_id, generation, actor,
      (extract(epoch from erased_at) * 1000)::float8 AS erased_ms
    FROM people_erased`);
  return result.rows
    .map((row) => ({
      ...row,
      generation: Number(row.generation),
      erased_ms: Number(row.erased_ms),
    }))
    .sort((x, y) =>
      x.project_id < y.project_id
        ? -1
        : x.project_id > y.project_id
          ? 1
          : x.generation - y.generation,
    );
}

/** Runs the usage consumer on one signed dispatch message per visit, queued at `at`. */
async function deliver(
  visits: ReadonlyArray<{ projectId: string; actor: string; generation: number; at: number }>,
) {
  const key = await ensureUsageSigningKey(env.ROUTING, env.JWT_SECRET);
  const messages = await Promise.all(
    visits.map(async (visit, index) => ({
      id: `message-${index}`,
      body: await signUsageEvent(key, 'dispatch', `event-${index}`, {
        projectId: visit.projectId,
        userId: 'producer-hint',
        slug: 'producer-hint',
        requests: 1,
        responseBytes: 100,
        actor: visit.actor,
        peopleGeneration: visit.generation,
      }),
      timestamp: new Date(visit.at),
      ack: () => {},
      retry: () => {},
    })),
  );
  const counter = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => Response.json({ totalRequests: 1, suspended: false }) }),
  };
  await processUsageEventBatch(
    {
      queue: 'void-usage-events',
      messages,
      retryAll: () => {},
      ackAll: () => {},
    } as unknown as MessageBatch<unknown>,
    { ...env, USAGE_COUNTER: counter } as unknown as ApiEnv['Bindings'],
  );
}

async function dayActors(projectId: string): Promise<Array<string>> {
  const rows = await env.db
    .select({ actor: peopleDays.actor })
    .from(peopleDays)
    .where(eq(peopleDays.project_id, projectId));
  return rows.map((row) => row.actor).sort();
}

async function projectsOf(owner: string) {
  const a = await createTestProject(env.db, owner);
  const b = await createTestProject(env.db, owner);
  // Never turned on: no generation to search.
  await createTestProject(env.db, owner);
  await seed(a.id, 2);
  await seed(b.id, 1);
  return { a: a.id, b: b.id };
}

describe('POST /operator/v1/people/erase', () => {
  it('counts on a dry run without deleting or auditing, then erases every project and generation', async () => {
    const owner = await createTestUser(env.db, 'people-owner');
    const { a, b } = await projectsOf(owner.id);
    // 3 generations in all, 2 people each: 2 day rows and 1 first-seen row per person.
    expect(await rowCounts()).toEqual({ days: 12, first_seen: 6, stats: 2 });

    const dry = await erase({ sub: SUB, dryRun: true });
    expect(dry.status).toBe(200);
    expect(await dry.json()).toEqual({
      dryRun: true,
      action: 'people.erase',
      target: { project: 'all' },
      projects: 2,
      rows: 9,
    });
    expect(await rowCounts()).toEqual({ days: 12, first_seen: 6, stats: 2 });
    expect(await env.db.select().from(operatorEvents)).toEqual([]);
    expect(await cutoffs()).toEqual([]);

    const res = await erase({ sub: SUB });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: 2, rows: 9 });
    // The other person's rows and the totals stay.
    expect(await rowCounts()).toEqual({ days: 6, first_seen: 3, stats: 2 });
    const left = await env.db.select({ actor: peopleDays.actor }).from(peopleDays);
    const others = new Set([
      await actorOf(a, 1, OTHER),
      await actorOf(a, 2, OTHER),
      await actorOf(b, 1, OTHER),
    ]);
    expect(left.every((row) => others.has(row.actor))).toBe(true);
    // One cutoff per project, in the generation that can still take rows.
    expect((await cutoffs()).map(({ erased_ms: _, ...key }) => key)).toEqual(
      [
        { project_id: a, generation: 2, actor: await actorOf(a, 2, SUB) },
        { project_id: b, generation: 1, actor: await actorOf(b, 1, SUB) },
      ].sort((x, y) => (x.project_id < y.project_id ? -1 : 1)),
    );

    const events = await env.db.select().from(operatorEvents);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'people/erase',
      target: JSON.stringify({ project: 'all' }),
      status: 'success',
    });
    expect(JSON.stringify(events)).not.toContain(SUB);
  });

  it('erases in one project only when project is given, and audits that project', async () => {
    const owner = await createTestUser(env.db, 'people-owner');
    const { a, b } = await projectsOf(owner.id);

    const res = await erase({ sub: SUB, project: b });

    expect(await res.json()).toEqual({ projects: 1, rows: 3 });
    const kept = await env.db
      .select({ actor: peopleDays.actor })
      .from(peopleDays)
      .where(eq(peopleDays.project_id, a));
    expect(kept).toHaveLength(8);
    const [event] = await env.db.select().from(operatorEvents);
    expect(event.target).toBe(JSON.stringify({ project: b }));
  });

  it('refuses a bad sub or project and answers 404 for an unknown project', async () => {
    for (const sub of ['', 'has space', 'x'.repeat(321), 42]) {
      const res = await erase({ sub, dryRun: true });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_argument' });
    }
    expect((await erase({ sub: SUB, project: 'not-a-project', dryRun: true })).status).toBe(400);
    const missing = await erase({ sub: SUB, project: 'proj_zzzzzzzzzzzz', dryRun: true });
    expect(missing.status).toBe(404);
  });

  it('answers 503, changes nothing and logs no actor when the delete fails, and a second run erases it all', async () => {
    const owner = await createTestUser(env.db, 'people-owner');
    const { a, b } = await projectsOf(owner.id);
    const actors = [await actorOf(a, 1, SUB), await actorOf(a, 2, SUB), await actorOf(b, 1, SUB)];
    // A statement timeout on the second table, after the day rows are gone.
    await env.db.execute(sql`CREATE FUNCTION fail_people_erase() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'statement timeout' USING ERRCODE = '57014'; END
      $$ LANGUAGE plpgsql`);
    await env.db.execute(sql`CREATE TRIGGER fail_people_erase BEFORE DELETE ON people_first_seen
      FOR EACH ROW EXECUTE FUNCTION fail_people_erase()`);
    const logged: Array<unknown> = [];
    for (const level of ['error', 'warn', 'log', 'info'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: Array<unknown>) => {
        logged.push(...args);
      });
    }
    let res: Response;
    try {
      res = await erase({ sub: SUB });
    } finally {
      await env.db.execute(sql`DROP TRIGGER fail_people_erase ON people_first_seen`);
      await env.db.execute(sql`DROP FUNCTION fail_people_erase()`);
    }

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'people_erase_failed',
      message: 'The erase could not finish. Run it again.',
    });
    expect(logged).toContainEqual({ code: '57014' });
    const text = logged.map((value) => inspect(value, { depth: 8 })).join('\n');
    for (const value of actors) {
      expect(text).not.toContain(value);
    }
    expect(text).not.toContain(SUB);
    // One transaction: the day rows deleted before the failure are back.
    expect(await rowCounts()).toEqual({ days: 12, first_seen: 6, stats: 2 });

    const again = await erase({ sub: SUB });
    expect(await again.json()).toEqual({ projects: 2, rows: 9 });
    expect(await rowCounts()).toEqual({ days: 6, first_seen: 3, stats: 2 });
  });

  it('drops a visit queued before the erase that arrives after it, and counts later visits', async () => {
    const project = await dayOfSub();
    const sub = await actorOf(project.id, 1, SUB);
    const other = await actorOf(project.id, 1, OTHER);
    const before = Date.now();
    expect(await (await erase({ sub: SUB, project: project.id })).json()).toEqual({
      projects: 1,
      rows: 1,
    });
    const [cutoff] = await cutoffs();
    expect(cutoff).toMatchObject({ project_id: project.id, generation: 1, actor: sub });
    expect(cutoff.erased_ms).toBeGreaterThanOrEqual(before);

    // Messages dispatch queued before the erase finished, delivered after it.
    await deliver([
      { projectId: project.id, actor: sub, generation: 1, at: before - 60_000 },
      { projectId: project.id, actor: sub, generation: 1, at: cutoff.erased_ms },
      { projectId: project.id, actor: other, generation: 1, at: before - 60_000 },
    ]);
    expect(await dayActors(project.id)).toEqual([other]);

    // A visit after the erase counts again.
    await deliver([{ projectId: project.id, actor: sub, generation: 1, at: cutoff.erased_ms + 1 }]);
    expect(await dayActors(project.id)).toEqual([other, sub].sort());
  });

  it('drops a visit the queue stamped up to a minute after the erase, as its clock can run ahead', async () => {
    const project = await dayOfSub();
    const sub = await actorOf(project.id, 1, SUB);
    const before = Date.now();
    await erase({ sub: SUB, project: project.id });
    const after = Date.now();

    // Sent before the erase, stamped 30 s later by a queue clock that runs ahead.
    await deliver([{ projectId: project.id, actor: sub, generation: 1, at: after + 30_000 }]);
    expect(await dayActors(project.id)).toEqual([]);
    const [cutoff] = await cutoffs();
    expect(cutoff.erased_ms).toBeGreaterThanOrEqual(before + 60_000);
    await deliver([{ projectId: project.id, actor: sub, generation: 1, at: cutoff.erased_ms + 1 }]);
    expect(await dayActors(project.id)).toEqual([sub]);
  });

  it('covers the generation an owner starts by turning People off and on while the erase begins', async () => {
    const owner = await createTestUser(env.db, `people-owner-${crypto.randomUUID()}`);
    const project = await createTestProject(env.db, owner.id);
    await seed(project.id, 1);
    const sub2 = await actorOf(project.id, 2, SUB);
    // The erase reads the people root; the owner switches off and on just then, and the
    // person visits again in the new generation.
    const get = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
    let switched = false;
    vi.spyOn(env.ROUTING, 'get').mockImplementation((async (key: string) => {
      if (key === PEOPLE_ROOT_KV_KEY && !switched) {
        switched = true;
        await switchPeople(project.id, owner.jwt, false);
        await switchPeople(project.id, owner.jwt, true);
        await env.db
          .insert(peopleDays)
          .values({ project_id: project.id, generation: 2, actor: sub2, day: DAY });
      }
      return get(key);
    }) as typeof env.ROUTING.get);

    const res = await erase({ sub: SUB, project: project.id });

    expect(switched).toBe(true);
    // 2 day rows and 1 first-seen row in generation 1, 1 day row in generation 2.
    expect(await res.json()).toEqual({ projects: 1, rows: 4 });
    expect(await dayActors(project.id)).not.toContain(sub2);
    expect((await cutoffs()).map(({ erased_ms: _, ...key }) => key)).toEqual([
      { project_id: project.id, generation: 2, actor: sub2 },
    ]);
  });

  it('answers 503 when the people root cannot be read', async () => {
    vi.spyOn(env.ROUTING, 'get').mockRejectedValue(new Error('KV GET failed: 500'));
    const res = await erase({ sub: SUB, dryRun: true });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'people_root_unavailable' });
  });

  it('erases across more projects than one transaction could hold a lock for each', async () => {
    const owner = await createTestUser(env.db, 'people-owner');
    // PostgreSQL's default lock table (64 per connection slot) holds about 15,000 locks.
    await env.db.execute(sql`
      INSERT INTO projects (id, user_id, slug, people_enabled, people_generation)
      SELECT 'proj_many' || lpad(n::text, 7, '0'), ${owner.id}, 'people-many-' || n, true, 1
      FROM generate_series(1, 20000) AS n`);
    const project = 'proj_many0012345';
    await env.db.insert(peopleDays).values({
      project_id: project,
      generation: 1,
      actor: await actorOf(project, 1, SUB),
      day: DAY,
    });

    const res = await erase({ sub: SUB });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: 1, rows: 1 });
    expect(await personRows(project)).toEqual({ days: 0, first_seen: 0 });
  }, 60_000);

  it('leaves no first-seen row whether the lane merges before or after an erase', async () => {
    const mergedFirst = await dayOfSub();
    await buildPeopleStats(env.db, mergedFirst, NOW);
    expect(await personRows(mergedFirst.id)).toEqual({ days: 1, first_seen: 1 });
    expect(await (await erase({ sub: SUB, project: mergedFirst.id })).json()).toEqual({
      projects: 1,
      rows: 2,
    });
    expect(await personRows(mergedFirst.id)).toEqual({ days: 0, first_seen: 0 });

    const erasedFirst = await dayOfSub();
    await erase({ sub: SUB, project: erasedFirst.id });
    await buildPeopleStats(env.db, erasedFirst, NOW);
    expect(await personRows(erasedFirst.id)).toEqual({ days: 0, first_seen: 0 });
  });

  // PGlite has one connection, so the overlap needs PostgreSQL (the CI concurrency job).
  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'leaves no first-seen row when an erase runs while the lane merges',
    async () => {
      const project = await dayOfSub();
      const actor = await actorOf(project.id, 1, SUB);
      // Another session holds an uncommitted first-seen row with the same key, so the
      // merge stops after it has read the day row, until that session rolls back.
      let held!: () => void;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocker = env.db
        .transaction(async (tx) => {
          await tx.insert(peopleFirstSeen).values({
            project_id: project.id,
            generation: 1,
            actor,
            first_day: DAY,
            last_day: DAY,
          });
          held();
          await released;
          tx.rollback();
        })
        .catch(() => {});
      let merge: Promise<boolean> | undefined;
      let erasing: Promise<Response> | undefined;
      try {
        await holding;
        merge = buildPeopleStats(env.db, project, NOW);
        await waitUntil(async () => (await lockWaiters()) >= 1);
        let erased = false;
        erasing = Promise.resolve(erase({ sub: SUB, project: project.id })).finally(() => {
          erased = true;
        });
        // Without the lock the erase finishes here; with it, it waits for the merge.
        await waitUntil(async () => erased || (await lockWaiters()) >= 2);
        release();
        await blocker;
        await merge;
        const res = await erasing;
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ projects: 1, rows: 2 });
        expect(await personRows(project.id)).toEqual({ days: 0, first_seen: 0 });
      } finally {
        release();
        await Promise.allSettled([blocker, merge, erasing]);
      }
    },
    15_000,
  );

  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'removes a visit whose write was under way when the erase started',
    async () => {
      const project = await dayOfSub();
      await env.db.delete(peopleDays).where(eq(peopleDays.project_id, project.id));
      const actor = await actorOf(project.id, 1, SUB);
      const at = Date.now() - 60_000;
      // Another session holds an uncommitted day row with the same key, so the consumer's
      // upsert stops after it has read the erase cutoffs, until that session rolls back.
      let held!: () => void;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocker = env.db
        .transaction(async (tx) => {
          await tx.insert(peopleDays).values({
            project_id: project.id,
            generation: 1,
            actor,
            day: new Date(at).toISOString().slice(0, 10),
          });
          held();
          await released;
          tx.rollback();
        })
        .catch(() => {});
      let writing: Promise<void> | undefined;
      let erasing: Promise<Response> | undefined;
      try {
        await holding;
        writing = deliver([{ projectId: project.id, actor, generation: 1, at }]);
        await waitUntil(async () => (await lockWaiters()) >= 1);
        let erased = false;
        erasing = Promise.resolve(erase({ sub: SUB, project: project.id })).finally(() => {
          erased = true;
        });
        // Without the lock the erase finishes here; with it, it waits for the write.
        await waitUntil(async () => erased || (await lockWaiters()) >= 2);
        release();
        await blocker;
        await writing;
        const res = await erasing;
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ projects: 1, rows: 1 });
        expect(await dayActors(project.id)).toEqual([]);
      } finally {
        release();
        await Promise.allSettled([blocker, writing, erasing]);
      }
    },
    15_000,
  );

  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL)).each([
    { scope: 'its project', everyProject: false },
    { scope: 'every project', everyProject: true },
  ])(
    'makes a switch off and on wait for an erase of $scope that is under way',
    async ({ everyProject }) => {
      const owner = await createTestUser(env.db, `people-owner-${crypto.randomUUID()}`);
      const project = await createTestProject(env.db, owner.id);
      await seed(project.id, 1);
      const actor = await actorOf(project.id, 1, SUB);
      // Another session holds SUB's day row, so the erase stops in its delete, after it
      // has taken its keys and read the generation, until that session rolls back.
      let held!: () => void;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocker = env.db
        .transaction(async (tx) => {
          await tx.execute(sql`
            SELECT 1 FROM people_days
            WHERE project_id = ${project.id} AND generation = 1 AND actor = ${actor}
            FOR UPDATE`);
          held();
          await released;
          tx.rollback();
        })
        .catch(() => {});
      let erasing: Promise<Response> | undefined;
      let switching: Promise<void> | undefined;
      try {
        await holding;
        erasing = Promise.resolve(
          erase(everyProject ? { sub: SUB } : { sub: SUB, project: project.id }),
        );
        await waitUntil(async () => (await lockWaiters()) >= 1);
        let switched = false;
        switching = (async () => {
          await switchPeople(project.id, owner.jwt, false);
          await switchPeople(project.id, owner.jwt, true);
        })().finally(() => {
          switched = true;
        });
        // Without the shared key the switch finishes here; with it, it waits for the erase.
        await waitUntil(async () => switched || (await lockWaiters()) >= 2);
        release();
        await blocker;
        const res = await erasing;
        await switching;
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ projects: 1, rows: 3 });
        // The erase committed first, so its cutoff is in the generation it read.
        expect((await cutoffs()).map(({ erased_ms: _, ...key }) => key)).toEqual([
          { project_id: project.id, generation: 1, actor },
        ]);
        const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
        expect(row).toMatchObject({ people_enabled: true, people_generation: 2 });
      } finally {
        release();
        await Promise.allSettled([blocker, erasing, switching]);
      }
    },
    15_000,
  );
});
