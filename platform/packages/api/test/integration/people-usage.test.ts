// People analytics, the usage consumer half (design doc 0108): the queue handler
// bills a dispatch message unchanged, strips its People fields before the usage
// counter, and writes one `people_days` row per person and UTC day after billing.
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import { PEOPLE_WRITE_DEADLINE_MS } from '../../src/analytics/people/record.ts';
import type { ApiEnv } from '../../src/env.ts';
import { peopleActor, peopleProjectKey } from '../../src/people-actor.ts';
import { projects } from '../../src/schema.ts';
import { ensureUsageSigningKey, signUsageEvent } from '../../src/usage-auth.ts';
import type { UsageEventSource } from '../../src/usage-auth.ts';
import { processUsageEventBatch } from '../../src/usage-queue.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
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
  vi.restoreAllMocks();
});

const AT = Date.UTC(2026, 11, 15, 9, 30);
const DAY = '2026-12-15';
const NEXT_AT = Date.UTC(2026, 11, 16, 0, 0, 1);
const NEXT_DAY = '2026-12-16';

async function actorOf(projectId: string, generation: number, sub: string): Promise<string> {
  return peopleActor(await peopleProjectKey('people-root-for-usage', projectId, generation), sub);
}

/** An owner and a project with People on at `generation`. */
async function peopleProject(
  options: { enabled?: boolean; generation?: number; slug?: string } = {},
) {
  const owner = await createTestUser(env.db, `people-owner-${options.slug ?? 'app'}`);
  const project = await createTestProject(env.db, owner.id, options.slug ?? 'people-app');
  const generation = options.generation ?? 2;
  await env.db
    .update(projects)
    .set({
      people_enabled: options.enabled ?? true,
      people_generation: generation,
      people_since: new Date(AT).toISOString(),
    })
    .where(sql`id = ${project.id}`);
  return { owner, project, generation };
}

type Message = {
  projectId: string;
  people?: Record<string, unknown>;
  at?: number;
  source?: UsageEventSource;
};

/** A queue batch of signed messages that records what the handler did with each. */
async function batchOf(messages: ReadonlyArray<Message>) {
  const key = await ensureUsageSigningKey(env.ROUTING, env.JWT_SECRET);
  const signed = await Promise.all(
    messages.map(async (message, index) => ({
      id: `message-${index}`,
      body: await signUsageEvent(key, message.source ?? 'dispatch', `event-${index}`, {
        projectId: message.projectId,
        userId: 'producer-hint',
        slug: 'producer-hint',
        requests: 1,
        responseBytes: 100,
        ...message.people,
      }),
      timestamp: new Date(message.at ?? AT),
      ack: vi.fn(),
      retry: vi.fn(),
    })),
  );
  return {
    queue: 'void-usage-events',
    messages: signed,
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  };
}

function expectAllAcked(batch: Awaited<ReturnType<typeof batchOf>>) {
  expect(batch.retryAll).not.toHaveBeenCalled();
  for (const message of batch.messages) {
    expect(message.retry).not.toHaveBeenCalled();
    expect(message.ack.mock.calls.length + batch.ackAll.mock.calls.length).toBe(1);
  }
}

/** Runs the queue handler with a usage counter that keeps every `/record` body. */
async function consume(
  batch: Awaited<ReturnType<typeof batchOf>>,
  extra: Partial<ApiEnv['Bindings']> = {},
) {
  const bodies: Array<{ events: Array<Record<string, unknown>> }> = [];
  const counter = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (request: Request) => {
        bodies.push(await request.json());
        return Response.json({ totalRequests: 1, suspended: false });
      },
    }),
  };
  await processUsageEventBatch(
    batch as unknown as MessageBatch<unknown>,
    { ...env, USAGE_COUNTER: counter, ...extra } as unknown as ApiEnv['Bindings'],
  );
  return bodies;
}

async function dayRows(projectId: string) {
  const result = await env.db.execute<{
    generation: number;
    actor: string;
    day: string;
    areas: Array<string>;
  }>(sql`
    SELECT generation, actor, day::text AS day, areas FROM people_days
    WHERE project_id = ${projectId} ORDER BY actor COLLATE "C", day`);
  return result.rows;
}

async function statsRow(projectId: string) {
  const result = await env.db.execute<{ generation: number; incomplete_days: string }>(sql`
    SELECT generation, incomplete_days::text AS incomplete_days FROM people_stats
    WHERE project_id = ${projectId}`);
  return result.rows[0] ?? null;
}

/**
 * The consumer's database for this test, with transactions run inline (PGlite has one
 * connection), where `around` runs once in place of the People upsert; `run` sends it.
 */
function aroundPeopleWrite(around: (run: () => Promise<unknown>) => Promise<unknown>): void {
  const dialect = new PgDialect();
  let done = false;
  const db = new Proxy(env.db, {
    get(target, property, receiver): unknown {
      if (property === 'transaction') {
        return async (run: (tx: unknown) => Promise<unknown>) => run(receiver);
      }
      if (property === 'execute') {
        return async (query: SQL) => {
          if (!done && dialect.sqlToQuery(query).sql.includes('INSERT INTO people_days')) {
            done = true;
            return around(() => target.execute(query));
          }
          return target.execute(query);
        };
      }
      // oxlint-disable-next-line quality/no-reflect-get -- Keep the receiver for every other database property.
      return Reflect.get(target, property, receiver);
    },
  });
  setTestDb(db);
  onTestFinished(() => setTestDb(env.db));
}

describe('usage consumer: People fields', () => {
  it('bills without the People fields and writes the person apart', async () => {
    const { owner, project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const batch = await batchOf([
      {
        projectId: project.id,
        people: { actor: alice, peopleGeneration: generation, area: '/docs' },
      },
    ]);

    const bodies = await consume(batch);

    expectAllAcked(batch);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].events).toHaveLength(1);
    const billed = bodies[0].events[0];
    expect(billed).toMatchObject({
      projectId: project.id,
      userId: owner.id,
      slug: project.slug,
      requests: 1,
      responseBytes: 100,
      enqueuedAt: AT,
    });
    for (const field of ['actor', 'peopleGeneration', 'area']) {
      expect(Object.hasOwn(billed, field)).toBe(false);
    }
    expect(JSON.stringify(bodies)).not.toContain(alice);
    expect(await dayRows(project.id)).toEqual([
      { generation, actor: alice, day: DAY, areas: ['/docs'] },
    ]);
  });

  it('adds no rows when a batch is delivered again and merges areas up to 20', async () => {
    const { project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const bob = await actorOf(project.id, generation, 'bob');
    const visit = (actor: string, area?: string, at = AT): Message => ({
      projectId: project.id,
      at,
      people: { actor, peopleGeneration: generation, ...(area !== undefined && { area }) },
    });
    const first = [visit(alice, '/docs'), visit(alice, '/blog'), visit(alice), visit(bob)];

    await consume(await batchOf(first));
    await consume(await batchOf(first));
    // The same person on the next UTC day is a new row.
    await consume(await batchOf([visit(alice, '/docs', NEXT_AT)]));

    expect(await dayRows(project.id)).toEqual(
      [
        { generation, actor: alice, day: DAY, areas: ['/docs', '/blog'] },
        { generation, actor: alice, day: NEXT_DAY, areas: ['/docs'] },
        { generation, actor: bob, day: DAY, areas: [] },
      ].sort((a, b) => (a.actor + a.day < b.actor + b.day ? -1 : 1)),
    );

    // 25 areas in one batch keep the first 20; a later batch adds no more.
    const many = Array.from({ length: 25 }, (_, index) => visit(bob, `/a${index}`));
    await consume(await batchOf(many));
    await consume(await batchOf([visit(bob, '/late')]));
    const bobRow = (await dayRows(project.id)).find((row) => row.actor === bob);
    expect(bobRow?.areas).toEqual(Array.from({ length: 20 }, (_, index) => `/a${index}`));
  });

  it('rewrites a day row only when its areas change', async () => {
    const { project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const visit = (area?: string): Message => ({
      projectId: project.id,
      people: { actor: alice, peopleGeneration: generation, ...(area !== undefined && { area }) },
    });
    const version = async () =>
      (
        await env.db.execute<{ xmin: string }>(sql`
          SELECT xmin::text AS xmin FROM people_days WHERE project_id = ${project.id}`)
      ).rows[0]?.xmin;

    await consume(await batchOf([visit('/docs')]));
    const first = await version();
    // A redelivery, or a visit with no new area, leaves the row as it is.
    await consume(await batchOf([visit('/docs'), visit()]));
    expect(await version()).toBe(first);
    await consume(await batchOf([visit('/blog')]));
    const second = await version();
    expect(second).not.toBe(first);

    // A row with 20 areas takes no more, so it is not written again either.
    await consume(await batchOf(Array.from({ length: 18 }, (_, index) => visit(`/a${index}`))));
    const full = await version();
    expect(full).not.toBe(second);
    await consume(await batchOf([visit('/late')]));
    expect(await version()).toBe(full);
  });

  it('fills the last free area slots across batches', async () => {
    const { project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const visit = (area: string): Message => ({
      projectId: project.id,
      people: { actor: alice, peopleGeneration: generation, area },
    });

    await consume(await batchOf(Array.from({ length: 18 }, (_, index) => visit(`/a${index}`))));
    await consume(await batchOf([visit('/a0'), visit('/x'), visit('/y'), visit('/z')]));

    const [row] = await dayRows(project.id);
    expect(row.areas).toHaveLength(20);
    expect(row.areas.slice(18)).toEqual(['/x', '/y']);
  });

  it('writes nothing for a project that is off, on another generation or being deleted', async () => {
    const off = await peopleProject({ enabled: false, slug: 'people-off' });
    const moved = await peopleProject({ generation: 3, slug: 'people-moved' });
    const deleting = await peopleProject({ slug: 'people-deleting' });
    await env.db
      .update(projects)
      .set({ status: 'deleting' })
      .where(sql`id = ${deleting.project.id}`);
    const batch = await batchOf([
      {
        projectId: off.project.id,
        people: { actor: await actorOf(off.project.id, 2, 'a'), peopleGeneration: 2 },
      },
      {
        // A message hashed before the last "on" carries the old generation.
        projectId: moved.project.id,
        people: { actor: await actorOf(moved.project.id, 2, 'a'), peopleGeneration: 2 },
      },
      {
        projectId: deleting.project.id,
        people: { actor: await actorOf(deleting.project.id, 2, 'a'), peopleGeneration: 2 },
      },
    ]);

    const bodies = await consume(batch);

    expectAllAcked(batch);
    expect(bodies.flatMap((body) => body.events)).toHaveLength(3);
    const rows = await env.db.execute(sql`SELECT 1 FROM people_days`);
    expect(rows.rows).toHaveLength(0);
  });

  it('checks the switch again when it inserts', async () => {
    const { project, generation } = await peopleProject();
    const batch = await batchOf([
      {
        projectId: project.id,
        people: { actor: await actorOf(project.id, generation, 'a'), peopleGeneration: generation },
      },
    ]);
    // "Off" commits after the handler read the project but before the insert.
    aroundPeopleWrite(async (run) => {
      await env.db.execute(
        sql`UPDATE projects SET people_enabled = false WHERE id = ${project.id}`,
      );
      return run();
    });

    await consume(batch);

    expectAllAcked(batch);
    expect(await dayRows(project.id)).toEqual([]);
  });

  it('acks billing and marks the day when the write fails, logging no actor', async () => {
    const { project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Like a wrapped pg error: the message holds the failing row.
    const failure = Object.assign(new Error(`Failed query: params: ${alice}`), {
      cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }),
    });
    aroundPeopleWrite(async () => {
      throw failure;
    });
    const batch = await batchOf([
      { projectId: project.id, people: { actor: alice, peopleGeneration: generation, area: '/x' } },
      {
        projectId: project.id,
        at: NEXT_AT,
        people: { actor: alice, peopleGeneration: generation },
      },
    ]);

    const bodies = await consume(batch);

    expectAllAcked(batch);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].events).toHaveLength(2);
    expect(await dayRows(project.id)).toEqual([]);
    expect(await statsRow(project.id)).toEqual({
      generation,
      incomplete_days: `{${DAY},${NEXT_DAY}}`,
    });
    expect(error).toHaveBeenCalledWith('[people] write failed', {
      code: '40P01',
      project: project.id,
      day: DAY,
    });
    expect(error).toHaveBeenCalledWith('[people] write failed', {
      code: '40P01',
      project: project.id,
      day: NEXT_DAY,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain(alice);
    expect(JSON.stringify(error.mock.calls)).not.toContain('/x');

    // A later failure on a day already marked leaves the list as it is.
    aroundPeopleWrite(async () => {
      throw new Error('connection lost');
    });
    await consume(
      await batchOf([
        { projectId: project.id, people: { actor: alice, peopleGeneration: generation } },
      ]),
    );
    expect(await statsRow(project.id)).toEqual({
      generation,
      incomplete_days: `{${DAY},${NEXT_DAY}}`,
    });
  });

  it('stops waiting for a slow write after two seconds', async () => {
    const { project, generation } = await peopleProject();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    aroundPeopleWrite(() => new Promise(() => {}));
    const batch = await batchOf([
      {
        projectId: project.id,
        people: { actor: await actorOf(project.id, generation, 'a'), peopleGeneration: generation },
      },
    ]);

    const started = Date.now();
    await consume(batch);
    const waited = Date.now() - started;

    expectAllAcked(batch);
    expect(waited).toBeGreaterThanOrEqual(PEOPLE_WRITE_DEADLINE_MS - 50);
    expect(waited).toBeLessThan(PEOPLE_WRITE_DEADLINE_MS + 1500);
    expect(error).toHaveBeenCalledWith('[people] write failed', {
      code: 'timeout',
      project: project.id,
      day: DAY,
    });
    expect((await statsRow(project.id))?.incomplete_days).toBe(`{${DAY}}`);
  }, 15_000);

  it.each([
    ['a short actor', { actor: 'short', peopleGeneration: 2 }],
    [
      'an actor with a bad last character',
      { actor: 'AAAAAAAAAAAAAAAAAAAAAB', peopleGeneration: 2 },
    ],
    ['a generation of 0', { peopleGeneration: 0 }],
    ['a generation as text', { peopleGeneration: '2' }],
    ['a fractional generation', { peopleGeneration: 2.5 }],
    ['no generation', {}],
    ['an empty area', { peopleGeneration: 2, area: '' }],
    ['an area over 128 bytes', { peopleGeneration: 2, area: `/${'界'.repeat(43)}` }],
    ['an area with a NUL', { peopleGeneration: 2, area: '/a\u0000b' }],
    ['an area with a lone surrogate', { peopleGeneration: 2, area: '/a\uD800' }],
    ['an area that is not text', { peopleGeneration: 2, area: ['/a'] }],
  ] as const)('drops only the People part for %s', async (_name, people) => {
    const { project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const batch = await batchOf([{ projectId: project.id, people: { actor: alice, ...people } }]);

    const bodies = await consume(batch);

    expectAllAcked(batch);
    expect(bodies[0].events).toHaveLength(1);
    expect(bodies[0].events[0]).toMatchObject({ projectId: project.id, requests: 1 });
    // Dropped before the write, not refused by Postgres: no failed write to mark.
    expect(await dayRows(project.id)).toEqual([]);
    expect(await statsRow(project.id)).toBeNull();
  });

  it('bills an older message without People fields as before', async () => {
    const { owner, project } = await peopleProject();
    const batch = await batchOf([{ projectId: project.id }]);

    const bodies = await consume(batch);

    expectAllAcked(batch);
    expect(bodies[0].events).toEqual([
      {
        projectId: project.id,
        userId: owner.id,
        slug: project.slug,
        requests: 1,
        responseBytes: 100,
        enqueuedAt: AT,
        currentOwner: true,
        ownershipStartedAt: expect.any(String),
      },
    ]);
    expect(await dayRows(project.id)).toEqual([]);
  });

  it('takes an area of exactly 128 bytes', async () => {
    const { project, generation } = await peopleProject();
    const alice = await actorOf(project.id, generation, 'alice');
    const area = `/${'p'.repeat(127)}`;

    await consume(
      await batchOf([
        { projectId: project.id, people: { actor: alice, peopleGeneration: generation, area } },
      ]),
    );

    expect((await dayRows(project.id))[0]?.areas).toEqual([area]);
  });
});
