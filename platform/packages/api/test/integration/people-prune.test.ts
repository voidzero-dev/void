// People analytics, the hourly upkeep (design doc 0108): the hourly cron turns
// People off in minimal mode, makes each ROUTING marker match Postgres, deletes
// the rows of projects that are off and of older generations, and applies the
// 120-day and 396-day retention under a time budget.
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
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
import { PEOPLE_MARKER_KV_BUDGET } from '../../src/analytics/people/prune.ts';
import app, { scheduled } from '../../src/index.ts';
import { PEOPLE_ROOT_KV_KEY, ensurePeopleRoot } from '../../src/people-actor.ts';
import { projectPeopleKey } from '../../src/routing-records.ts';
import { projects } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  JWT_SECRET,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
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
  // ROUTING outlives clearTables: start each test with no People keys.
  const markers = await env.ROUTING.list({ prefix: projectPeopleKey('') });
  for (const key of [...markers.keys.map((entry) => entry.name), PEOPLE_ROOT_KV_KEY]) {
    await env.ROUTING.delete(key);
  }
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 10:00 UTC on 2026-12-15, the hourly cron. */
const NOW = Date.UTC(2026, 11, 15, 10);
const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(NOW - days * DAY_MS).toISOString().slice(0, 10);
}

function actor(n: number): string {
  return `actor${String(n).padStart(17, '0')}`;
}

let owner: Awaited<ReturnType<typeof createTestUser>> | undefined;

async function peopleProject(
  slug: string,
  options: { enabled?: boolean; generation?: number; status?: 'active' | 'deleting' } = {},
) {
  owner ??= await createTestUser(env.db, 'people-prune-owner');
  const project = await createTestProject(env.db, owner.id, slug);
  await env.db
    .update(projects)
    .set({
      people_enabled: options.enabled ?? true,
      people_generation: options.generation ?? 1,
      people_since: options.enabled === false ? null : new Date(NOW - DAY_MS).toISOString(),
      status: options.status ?? 'active',
    })
    .where(sql`id = ${project.id}`);
  return project;
}

beforeEach(() => {
  owner = undefined;
});

async function addDay(projectId: string, generation: number, n: number, day: string) {
  await env.db.execute(sql`
    INSERT INTO people_days (project_id, generation, actor, day, areas)
    VALUES (${projectId}, ${generation}, ${actor(n)}, ${day}::date, '{/docs}')`);
}

async function addFirstSeen(projectId: string, generation: number, n: number, lastDay: string) {
  await env.db.execute(sql`
    INSERT INTO people_first_seen (project_id, generation, actor, first_day, last_day)
    VALUES (${projectId}, ${generation}, ${actor(n)}, ${lastDay}::date - 10, ${lastDay}::date)`);
}

async function addStats(projectId: string, generation: number, incomplete: Array<string> = []) {
  await env.db.execute(sql`
    INSERT INTO people_stats (project_id, generation, incomplete_days)
    VALUES (${projectId}, ${generation}, ${`{${incomplete.join(',')}}`}::date[])`);
}

async function rows(query: SQL) {
  return (await env.db.execute<Record<string, unknown>>(query)).rows;
}

const dayRows = (projectId: string) =>
  rows(sql`SELECT generation, actor, day::text AS day FROM people_days
    WHERE project_id = ${projectId} ORDER BY generation, actor, day`);
const firstSeenRows = (projectId: string) =>
  rows(sql`SELECT generation, actor, last_day::text AS last_day FROM people_first_seen
    WHERE project_id = ${projectId} ORDER BY generation, actor`);
const statsRows = (projectId: string) =>
  rows(sql`SELECT generation, incomplete_days::text AS incomplete_days FROM people_stats
    WHERE project_id = ${projectId}`);

/** Runs the hourly cron at the current fake time. */
async function hourly(extra: Readonly<{ PLATFORM_RUNTIME_LOGS?: 'minimal' }> = {}) {
  const errors: Array<unknown> = [];
  const error = vi.spyOn(console, 'error').mockImplementation((...args) => {
    errors.push(args);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockCfApi();
  await scheduled(
    { cron: '0 * * * *', scheduledTime: Date.now() } as ScheduledController,
    { ...env, ...extra } as unknown as Parameters<typeof scheduled>[1],
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
  );
  error.mockRestore();
  // Other hourly steps may log about bindings this test leaves out; People must not.
  expect(JSON.stringify(errors)).not.toContain('people');
}

/** The text of a drizzle `sql` query, for spotting a statement. */
function sqlText(query: unknown): string {
  const chunks = (query as { queryChunks?: Array<unknown> }).queryChunks ?? [];
  return chunks
    .map((chunk) => {
      const value = (chunk as { value?: unknown }).value;
      if (Array.isArray(value)) {
        return value.join('');
      }
      return (chunk as { queryChunks?: unknown }).queryChunks ? sqlText(chunk) : '';
    })
    .join('');
}

describe('hourly People prune', () => {
  it('keeps 120 days of day rows and first-seen rows 396 days after the last day', async () => {
    const project = await peopleProject('kept');
    await addDay(project.id, 1, 1, daysAgo(120));
    await addDay(project.id, 1, 2, daysAgo(121));
    await addDay(project.id, 1, 3, daysAgo(0));
    await addFirstSeen(project.id, 1, 1, daysAgo(396));
    await addFirstSeen(project.id, 1, 2, daysAgo(397));
    await addStats(project.id, 1, [daysAgo(121), daysAgo(120), daysAgo(5)]);

    await hourly();

    expect(await dayRows(project.id)).toEqual([
      { generation: 1, actor: actor(1), day: daysAgo(120) },
      { generation: 1, actor: actor(3), day: daysAgo(0) },
    ]);
    expect(await firstSeenRows(project.id)).toEqual([
      { generation: 1, actor: actor(1), last_day: daysAgo(396) },
    ]);
    expect(await statsRows(project.id)).toEqual([
      { generation: 1, incomplete_days: `{${daysAgo(120)},${daysAgo(5)}}` },
    ]);
  });

  it('keeps an erase cutoff 15 days, past the longest usage queue retention', async () => {
    const project = await peopleProject('erased');
    const MINUTE_MS = 60 * 1000;
    for (const [n, ago] of [
      [1, 15 * DAY_MS + MINUTE_MS],
      [2, 15 * DAY_MS - MINUTE_MS],
      [3, 0],
    ] as const) {
      await env.db.execute(sql`
        INSERT INTO people_erased (project_id, generation, actor, erased_at)
        VALUES (${project.id}, 1, ${actor(n)}, ${new Date(NOW - ago).toISOString()}::timestamptz)`);
    }

    await hourly();

    expect(
      await rows(sql`SELECT actor FROM people_erased WHERE project_id = ${project.id}
        ORDER BY erased_at`),
    ).toEqual([{ actor: actor(2) }, { actor: actor(3) }]);
  });

  it('deletes every row of a project that is off and the older generations of one that is on', async () => {
    const off = await peopleProject('off', { enabled: false, generation: 2 });
    const on = await peopleProject('on', { generation: 3 });
    for (const generation of [1, 2]) {
      await addDay(off.id, generation, 1, daysAgo(1));
      await addFirstSeen(off.id, generation, 1, daysAgo(1));
    }
    await addStats(off.id, 2);
    for (const generation of [2, 3]) {
      await addDay(on.id, generation, 1, daysAgo(1));
      await addFirstSeen(on.id, generation, 1, daysAgo(1));
    }
    await addStats(on.id, 3, [daysAgo(1)]);

    await hourly();

    expect(await dayRows(off.id)).toEqual([]);
    expect(await firstSeenRows(off.id)).toEqual([]);
    expect(await statsRows(off.id)).toEqual([]);
    expect(await dayRows(on.id)).toEqual([{ generation: 3, actor: actor(1), day: daysAgo(1) }]);
    expect(await firstSeenRows(on.id)).toEqual([
      { generation: 3, actor: actor(1), last_day: daysAgo(1) },
    ]);
    expect(await statsRows(on.id)).toEqual([{ generation: 3, incomplete_days: `{${daysAgo(1)}}` }]);
  });

  it('stops at the time budget and continues on the next run', async () => {
    const off = await peopleProject('backlog', { enabled: false, generation: 1 });
    await env.db.execute(sql`
      INSERT INTO people_days (project_id, generation, actor, day)
      SELECT ${off.id}, 1, 'actor' || lpad(n::text, 17, '0'), ${daysAgo(1)}::date
      FROM generate_series(1, 5001) AS n`);
    await addStats(off.id, 1);
    // A full batch of day-row deletes takes 61 seconds of the 60-second budget.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    const execute = env.db.execute.bind(env.db);
    vi.spyOn(env.db, 'execute').mockImplementation((async (
      query: Parameters<typeof execute>[0],
    ) => {
      const result = await execute(query);
      if (sqlText(query).includes('DELETE FROM people_days') && result.rows.length === 5000) {
        vi.advanceTimersByTime(61_000);
      }
      return result;
    }) as unknown as typeof execute);

    await hourly();

    expect(await rows(sql`SELECT count(*)::int AS n FROM people_days`)).toEqual([{ n: 1 }]);
    // The budget was used up, so the rest of the clean-up waits too.
    expect(await statsRows(off.id)).toHaveLength(1);

    vi.setSystemTime(NOW + 60 * 60 * 1000);
    await hourly();

    expect(await rows(sql`SELECT count(*)::int AS n FROM people_days`)).toEqual([{ n: 0 }]);
    expect(await statsRows(off.id)).toEqual([]);
  });

  it('makes every marker match Postgres, both ways', async () => {
    const missing = await peopleProject('missing', { generation: 2 });
    const stale = await peopleProject('stale', { generation: 3 });
    const right = await peopleProject('right', { generation: 1 });
    const off = await peopleProject('turned-off', { enabled: false, generation: 4 });
    const deleting = await peopleProject('deleting', { generation: 1, status: 'deleting' });
    await env.ROUTING.put(projectPeopleKey(stale.id), '2');
    await env.ROUTING.put(projectPeopleKey(right.id), '1');
    await env.ROUTING.put(projectPeopleKey(off.id), '4');
    await env.ROUTING.put(projectPeopleKey(deleting.id), '1');
    await env.ROUTING.put(projectPeopleKey('proj_gone0000'), '1');
    const put = vi.spyOn(env.ROUTING, 'put');

    await hourly();

    expect(await env.ROUTING.get(projectPeopleKey(missing.id))).toBe('2');
    expect(await env.ROUTING.get(projectPeopleKey(stale.id))).toBe('3');
    expect(await env.ROUTING.get(projectPeopleKey(right.id))).toBe('1');
    expect(await env.ROUTING.get(projectPeopleKey(off.id))).toBeNull();
    expect(await env.ROUTING.get(projectPeopleKey(deleting.id))).toBeNull();
    expect(await env.ROUTING.get(projectPeopleKey('proj_gone0000'))).toBeNull();
    // A marker that is right is not written again.
    expect(put.mock.calls.map(([key]) => key)).not.toContain(projectPeopleKey(right.id));
    // Dispatch needs the root while any project is on.
    expect(await env.ROUTING.get(PEOPLE_ROOT_KV_KEY)).toBe(
      await ensurePeopleRoot(env.ROUTING, JWT_SECRET),
    );
  });

  it('keeps the marker of an "on" that commits while the fix-up removes it', async () => {
    const late = await peopleProject('late-on', { enabled: false, generation: 1 });
    await env.ROUTING.put(projectPeopleKey(late.id), '1');
    const jwt = owner?.jwt ?? '';
    const routingDelete = env.ROUTING.delete.bind(env.ROUTING);
    let turnedOn: Promise<Response> | undefined;
    vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
      if (key === projectPeopleKey(late.id) && !turnedOn) {
        // The owner turns People on after the fix-up read the project as off.
        turnedOn = Promise.resolve(
          app.fetch(
            new Request(`http://localhost/projects/${late.id}/analytics/people`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: true }),
            }),
            env,
          ),
        );
        // Without a lock the switch finishes first; with it, it waits for this delete.
        await Promise.race([
          turnedOn,
          new Promise((resolve) => {
            setTimeout(resolve, 300);
          }),
        ]);
      }
      return routingDelete(key);
    });

    await hourly();

    expect((await turnedOn)?.status).toBe(200);
    expect(await env.ROUTING.get(projectPeopleKey(late.id))).toBe('2');
  });

  it('reads a different window of markers each hour when they do not fit the budget', async () => {
    const count = PEOPLE_MARKER_KV_BUDGET - 40;
    const ids: Array<string> = [];
    for (let index = 0; index < count; index++) {
      const project = await peopleProject(`many-${index}`, { generation: 2 });
      ids.push(project.id);
      await env.ROUTING.put(projectPeopleKey(project.id), '1');
    }
    const stale = async () => {
      let left = 0;
      for (const id of ids) {
        left += (await env.ROUTING.get(projectPeopleKey(id))) === '2' ? 0 : 1;
      }
      return left;
    };

    await hourly();
    const leftAfterOne = await stale();
    expect(leftAfterOne).toBeGreaterThan(0);
    expect(leftAfterOne).toBeLessThan(count);

    vi.setSystemTime(NOW + 60 * 60 * 1000);
    await hourly();
    expect(await stale()).toBe(0);
  });

  it('turns People off in minimal mode and then cleans up', async () => {
    const project = await peopleProject('minimal', { generation: 2 });
    await env.ROUTING.put(projectPeopleKey(project.id), '2');
    await addDay(project.id, 2, 1, daysAgo(1));
    await addFirstSeen(project.id, 2, 1, daysAgo(1));
    await addStats(project.id, 2);

    await hourly({ PLATFORM_RUNTIME_LOGS: 'minimal' });

    expect(
      await rows(sql`SELECT people_enabled, people_generation, people_since FROM projects
        WHERE id = ${project.id}`),
    ).toEqual([{ people_enabled: false, people_generation: 2, people_since: null }]);
    expect(await env.ROUTING.get(projectPeopleKey(project.id))).toBeNull();
    expect(await dayRows(project.id)).toEqual([]);
    expect(await firstSeenRows(project.id)).toEqual([]);
    expect(await statsRows(project.id)).toEqual([]);
  });

  it('makes no People ROUTING call while no project has ever turned People on', async () => {
    await peopleProject('never', { enabled: false, generation: 0 });
    const list = vi.spyOn(env.ROUTING, 'list');
    const get = vi.spyOn(env.ROUTING, 'get');

    await hourly();

    expect(list.mock.calls.map(([options]) => options?.prefix)).not.toContain(projectPeopleKey(''));
    expect(get.mock.calls.map(([key]) => key)).not.toContain(PEOPLE_ROOT_KV_KEY);
  });
});

describe('project teardown', () => {
  it('removes the People marker when the project is deleted', async () => {
    vi.useRealTimers();
    skipOrphanSweepDelay();
    mockCfApi();
    const user = await createTestUser(env.db, 'people-teardown-owner');
    const project = await createTestProject(env.db, user.id, 'people-teardown');
    await env.ROUTING.put(projectPeopleKey(project.id), '1');

    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await env.ROUTING.get(projectPeopleKey(project.id))).toBeNull();
  });
});
