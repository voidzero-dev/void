import { copyFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { and, asc, eq, sql } from 'drizzle-orm';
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
import { countUserDeploymentsToday, getProjectMigrationNames } from '../../src/db.ts';
import app from '../../src/index.ts';
import {
  settleStoppedDatabaseRestores,
  startDatabaseRestore,
} from '../../src/migrations/database-restore.ts';
import { isMigrationListApplied } from '../../src/migrations/time-travel.ts';
import {
  deployments,
  migrationRenames,
  projectAuditEvents,
  projectMembers,
  projects,
  resources,
  users,
} from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  mockCfApi,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { CfApiMocks, TestEnv } from './helpers.ts';

let env: TestEnv;
let folder: string;

beforeAll(async () => {
  env = await setupEnv();
  folder = await mkdtemp(join(tmpdir(), 'void-restore-points-'));
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
});

let points = 0;

/** A D1 database on SQLite whose bookmarks are copies of its file, so a restore really rewinds it. */
function timeTravelDatabase() {
  let sqlite = new DatabaseSync(':memory:');
  const calls: Array<string> = [];
  const save = (): string => {
    const bookmark = `0000-${(++points).toString(16).padStart(8, '0')}`;
    sqlite.exec(`VACUUM INTO '${join(folder, bookmark)}'`);
    return bookmark;
  };
  const mocks: Partial<CfApiMocks> = {
    queryD1: (_url, init) => {
      const { sql, params } = JSON.parse(String(init?.body)) as {
        sql: string;
        params?: Array<string>;
      };
      calls.push(sql);
      try {
        if (params || /^\s*SELECT/i.test(sql)) {
          return cfSuccess([{ results: sqlite.prepare(sql).all(...(params ?? [])) }]);
        }
        sqlite.exec(sql);
        return cfSuccess([{ results: [] }]);
      } catch (error) {
        return cfError((error as Error).message, 400);
      }
    },
    readD1Bookmark: () => {
      calls.push('bookmark');
      return cfSuccess({ bookmark: save() });
    },
    restoreD1: (url) => {
      const bookmark = new URL(url).searchParams.get('bookmark');
      calls.push('restore');
      const previous = save();
      // Open a copy, so later writes don't change the saved point.
      const restored = join(folder, `restored-${++points}`);
      copyFileSync(join(folder, bookmark!), restored);
      sqlite = new DatabaseSync(restored);
      return cfSuccess({ previous_bookmark: previous });
    },
  };
  return {
    mocks,
    calls,
    save,
    exec: (sql: string) => sqlite.exec(sql),
    names: (table = '_void_migrations') =>
      sqlite
        .prepare(`SELECT name FROM ${table} ORDER BY name`)
        .all()
        .map((row) => row.name),
  };
}

async function setUp(database = timeTravelDatabase()) {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'time-travel');
  await env.db.insert(resources).values({
    id: 'res_time_travel',
    project_id: project.id,
    type: 'd1',
    cf_id: 'd1-time-travel',
    binding_name: 'DB',
  });
  mockCfApi(database.mocks);
  const post = (path: string, body: unknown, jwt = user.jwt) =>
    app.fetch(
      new Request(`http://localhost/projects/${project.id}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
    );
  const listDeployments = async () => {
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deployments`, {
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );
    return response.json<{
      deployments: Array<{ id: string; applied_migrations: string; unread_database?: string }>;
      activeDeploymentId: string;
    }>();
  };
  /** The migrations that the CLI sees for the live deployment, which it takes for the database's. */
  const listApplied = async () => {
    const { deployments: rows, activeDeploymentId } = await listDeployments();
    return JSON.parse(
      rows.find(({ id }) => id === activeDeploymentId)!.applied_migrations,
    ) as Array<string>;
  };
  /** The binding that the CLI gets with the applied migrations. */
  const readLiveBinding = async () => {
    const [{ manifest } = { manifest: null }] = await env.db
      .select({ manifest: deployments.manifest })
      .from(projects)
      .innerJoin(deployments, eq(deployments.id, projects.active_deployment_id))
      .where(eq(projects.id, project.id));
    const { bindings } = JSON.parse(manifest ?? '{}') as { bindings?: { d1?: Array<string> } };
    return bindings?.d1?.[0];
  };
  const migrate = async (...migrations: Array<{ name: string; sql: string }>) => {
    const response = await post('/migrations/apply', {
      migrations,
      database: await readLiveBinding(),
    });
    expect(response.status).toBe(200);
    return response.json<{ applied: Array<string>; restorePoint?: string }>();
  };
  return { user, project, database, post, migrate, listDeployments, listApplied };
}

async function addMember(projectId: string, role: 'reader' | 'collaborator') {
  const member = await createTestUser(env.db, 'member');
  await env.db.insert(projectMembers).values({ project_id: projectId, user_id: member.id, role });
  return member;
}

const auditEvents = (projectId: string) =>
  env.db
    .select()
    .from(projectAuditEvents)
    .where(eq(projectAuditEvents.project_id, projectId))
    .orderBy(asc(projectAuditEvents.created_at));

/** Make the lease of a restore that stopped look as old as one that deploys no longer wait for. */
const expireRestore = (projectId: string) =>
  env.db
    .update(deployments)
    .set({ manifest: sql`jsonb_set(manifest::jsonb, '{expiresAt}', '0')::text` })
    .where(and(eq(deployments.project_id, projectId), eq(deployments.source, 'rollback-lease')));

/** Lose Cloudflare's first answer to a restore, which still happens. */
function loseRestoreAnswer(database: ReturnType<typeof timeTravelDatabase>): void {
  const { restoreD1 } = database.mocks;
  let lost = false;
  database.mocks.restoreD1 = async (url) => {
    const answer = await restoreD1!(url);
    if (lost) {
      return answer;
    }
    lost = true;
    return new Response('bad gateway', { status: 502 });
  };
}

/** Make `manifest` live, on a deployment that needs `migrations`. */
async function goLive(
  projectId: string,
  manifest: object = {},
  migrations?: ReadonlyArray<string>,
): Promise<{ id: string }> {
  const live = await createTestDeployment(env.db, projectId, 'live');
  await env.db
    .update(deployments)
    .set({
      retained: true,
      manifest: JSON.stringify({ version: 4, type: 'void', bindings: { d1: ['DB'] }, ...manifest }),
      applied_migrations: migrations ? JSON.stringify(migrations) : null,
    })
    .where(eq(deployments.id, live.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, projectId));
  return live;
}

/** The manifest of a build with these migration files. An older CLI doesn't send their names. */
const build = (
  names: ReadonlyArray<string>,
  { named = true, ...manifest }: { named?: boolean; migrationMode?: 'skip' } = {},
) => ({
  migrations: { dialect: 'sqlite', pending: names.length, ...(named && { names }) },
  ...manifest,
});

/** Record which database each D1 request goes to, by its Cloudflare ID. */
function recordDatabases(database: ReturnType<typeof timeTravelDatabase>): Set<string> {
  const reached = new Set<string>();
  const record =
    <Answer>(answer: (url: string, init?: RequestInit) => Answer) =>
    (url: string, init?: RequestInit) => {
      reached.add(/\/d1\/database\/([^/]+)/.exec(url)![1]);
      return answer(url, init);
    };
  database.mocks.queryD1 = record(database.mocks.queryD1!);
  database.mocks.readD1Bookmark = record(database.mocks.readD1Bookmark!);
  database.mocks.restoreD1 = record(database.mocks.restoreD1!);
  return reached;
}

const USERS = { name: '001_users.sql', sql: 'CREATE TABLE users (id INTEGER)' };
const DROP = { name: '002_drop.sql', sql: '-- void:allow-destructive\nDROP TABLE users' };
const POSTS = { name: '002_posts.sql', sql: 'CREATE TABLE posts (id INTEGER)' };

it('saves a restore point only when a migration is pending, and before it runs', async () => {
  const { database, migrate } = await setUp();
  const first = await migrate(USERS);
  expect(first.restorePoint).toMatch(/^0000-/);
  expect(database.calls.indexOf('bookmark')).toBeLessThan(
    database.calls.findIndex((sql) => sql.startsWith(USERS.sql)),
  );

  database.calls.length = 0;
  expect(await migrate(USERS)).not.toHaveProperty('restorePoint');
  expect(database.calls).not.toContain('bookmark');
});

it('applies no migration when it cannot save a restore point', async () => {
  const database = timeTravelDatabase();
  database.mocks.readD1Bookmark = () => cfError('time travel unavailable', 500);
  const { post } = await setUp(database);

  const response = await post('/migrations/apply', { migrations: [USERS] });

  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    error: 'restore_point_failed',
    message: expect.stringContaining('No migration was applied.') as string,
  });
  expect(database.names()).toEqual([]);
});

it('restores the database, keeps the history of a build, and can be undone', async () => {
  const { user, project, database, post, migrate, listApplied } = await setUp();
  const deployment = await createTestDeployment(env.db, project.id, 'live');
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  const readHistory = async () => {
    const [live] = await env.db.select().from(deployments).where(eq(deployments.id, deployment.id));
    return JSON.parse(live.applied_migrations!) as Array<string>;
  };
  expect(await listApplied()).toEqual([USERS.name, POSTS.name]);

  const response = await post('/database/restore', { bookmark: restorePoint });
  expect(response.status).toBe(200);
  const restored = await response.json<{ applied: Array<string>; previousBookmark: string }>();
  expect(restored.applied).toEqual([USERS.name]);
  expect(database.names('sqlite_master')).not.toContain('posts');
  expect(await listApplied()).toEqual([USERS.name]);
  expect(await readHistory()).toEqual([USERS.name, POSTS.name]);
  const [started, ended] = await auditEvents(project.id);
  expect(started).toMatchObject({
    action: 'database_restore_started',
    actor_user_id: user.id,
    details: { restoredTo: restorePoint, previousBookmark: expect.any(String) as string },
  });
  expect(ended).toMatchObject({
    action: 'database_restore_ended',
    details: { outcome: 'restored', previousBookmark: restored.previousBookmark },
  });

  const undo = await post('/database/restore', { bookmark: restored.previousBookmark });
  expect(await undo.json()).toMatchObject({ applied: [USERS.name, POSTS.name] });
  expect(database.names('sqlite_master')).toContain('posts');
  expect(await listApplied()).toEqual([USERS.name, POSTS.name]);
  expect(await readHistory()).toEqual([USERS.name, POSTS.name]);
});

it('keeps the new name of a migration renamed after the restored point', async () => {
  const { project, post, migrate, database, listApplied } = await setUp();
  await createTestDeployment(env.db, project.id, 'live');
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  const renamed = '20260101000000_users.sql';
  const rename = await post('/migrations/rename', { renames: [{ from: USERS.name, to: renamed }] });
  expect(rename.status).toBe(200);

  const response = await post('/database/restore', { bookmark: restorePoint });

  expect(await response.json()).toMatchObject({ applied: [renamed] });
  expect(database.names()).toEqual([renamed]);
  expect(await listApplied()).toEqual([renamed]);
});

it('keeps the last name of a migration renamed twice after the restored point', async () => {
  const { post, migrate, database } = await setUp();
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  for (const [from, to] of [
    [USERS.name, 'users.sql'],
    ['users.sql', '20260101000000_users.sql'],
  ]) {
    expect((await post('/migrations/rename', { renames: [{ from, to }] })).status).toBe(200);
  }

  const response = await post('/database/restore', { bookmark: restorePoint });

  expect(await response.json()).toMatchObject({ applied: ['20260101000000_users.sql'] });
  expect(database.names()).toEqual(['20260101000000_users.sql']);
});

it.each<[string, ReadonlyArray<readonly [string, string]>, ReadonlyArray<string>]>([
  [
    'a name that another migration had',
    [
      [USERS.name, 'temporary.sql'],
      [POSTS.name, '003_posts.sql'],
      ['temporary.sql', POSTS.name],
    ],
    [POSTS.name, '003_posts.sql'],
  ],
  [
    'two names that were swapped',
    [
      [USERS.name, 'temporary.sql'],
      [POSTS.name, USERS.name],
      ['temporary.sql', POSTS.name],
    ],
    [USERS.name, POSTS.name],
  ],
  [
    'a chain that ends at a free name',
    [
      [POSTS.name, '003_posts.sql'],
      [USERS.name, POSTS.name],
      ['003_posts.sql', '004_posts.sql'],
      [POSTS.name, '003_posts.sql'],
    ],
    ['003_posts.sql', '004_posts.sql'],
  ],
  [
    'a name that was given back',
    [
      [USERS.name, 'users.sql'],
      ['users.sql', USERS.name],
    ],
    [USERS.name, POSTS.name],
  ],
])('keeps %s after a restore', async (_, renames, names) => {
  const { post, migrate, database } = await setUp();
  await migrate(USERS, POSTS);
  const { restorePoint } = await migrate({ name: '100_tags.sql', sql: 'CREATE TABLE tags (id)' });
  for (const [from, to] of renames) {
    expect((await post('/migrations/rename', { renames: [{ from, to }] })).status).toBe(200);
  }

  const response = await post('/database/restore', { bookmark: restorePoint });

  expect(await response.json()).toMatchObject({ applied: names });
  expect(database.names()).toEqual(names);
});

it('keeps the names of migrations renamed before and after the restored point', async () => {
  const { post, migrate, database } = await setUp();
  const rename = async (from: string, to: string) =>
    expect((await post('/migrations/rename', { renames: [{ from, to }] })).status).toBe(200);
  await migrate(USERS);
  await rename(USERS.name, 'users.sql');
  const { restorePoint } = await migrate(POSTS);
  await rename('users.sql', USERS.name);

  await post('/database/restore', { bookmark: restorePoint });

  expect(database.names()).toEqual([USERS.name]);
});

/** Rename a migration the way a platform from before the lists of each database did. */
async function renameOnOlderPlatform(
  { project, database }: Awaited<ReturnType<typeof setUp>>,
  from: string,
  to: string,
) {
  database.exec(`UPDATE _void_migrations SET name = '${to}' WHERE name = '${from}'`);
  await env.db
    .delete(migrationRenames)
    .where(and(eq(migrationRenames.project_id, project.id), eq(migrationRenames.to_name, from)));
  await env.db
    .insert(migrationRenames)
    .values({ project_id: project.id, from_name: from, to_name: to });
}

it('keeps a name from before the platform was upgraded when the migration is renamed again', async () => {
  const context = await setUp();
  const { migrate, post, database } = context;
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  await renameOnOlderPlatform(context, USERS.name, 'users.sql');
  const renames = [{ from: 'users.sql', to: '20260101000000_users.sql' }];
  expect((await post('/migrations/rename', { renames })).status).toBe(200);

  await post('/database/restore', { bookmark: restorePoint });

  expect(database.names()).toEqual(['20260101000000_users.sql']);
});

it('keeps a name that an older platform gave a migration between two upgrades', async () => {
  const context = await setUp();
  const { migrate, post, database } = context;
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  const renames = [{ from: USERS.name, to: 'users.sql' }];
  expect((await post('/migrations/rename', { renames })).status).toBe(200);
  await renameOnOlderPlatform(context, 'users.sql', '20260101000000_users.sql');

  await post('/database/restore', { bookmark: restorePoint });

  expect(database.names()).toEqual(['20260101000000_users.sql']);
});

describe('with two databases that have a migration of the same name', () => {
  async function setUpTwo() {
    const databases = { DB: timeTravelDatabase(), OTHER_DB: timeTravelDatabase() };
    const context = await setUp(databases.DB);
    const { project, post } = context;
    await env.db.insert(resources).values({
      id: 'res_other',
      project_id: project.id,
      type: 'd1',
      cf_id: 'd1-other',
      binding_name: 'OTHER_DB',
    });
    const at = (url: string) => databases[url.includes('/d1-other/') ? 'OTHER_DB' : 'DB'].mocks;
    mockCfApi({
      queryD1: (url, init) => at(url).queryD1!(url, init),
      readD1Bookmark: (url, init) => at(url).readD1Bookmark!(url, init),
      restoreD1: (url, init) => at(url).restoreD1!(url, init),
    });
    const live = (binding: keyof typeof databases, ...names: Array<string>) =>
      goLive(project.id, { bindings: { d1: [binding] }, ...build(names) }, names);
    const rename = async (from: string, to: string) =>
      expect((await post('/migrations/rename', { renames: [{ from, to }] })).status).toBe(200);
    return { ...context, databases, live, rename };
  }

  it('renames it in one of them only', async () => {
    const { databases, live, migrate, rename, post } = await setUpTwo();
    const first = await live('DB', USERS.name);
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    const other = await live('OTHER_DB', USERS.name);
    await migrate(USERS);
    await rename(USERS.name, 'other_users.sql');
    const histories = await env.db
      .select({ id: deployments.id, applied: deployments.applied_migrations })
      .from(deployments);
    expect(new Map(histories.map(({ id, applied }) => [id, applied]))).toEqual(
      new Map([
        [first.id, JSON.stringify([USERS.name, POSTS.name])],
        [other.id, JSON.stringify(['other_users.sql'])],
      ]),
    );

    await live('DB', USERS.name);
    expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);

    expect(databases.DB.names()).toEqual([USERS.name]);
    expect(databases.OTHER_DB.names()).toEqual(['other_users.sql']);
  });

  it.each<[string, number, { queryD1?: CfApiMocks['queryD1']; limit?: number }]>([
    ['reads it', 200, {}],
    ['fails to read it', 500, { queryD1: () => cfError('D1 is down', 500) }],
    ['may not read it now', 503, { limit: 0 }],
  ])('names the live database when the platform %s', async (_, status, { queryD1, limit }) => {
    const { live, databases, project, user } = await setUpTwo();
    await live('OTHER_DB', USERS.name);
    mockCfApi({ ...databases.OTHER_DB.mocks, ...(queryD1 && { queryD1 }) });

    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/migrations?dialect=sqlite`, {
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      { ...env, SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace({ limit }).namespace },
    );

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ database: 'OTHER_DB' });
  });

  it('refuses a restore when another database went live after the user confirmed it', async () => {
    const { databases, live, migrate, post } = await setUpTwo();
    await live('DB', USERS.name);
    await migrate(USERS);
    await live('OTHER_DB');
    databases.OTHER_DB.calls.length = 0;

    const timestamp = new Date().toISOString();
    const response = await post('/database/restore', { timestamp, database: 'DB' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'live_database_changed',
      message: expect.stringContaining('now uses the D1 database OTHER_DB, not DB') as string,
    });
    expect(databases.OTHER_DB.calls).toEqual([]);
    const again = await post('/database/restore', {
      bookmark: databases.OTHER_DB.save(),
      database: 'OTHER_DB',
    });
    expect(again.status).toBe(200);
  });

  it('migrates nothing when another database went live after the CLI read the migrations', async () => {
    const { databases, live, post, user, project } = await setUpTwo();
    const other = await live('OTHER_DB', USERS.name);
    await live('DB', USERS.name);
    const status = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/migrations?dialect=sqlite`, {
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );
    const { applied, database } = await status.json<{ applied: Array<string>; database: string }>();
    expect({ applied, database }).toEqual({ applied: [], database: 'DB' });
    expect((await post('/rollback', { deploymentId: other.id })).status).toBe(200);
    databases.OTHER_DB.calls.length = 0;

    const batch = { migrations: [USERS], expectedApplied: applied };
    const response = await post('/migrations/apply', { ...batch, database });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'live_database_changed',
      message: expect.stringContaining('No migration was applied') as string,
    });
    // An older CLI doesn't say which database it read, so nobody can tell whether it's this one.
    const older = await post('/migrations/apply', { migrations: [USERS] });
    expect(older.status).toBe(409);
    expect(await older.json()).toMatchObject({
      error: 'd1_database_unconfirmed',
      message: expect.stringContaining('Update the Void CLI') as string,
    });
    expect(databases.OTHER_DB.calls).toEqual([]);
    expect(databases.DB.names('sqlite_master')).not.toContain('users');
    const right = await post('/migrations/apply', { ...batch, database: 'OTHER_DB' });
    expect(await right.json()).toMatchObject({ applied: [USERS.name] });
  });

  it('undoes no rename in another database than the one that has it', async () => {
    const { databases, live, migrate, post } = await setUpTwo();
    const other = await live('OTHER_DB', 'users.sql');
    await migrate({ ...USERS, name: 'users.sql' });
    await live('DB', USERS.name);
    await migrate(USERS);
    const renamed = await post('/migrations/rename', {
      renames: [{ from: USERS.name, to: 'users.sql' }],
    });
    const { database } = await renamed.json<{ database: string }>();
    expect(database).toBe('DB');
    expect((await post('/rollback', { deploymentId: other.id })).status).toBe(200);

    const undo = await post('/migrations/rename', {
      renames: [{ from: 'users.sql', to: USERS.name }],
      database,
    });

    expect(undo.status).toBe(409);
    expect(await undo.json()).toMatchObject({ error: 'live_database_changed' });
    expect(databases.OTHER_DB.names()).toEqual(['users.sql']);
  });

  it('refuses a restore point of the database that is not live', async () => {
    const { databases, live, migrate, post } = await setUpTwo();
    const first = await live('DB', USERS.name);
    await migrate(USERS);
    await live('OTHER_DB', USERS.name);
    const { restorePoint } = await migrate(USERS);
    const undo = await post('/database/restore', { bookmark: restorePoint });
    const { previousBookmark } = await undo.json<{ previousBookmark: string }>();
    const rollback = await post('/rollback', { deploymentId: first.id });
    expect(rollback.status).toBe(200);

    for (const bookmark of [restorePoint, previousBookmark]) {
      databases.DB.calls.length = 0;
      databases.OTHER_DB.calls.length = 0;
      const response = await post('/database/restore', { bookmark });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: 'bookmark_of_another_database',
        message: expect.stringMatching(/OTHER_DB.* DB/) as string,
      });
      expect([...databases.DB.calls, ...databases.OTHER_DB.calls]).toEqual([]);
    }
  });

  it('compares a rollback with the database that the deployment uses', async () => {
    const { live, migrate, post } = await setUpTwo();
    const first = await live('DB', USERS.name);
    await migrate(USERS);
    await live('OTHER_DB', 'other.sql');
    await migrate({ name: 'other.sql', sql: 'CREATE TABLE other (id)' });

    expect((await post('/rollback', { deploymentId: first.id })).status).toBe(200);
  });
});

describe('with a database that an earlier binding name left behind', () => {
  async function setUpRetired(live: ReadonlyArray<string> | undefined) {
    const database = timeTravelDatabase();
    const reached = recordDatabases(database);
    const context = await setUp(database);
    // The first row, as in a project that renamed its binding.
    await env.db.insert(resources).values({
      id: 'res_renamed',
      project_id: context.project.id,
      type: 'd1',
      cf_id: 'd1-renamed',
      binding_name: 'NEW_DB',
    });
    if (live) {
      await goLive(context.project.id, { bindings: { d1: live } });
    }
    const status = () =>
      app.fetch(
        new Request(`http://localhost/projects/${context.project.id}/migrations`, {
          headers: { Authorization: `Bearer ${context.user.jwt}` },
        }),
        env,
      );
    return { ...context, reached, status };
  }

  it('reads, migrates, renames and restores the one that the live deployment uses', async () => {
    const { reached, status, migrate, post } = await setUpRetired(['NEW_DB']);
    const { restorePoint } = await migrate(USERS);
    const renames = [{ from: USERS.name, to: 'users.sql' }];
    expect((await post('/migrations/rename', { renames })).status).toBe(200);
    expect((await status()).status).toBe(200);
    expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);
    expect([...reached]).toEqual(['d1-renamed']);
  });

  it('touches none when the project has no live deployment to tell them apart', async () => {
    const { reached, status, post } = await setUpRetired(undefined);
    for (const response of [
      await status(),
      await post('/migrations/apply', { migrations: [USERS] }),
      await post('/migrations/rename', { renames: [{ from: USERS.name, to: 'users.sql' }] }),
      await post('/database/restore', { bookmark: '0000-1' }),
    ]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: 'd1_database_ambiguous',
        message: expect.stringContaining('DB, NEW_DB') as string,
      });
    }
    expect([...reached]).toEqual([]);
  });
});

it('fails a batch that was made before a restore removed one of its migrations', async () => {
  const { database, migrate, post } = await setUp();
  const { restorePoint } = await migrate(USERS);
  // Another terminal reads that USERS is applied, and the restore ends before it sends the rest.
  const batch = { migrations: [POSTS], expectedApplied: [USERS.name] };
  expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);

  const response = await post('/migrations/apply', batch);

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: 'applied_migrations_changed',
    missingMigrations: [USERS.name],
  });
  expect(database.names('sqlite_master')).not.toContain('posts');

  // More applied migrations than expected are no problem: the batch skips them.
  await migrate(USERS);
  expect(await (await post('/migrations/apply', batch)).json()).toMatchObject({
    applied: [POSTS.name],
  });
  const again = { migrations: [USERS, POSTS], expectedApplied: [] };
  expect(await (await post('/migrations/apply', again)).json()).toMatchObject({ applied: [] });
});

describe('a rollback after a restore', () => {
  const unconfirmed = (...names: Array<string>) => ({
    status: 409,
    body: { error: 'rollback_migrations_unconfirmed', missingMigrations: names },
  });
  const done = { status: 200 };

  async function setUpRollback(database = timeTravelDatabase()) {
    const context = await setUp(database);
    const { project, post } = context;
    return {
      ...context,
      live: (manifest: object, applied?: ReadonlyArray<string>) =>
        goLive(project.id, manifest, applied),
      restore: async (bookmark: string | undefined) => {
        const response = await post('/database/restore', { bookmark });
        expect(response.status).toBe(200);
        return (await response.json<{ previousBookmark: string }>()).previousBookmark;
      },
      rollback: async ({ id }: { id: string }, confirmed: object = {}) => {
        const response = await post('/rollback', { deploymentId: id, ...confirmed });
        return {
          status: response.status,
          body: await response.json<{ error?: string; message?: string }>(),
        };
      },
    };
  }

  it.each([true, false])(
    'refuses to reuse a name a retained build needs after a restore (named: %s)',
    async (named) => {
      const { database, live, migrate, post, restore, rollback } = await setUpRollback();
      await migrate(USERS);
      const { restorePoint } = await migrate(POSTS);
      const names = [USERS.name, POSTS.name];
      const both = await live(build(names, { named }), named ? undefined : names);
      await live({});
      await restore(restorePoint);

      const response = await post('/migrations/rename', {
        renames: [{ from: USERS.name, to: POSTS.name }],
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'migration_already_exists' });
      expect(database.names()).toEqual([USERS.name]);
      expect(database.names('sqlite_master')).not.toContain('posts');
      expect(await rollback(both)).toMatchObject(unconfirmed(POSTS.name));
    },
  );

  it('checks retries against the database after settling a lost restore response', async () => {
    const { database, project, live, migrate, post, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    const both = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await live({});
    // An earlier restore and undo left both migrations in the saved list.
    await restore(await restore(restorePoint));
    loseRestoreAnswer(database);
    mockCfApi(database.mocks);
    expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(502);
    await expireRestore(project.id);

    const response = await post('/migrations/rename', {
      renames: [{ from: POSTS.name, to: USERS.name }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'ambiguous_migration_rename' });
    expect(await rollback(both)).toMatchObject(unconfirmed(POSTS.name));
  });

  it('remembers that the database is empty after another rollback', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    const older = await live({});
    const newer = await live(build([USERS.name]), [USERS.name]);
    await live(build([USERS.name]), [USERS.name]);
    const { restorePoint } = await migrate(USERS);
    await restore(restorePoint);
    expect(await rollback(newer)).toMatchObject(unconfirmed(USERS.name));

    expect(await rollback(older)).toMatchObject(done);

    expect(await rollback(newer)).toMatchObject(unconfirmed(USERS.name));
    // Once the database has the migration again, the deployment works again.
    await migrate(USERS);
    expect(await rollback(newer)).toMatchObject(done);
  });

  it('checks nothing when no restore ever read the database', async () => {
    const { live, rollback } = await setUpRollback();
    const newer = await live(build([USERS.name]), [USERS.name]);
    await live({});
    expect(await rollback(newer)).toMatchObject(done);
  });

  it('needs no migration that was only applied while the deployment was live', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const first = await live(build([USERS.name]), [USERS.name]);
    const { restorePoint } = await migrate(POSTS);
    await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await restore(restorePoint);

    expect(await rollback(first)).toMatchObject(done);
  });

  it('needs no migration that an undone restore added to the live deployment', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const first = await live(build([USERS.name]), [USERS.name]);
    const { restorePoint } = await migrate(POSTS);
    const second = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    const undo = await restore(restorePoint);
    await rollback(first);
    await restore(undo);
    // The first restore took POSTS from the list of the deployment that was live.
    const applied = { allowDestructive: [POSTS.name] };
    expect(await rollback(second, applied)).toMatchObject(done);
    await restore(restorePoint);

    expect(await rollback(first)).toMatchObject(done);
  });

  it('asks about the deployment that was live during the restore', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const first = await live(build([USERS.name]), [USERS.name]);
    const { restorePoint } = await migrate(POSTS);
    const second = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await restore(restorePoint);
    expect(await rollback(first)).toMatchObject(done);

    expect(await rollback(second)).toMatchObject(unconfirmed(POSTS.name));
    const confirmed = { allowMissingMigrations: [POSTS.name] };
    expect(await rollback(second, confirmed)).toMatchObject(done);
  });

  it('knows a migration that was renamed after the build', async () => {
    const { live, migrate, post, restore, rollback } = await setUpRollback();
    const { restorePoint } = await migrate(USERS);
    const first = await live(build([USERS.name]), [USERS.name]);
    await live(build([USERS.name]), [USERS.name]);
    await restore(restorePoint);
    const renamed = '20260101000000_users.sql';
    await migrate(USERS);
    const rename = await post('/migrations/rename', {
      renames: [{ from: USERS.name, to: renamed }],
    });
    expect(rename.status).toBe(200);

    expect(await rollback(first)).toMatchObject(done);
  });

  it('asks again about a migration that undoing the restore brought back', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const older = await live(build([USERS.name]), [USERS.name]);
    await live(build([USERS.name, DROP.name]), [USERS.name, DROP.name]);
    const { restorePoint } = await migrate(DROP);
    const undo = await restore(restorePoint);
    expect(await rollback(older)).toMatchObject(done);
    await restore(undo);
    await live(build([USERS.name, DROP.name]), [USERS.name, DROP.name]);

    expect(await rollback(older)).toMatchObject({
      status: 400,
      body: { error: 'destructive_rollback', destructiveMigrations: [DROP.name] },
    });
  });

  it('checks no D1 database when PostgreSQL has the migrations of a deployment with both', async () => {
    const { database, live, restore, rollback } = await setUpRollback();
    await restore(database.save());
    const manifest = {
      bindings: { d1: ['DB'], hyperdrive: ['HYPERDRIVE'] },
      migrations: { dialect: 'postgresql', pending: 1, names: ['pg_1.sql'] },
    };
    const first = await live(manifest, ['pg_1.sql']);
    await live(manifest, ['pg_1.sql']);

    expect(await rollback(first)).toMatchObject(done);
  });

  it('checks no D1 database for a deployment that uses PostgreSQL', async () => {
    const { database, live, restore, rollback } = await setUpRollback();
    await restore(database.save());
    const manifest = {
      bindings: { hyperdrive: ['HYPERDRIVE'] },
      migrations: { dialect: 'postgresql', pending: 1 },
    };
    const first = await live(manifest, ['pg_1.sql']);
    await live(manifest, ['pg_1.sql']);

    expect(await rollback(first)).toMatchObject(done);
  });

  it('asks before it rolls back to a build that did not name its migrations', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const older = build([USERS.name], { named: false });
    const first = await live(older, [USERS.name]);
    const { restorePoint } = await migrate(POSTS);
    await live(older, [USERS.name, POSTS.name]);
    await restore(restorePoint);

    const asked = await rollback(first);

    expect(asked).toMatchObject(unconfirmed(POSTS.name));
    // All that a CLI from before this check shows.
    expect(asked.body.message).toContain('update the Void CLI');
    for (const allowMissingMigrations of [[], [USERS.name], [USERS.name, POSTS.name]]) {
      expect(await rollback(first, { allowMissingMigrations })).toMatchObject(
        unconfirmed(POSTS.name),
      );
    }
    expect(await rollback(first, { allowMissingMigrations: 'yes' })).toMatchObject({ status: 400 });
    expect(await rollback(first, { allowMissingMigrations: [POSTS.name] })).toMatchObject(done);
  });

  it('asks before it rolls back to a deployment that skipped its migrations', async () => {
    const { live, migrate, restore, rollback } = await setUpRollback();
    const { restorePoint } = await migrate(USERS);
    // It was live without POSTS, so it may work without it again.
    const skipped = await live(build([POSTS.name], { migrationMode: 'skip' }));
    await live({});
    await restore(restorePoint);

    expect(await rollback(skipped)).toMatchObject(unconfirmed(POSTS.name));
    expect(await rollback(skipped, { allowMissingMigrations: [POSTS.name] })).toMatchObject(done);
  });

  it('accepts the migrations that CLI 1.21.1 confirms for a deployment that skipped one', async () => {
    const { live, migrate, rollback } = await setUpRollback();
    const tags = { name: '003_tags.sql', sql: 'CREATE TABLE tags (id INTEGER)' };
    await migrate(USERS);
    const skipped = await live(build([USERS.name, POSTS.name], { migrationMode: 'skip' }), [
      USERS.name,
    ]);
    await live(build([USERS.name, POSTS.name, tags.name]), [USERS.name]);
    await migrate(POSTS, tags);

    // It only compares the applied lists, which every version of both sides knows.
    const applied = { allowDestructive: [POSTS.name, tags.name] };
    expect(await rollback(skipped, applied)).toMatchObject(done);
  });

  it('can roll back to migrations that SQL recorded under another name', async () => {
    const { database, live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS, POSTS);
    const first = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    database.exec(
      "DELETE FROM _void_migrations; INSERT INTO _void_migrations VALUES ('all.sql', '')",
    );
    await live(build(['all.sql']), ['all.sql']);
    const { restorePoint } = await migrate({ name: 'tags.sql', sql: 'CREATE TABLE tags (id)' });
    await restore(restorePoint);
    const confirmed = { allowDestructive: ['all.sql'] };

    expect(await rollback(first, confirmed)).toMatchObject(unconfirmed(USERS.name, POSTS.name));
    expect(
      await rollback(first, { ...confirmed, allowMissingMigrations: [USERS.name, POSTS.name] }),
    ).toMatchObject(done);
  });

  it('reads the database before it says that a migration is missing', async () => {
    const { database, live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    const both = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await restore(restorePoint);
    // A platform from before the saved list only writes to the database.
    database.exec(
      `${POSTS.sql}; INSERT INTO _void_migrations VALUES ('${POSTS.name}', '2026-01-01T00:00:00Z')`,
    );

    expect(await rollback(both)).toMatchObject(done);
  });

  it('keeps the saved list when it cannot read the database', async () => {
    const { database, live, migrate, restore, rollback } = await setUpRollback();
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    const both = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await live({});
    await restore(restorePoint);
    mockCfApi({ ...database.mocks, queryD1: () => cfError('no such database', 404) });
    expect(await rollback(both)).toMatchObject(unconfirmed(POSTS.name));
  });

  it('waits once, for 5 seconds, when the database does not answer a rollback', async () => {
    const { database, live, migrate, restore, rollback, listDeployments } = await setUpRollback();
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    const both = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await live({});
    await restore(restorePoint);
    let requests = 0;
    mockCfApi({
      ...database.mocks,
      queryD1: (_url, init) => {
        requests++;
        return new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error));
        });
      },
    });
    const start = Date.now();

    const { deployments: listed } = await listDeployments();
    expect(listed.find(({ id }) => id === both.id)).toMatchObject({ unread_database: 'DB' });
    const asked = await rollback(both);
    expect(asked).toMatchObject(unconfirmed(POSTS.name));
    expect(asked.body).toMatchObject({ unreadDatabase: 'DB' });
    expect(requests).toBe(2);
    // This one also compares while it holds the project lock.
    expect(await rollback(both, { allowMissingMigrations: [POSTS.name] })).toMatchObject(done);

    expect(requests).toBe(3);
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 120_000);

  it.each([
    ['', false],
    [' after an earlier one', true],
  ])('keeps the list of a restore%s that a rename settled', async (_, restoredBefore) => {
    const database = timeTravelDatabase();
    const { project, live, migrate, post, restore, rollback } = await setUpRollback(database);
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    const both = await live(build([USERS.name, POSTS.name]), [USERS.name, POSTS.name]);
    await live({});
    if (restoredBefore) {
      await restore(await restore(restorePoint));
    }
    loseRestoreAnswer(database);
    mockCfApi(database.mocks);
    expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(502);
    await expireRestore(project.id);
    const rename = await post('/migrations/rename', {
      renames: [{ from: USERS.name, to: 'users.sql' }],
    });
    expect(rename.status).toBe(200);

    expect(await rollback(both)).toMatchObject(unconfirmed(POSTS.name));
  });
});

it('renames a migration without loading the manifests of 1,000 deployments', async () => {
  const { project, migrate, post } = await setUp();
  await migrate(USERS);
  await env.db.execute(sql`
    INSERT INTO deployments (id, project_id, status, applied_migrations, manifest)
    SELECT 'dpl_' || i, ${project.id}, 'live', ${JSON.stringify([USERS.name])},
      jsonb_build_object('version', 4, 'vars', jsonb_build_object('LARGE', repeat('x', 100000)),
        'migrations', jsonb_build_object('pending', 1, 'names', jsonb_build_array(${USERS.name}::text)))::text
    FROM generate_series(1, 1000) AS i`);
  // A Worker has 128 MB for all of it.
  const parse = vi.spyOn(JSON, 'parse');

  const response = await post('/migrations/rename', {
    renames: [{ from: USERS.name, to: 'users.sql' }],
  });

  expect(response.status).toBe(200);
  expect(parse.mock.calls.reduce((total, [text]) => total + String(text).length, 0)).toBeLessThan(
    1_000_000,
  );
  parse.mockRestore();
  const { rows } = await env.db.execute(sql`
    SELECT count(*)::int AS renamed FROM deployments
    WHERE applied_migrations = '["users.sql"]'
      AND manifest::jsonb -> 'migrations' = '{"pending": 1, "names": ["users.sql"]}'
      AND length(manifest) > 100000`);
  expect(rows).toEqual([{ renamed: 1000 }]);
});

it('releases the lock of a migration that ran at the restored time', async () => {
  const { post, migrate, database } = await setUp();
  await migrate(USERS);
  database.exec(
    "CREATE TABLE _void_migration_lock (name TEXT, attempt_id TEXT); INSERT INTO _void_migration_lock VALUES ('app', 'old')",
  );
  const { restorePoint } = await migrate(POSTS);

  expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);

  expect(database.names('_void_migration_lock')).toEqual([]);
});

it.each([
  ['a deploy is running', 409, 'deployment_in_progress'],
  ['the project is being deleted', 409, 'project_deleting'],
  ['the member may not change its settings', 403, 'forbidden'],
  ['the owner is suspended', 403, 'project_owner_suspended'],
  ['the project has no D1 database', 400, 'd1_database_not_found'],
])('refuses a restore when %s', async (reason, status, error) => {
  const { user, project, database, post } = await setUp();
  let jwt = user.jwt;
  if (error === 'deployment_in_progress') {
    await createTestDeployment(env.db, project.id, 'migrating');
  } else if (error === 'project_deleting') {
    await env.db.update(projects).set({ status: 'deleting' }).where(eq(projects.id, project.id));
  } else if (error === 'forbidden') {
    jwt = (await addMember(project.id, 'reader')).jwt;
  } else if (error === 'project_owner_suspended') {
    jwt = (await addMember(project.id, 'collaborator')).jwt;
    await env.db.update(users).set({ suspended_reason: 'admin' }).where(eq(users.id, user.id));
  } else {
    await env.db.delete(resources).where(eq(resources.project_id, project.id));
  }

  const response = await post('/database/restore', { bookmark: '0000-1' }, jwt);

  expect({ reason, status: response.status }).toEqual({ reason, status });
  expect((await response.json<{ error: string }>()).error).toBe(error);
  expect(database.calls).not.toContain('restore');
});

it.each([
  {},
  { bookmark: '../x' },
  { timestamp: 'soon' },
  { timestamp: '10/11/2026' },
  { timestamp: '2026-10-16T09:30:00' },
  { timestamp: '2026-02-30T00:00:00Z' },
  { bookmark: '0-1', timestamp: '2026-10-16T09:30:00Z' },
])('refuses %j as a restore point', async (body) => {
  const { database, post } = await setUp();
  expect((await post('/database/restore', body)).status).toBe(400);
  expect(database.calls).toEqual([]);
});

it.each([
  [400, 'restore_refused'],
  [429, 'restore_rate_limited'],
])(
  'says when Cloudflare refuses a restore with %i, and lets deploys go on',
  async (status, error) => {
    const database = timeTravelDatabase();
    database.mocks.restoreD1 = () => cfError('not now', status);
    const { project, post, migrate } = await setUp(database);

    const response = await post('/database/restore', { timestamp: '2020-01-01T00:00:00Z' });

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
    expect((await auditEvents(project.id)).at(-1)?.details).toMatchObject({ outcome: 'refused' });
    await migrate(USERS);
  },
);

it('refuses to restore the D1 database of a project that uses PostgreSQL', async () => {
  const { project, database, post } = await setUp();
  const live = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({ manifest: JSON.stringify({ migrations: { dialect: 'postgresql' } }) })
    .where(eq(deployments.id, live.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, project.id));

  const response = await post('/database/restore', { bookmark: '0000-1' });

  expect(response.status).toBe(400);
  expect((await response.json<{ message: string }>()).message).toContain('PostgreSQL');
  expect(database.calls).toEqual([]);
});

it('reads the bookmark again after one failed answer', async () => {
  const database = timeTravelDatabase();
  const { readD1Bookmark } = database.mocks;
  let failed = false;
  database.mocks.readD1Bookmark = (...args) => {
    if (failed) {
      return readD1Bookmark!(...args);
    }
    failed = true;
    return cfError('try again', 500);
  };
  const { migrate } = await setUp(database);
  expect((await migrate(USERS)).restorePoint).toMatch(/^0000-/);
});

it('runs no migration while a restore runs', async () => {
  const database = timeTravelDatabase();
  const { restoreD1 } = database.mocks;
  const during: Array<number> = [];
  const { post, migrate } = await setUp(database);
  const { restorePoint } = await migrate(USERS);
  database.mocks.restoreD1 = async (url) => {
    for (const [path, body] of [
      ['/migrations/apply', { migrations: [POSTS] }],
      ['/migrations/rename', { renames: [{ from: USERS.name, to: 'users.sql' }] }],
      ['/database/restore', { bookmark: restorePoint }],
    ] as const) {
      during.push((await post(path, body)).status);
    }
    return restoreD1!(url);
  };
  mockCfApi(database.mocks);

  expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);

  expect(during).toEqual([409, 409, 409]);
  await migrate(POSTS);
});

it.each(['the next migration', 'the hourly job'])(
  'lets %s correct the records of a restore that stopped, so nothing runs twice',
  async (who) => {
    const database = timeTravelDatabase();
    loseRestoreAnswer(database);
    const { project, post, migrate } = await setUp(database);
    const insert = {
      name: '002_insert.sql',
      sql: "CREATE TABLE plans (name TEXT); INSERT INTO plans VALUES ('free')",
    };
    await migrate(USERS, insert);
    const { restorePoint } = await migrate(POSTS);
    const renamed = { ...insert, name: '20260101000000_insert.sql' };
    await post('/migrations/rename', { renames: [{ from: insert.name, to: renamed.name }] });
    expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(502);
    // Cloudflare may still be restoring.
    expect((await post('/migrations/apply', { migrations: [renamed] })).status).toBe(409);

    await expireRestore(project.id);
    if (who === 'the hourly job') {
      await settleStoppedDatabaseRestores(env.db, env);
    }
    const { applied } = await migrate(USERS, renamed, POSTS);

    expect(applied).toEqual([POSTS.name]);
    expect(database.names('plans')).toEqual(['free']);
  },
);

describe('when a request stops after any of its steps', () => {
  const insert = (name: string, row: string) => ({
    name,
    sql: `CREATE TABLE IF NOT EXISTS ran (name TEXT); INSERT INTO ran VALUES ('${row}')`,
  });
  const [A, B, C] = ['001_a.sql', '002_b.sql', '003_c.sql'];

  /**
   * Stops everything at one of the queries to D1. `when` says whether D1 still ran that one.
   * Returns how many queries there were.
   */
  function stopAt(
    database: ReturnType<typeof timeTravelDatabase>,
    step: number,
    when: 'before' | 'after',
  ) {
    let count = 0;
    mockCfApi({
      ...database.mocks,
      queryD1: async (url, init) => {
        count++;
        const answer =
          count < step || (count === step && when === 'after')
            ? await database.mocks.queryD1!(url, init)
            : undefined;
        return count < step ? answer! : cfError('stopped', 403);
      },
    });
    return () => count;
  }

  /** What has to be the same with and without a stop. */
  async function readState(projectId: string, database: ReturnType<typeof timeTravelDatabase>) {
    const rows = await env.db
      .select({ metadata: resources.metadata })
      .from(resources)
      .where(eq(resources.project_id, projectId));
    const { applied, renames = [] } = rows[0].metadata.migrations as {
      applied?: Array<string>;
      renames?: Array<{ from: string; to: string }>;
    };
    const histories = await env.db
      .select({ applied: deployments.applied_migrations })
      .from(deployments)
      .where(eq(deployments.project_id, projectId));
    return {
      applied: applied && [...applied].sort(),
      renames: renames.map(({ from, to }) => `${from} ${to}`),
      histories: histories.map((row) => (JSON.parse(row.applied ?? '[]') as Array<string>).sort()),
      names: database.names(),
      ran: database.names('ran'),
    };
  }

  it.each<[string, { known: boolean; older: boolean; points: 'first' | 'both' }]>([
    ['a bookmark', { known: true, older: false, points: 'first' }],
    ['an unknown bookmark', { known: false, older: false, points: 'first' }],
    ['an unknown bookmark with both migrations', { known: false, older: false, points: 'both' }],
    ['a bookmark from before an upgrade', { known: false, older: true, points: 'first' }],
    ['one with both from before an upgrade', { known: false, older: true, points: 'both' }],
  ])(
    'ends as if a restore to %s had not stopped',
    async (_, { known, older, points: from }) => {
      const run = async (step: number, when: 'before' | 'after') => {
        await clearTables(env.db);
        const context = await setUp();
        const { project, database, post, migrate } = context;
        await createTestDeployment(env.db, project.id, 'live');
        await migrate(insert(A, 'a'));
        const first = database.save();
        const { restorePoint } = await migrate(insert(B, 'b'));
        const both = database.save();
        for (const [name, to] of [
          [B, C],
          [A, B],
        ]) {
          if (older) {
            await renameOnOlderPlatform(context, name, to);
          } else {
            const renames = [{ from: name, to }];
            expect((await post('/migrations/rename', { renames })).status).toBe(200);
          }
        }
        const queries = stopAt(database, step, when);
        const point = from === 'both' ? both : known ? restorePoint : first;
        expect((await post('/database/restore', { bookmark: point })).status).toBe(200);
        const total = queries();
        mockCfApi(database.mocks);
        await expireRestore(project.id);
        await settleStoppedDatabaseRestores(env.db, env);
        const settled = await readState(project.id, database);
        await migrate(insert(B, 'a'), insert(C, 'b'));
        return { total, settled, migrated: await readState(project.id, database) };
      };
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { setTimeout: wait } = globalThis;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((later: () => void, ms?: number) =>
        wait(later, ms! < 5000 ? 0 : ms)) as typeof setTimeout);

      const { total, ...expected } = await run(Infinity, 'before');
      expect(expected.settled.names).toEqual(from === 'both' ? [B, C] : [B]);
      expect(expected.migrated.ran).toEqual(['a', 'b']);
      expect(total).toBeGreaterThan(3);
      for (let step = 1; step <= total; step++) {
        for (const when of ['before', 'after'] as const) {
          const { settled, migrated } = await run(step, when);
          expect({ step, when, settled, migrated }).toEqual({ step, when, ...expected });
        }
      }
    },
    120_000,
  );

  it('finishes renames that stopped when they run again', async () => {
    const run = async (step: number, when: 'before' | 'after') => {
      await clearTables(env.db);
      const { project, database, post, migrate } = await setUp();
      await createTestDeployment(env.db, project.id, 'live');
      await migrate(insert(A, 'a'), insert(B, 'b'));
      const { restorePoint } = await migrate(insert('100_z.sql', 'z'));
      const renames = [
        { from: B, to: 'b.sql' },
        { from: A, to: 'a.sql' },
      ];
      const queries = stopAt(database, step, when);
      await post('/migrations/rename', { renames });
      const total = queries();
      mockCfApi(database.mocks);
      // Reads what D1 has first, so nothing else says that a rename happened.
      expect((await post('/database/restore', { bookmark: database.save() })).status).toBe(200);
      expect((await post('/migrations/rename', { renames })).status).toBe(200);
      const renamed = await readState(project.id, database);
      expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);
      return { total, renamed, restored: await readState(project.id, database) };
    };
    const { total, ...expected } = await run(Infinity, 'before');
    expect(expected.restored.names).toEqual(['a.sql', 'b.sql']);
    for (let step = 1; step <= total; step++) {
      for (const when of ['before', 'after'] as const) {
        const { renamed, restored } = await run(step, when);
        expect({ step, when, renamed, restored }).toEqual({ step, when, ...expected });
      }
    }
  }, 120_000);
});

it('restores a database at its size limit, and lets migrations go on', async () => {
  const context = await setUp();
  const { project, database, post, migrate } = context;
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  const { restoreD1 } = database.mocks;
  mockCfApi({
    ...database.mocks,
    restoreD1: (url, init) => {
      const answer = restoreD1!(url, init);
      database.exec('PRAGMA max_page_count = 1');
      return answer;
    },
  });

  const restored = await post('/database/restore', { bookmark: restorePoint });

  expect(await restored.json()).toMatchObject({ applied: [USERS.name] });
  await expireRestore(project.id);
  const batch = await post('/migrations/apply', {
    migrations: [{ name: '003_free.sql', sql: '-- void:allow-destructive\nDELETE FROM users' }],
  });
  expect(batch.status).toBe(200);
});

it('keeps the order of renames when the answer to one was lost before a restore', async () => {
  const { database, post, migrate } = await setUp();
  await migrate(USERS, POSTS);
  const start = database.save();
  const rename = (from: string, to: string) =>
    post('/migrations/rename', { renames: [{ from, to }] });
  const restore = async (bookmark: string) => {
    const response = await post('/database/restore', { bookmark });
    return response.json<{ applied: Array<string>; previousBookmark: string }>();
  };
  mockCfApi({
    ...database.mocks,
    queryD1: async (url, init) => {
      const answer = await database.mocks.queryD1!(url, init);
      return String(init?.body).includes('UPDATE _void_migrations') ? cfError('lost', 403) : answer;
    },
  });
  expect((await rename(USERS.name, 'users.sql')).status).toBe(500);
  mockCfApi(database.mocks);

  const { previousBookmark } = await restore(start);
  expect((await rename(POSTS.name, 'posts.sql')).status).toBe(200);
  await restore(previousBookmark);
  expect((await rename(USERS.name, 'users.sql')).status).toBe(200);
  const { applied } = await restore(previousBookmark);

  expect(applied).toEqual(['posts.sql', 'users.sql']);
  expect(database.names()).toEqual(['posts.sql', 'users.sql']);
});

it.each([
  ['a rate limit', 429, { restoreD1: () => cfError('not now', 429) }],
  ['a refusal', 400, { restoreD1: () => cfError('bookmark expired', 400) }],
  ['no bookmark', 502, { readD1Bookmark: () => cfError('not now', 403) }],
] satisfies Array<[string, number, Partial<CfApiMocks>]>)(
  'keeps deploys waiting for an unconfirmed restore after a retry gets %s',
  async (_, status, refusal) => {
    const database = timeTravelDatabase();
    loseRestoreAnswer(database);
    const { project, post, migrate } = await setUp(database);
    await migrate(USERS);
    const { restorePoint } = await migrate(POSTS);
    expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(502);

    mockCfApi({ ...database.mocks, ...refusal });
    const retry = await post('/database/restore', { bookmark: restorePoint });
    expect(retry.status).toBe(status);

    // The first restore may still be running.
    mockCfApi(database.mocks);
    expect((await post('/migrations/apply', { migrations: [POSTS] })).status).toBe(409);
    // The first restore did happen, so it can't say that the database is unchanged.
    expect((await retry.json<{ message: string }>()).message).toContain(
      'An earlier restore may have finished, so check the data.',
    );

    await expireRestore(project.id);
    expect((await migrate(USERS, POSTS)).applied).toEqual([POSTS.name]);
  },
);

it('gives every stopped restore its turn when 20 databases cannot be read', async () => {
  const database = timeTravelDatabase();
  const reached = recordDatabases(database);
  const { queryD1 } = database.mocks;
  database.mocks.queryD1 = (url, init) => {
    const answer = queryD1!(url, init);
    return url.includes('d1-lost-') ? cfError('no such database', 404) : answer;
  };
  const { user, project } = await setUp(database);
  for (let index = 0; index < 20; index++) {
    const lost = await createTestProject(env.db, user.id, `lost-${index}`);
    await env.db.transaction((tx) => startDatabaseRestore(tx, lost.id, `d1-lost-${index}`));
    await expireRestore(lost.id);
  }
  await env.db.transaction((tx) => startDatabaseRestore(tx, project.id, 'd1-time-travel'));
  await expireRestore(project.id);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // Each unreadable database waits 3.5 seconds for its retries.
  const { setTimeout: wait } = globalThis;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
    wait(run, ms! < 5000 ? 0 : ms)) as typeof setTimeout);

  await settleStoppedDatabaseRestores(env.db, env);
  expect(reached).not.toContain('d1-time-travel');
  await settleStoppedDatabaseRestores(env.db, env);

  expect(reached).toContain('d1-time-travel');
});

it('does not count a restore as a deployment of its owner', async () => {
  const { user, project } = await setUp();
  await goLive(project.id);
  expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
  await env.db.transaction((tx) => startDatabaseRestore(tx, project.id, 'd1-time-travel'));
  expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
});

const DEPLOY = {
  manifest: { version: 3, assetManifestVersion: 2, bindings: {} },
  assetManifest: {},
  workerFiles: { 'index.js': btoa("export default { fetch() { return new Response('ok'); } }") },
};

it('tells a deploy, a rollback and a second restore how long a restore can take', async () => {
  const { project, post, migrate } = await setUp();
  const { restorePoint } = await migrate(USERS);
  const live = await createTestDeployment(env.db, project.id, 'live');
  const older = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({ retained: true, manifest: JSON.stringify({ version: 4, type: 'void' }) })
    .where(eq(deployments.id, older.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, project.id));
  await env.db.transaction((tx) => startDatabaseRestore(tx, project.id, 'd1-time-travel'));

  for (const [path, body] of [
    ['/deploy', DEPLOY],
    ['/rollback', { deploymentId: older.id }],
    ['/database/restore', { bookmark: restorePoint }],
  ] as const) {
    const response = await post(path, body);
    // Without `deployment`: the CLI would offer to cancel it, which can't end a restore.
    expect({ path, status: response.status, body: await response.json() }).toEqual({
      path,
      status: 409,
      body: {
        ok: false,
        error: 'deployment_in_progress',
        message:
          "This project's database is being restored. Try again when the restore ends, usually within 10 minutes.",
      },
    });
  }
});

it('says why a deploy cannot read a restored database', async () => {
  const { project, database, post, migrate } = await setUp();
  await migrate(USERS);
  await env.db.transaction((tx) => startDatabaseRestore(tx, project.id, 'd1-time-travel'));
  await expireRestore(project.id);

  mockCfApi({ ...database.mocks, queryD1: () => cfError('D1 is overloaded', 400) });
  const response = await post('/deploy', DEPLOY);
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    error: 'restored_database_unreadable',
    message: expect.stringMatching(
      /^After a restore, Void could not read which migrations the database has\. Try again\. Cloudflare: .*D1 is overloaded\.$/,
    ) as string,
  });

  mockCfApi(database.mocks);
  await migrate(USERS, POSTS);
});

it('returns the undo bookmark when the answer to a restore is lost', async () => {
  const database = timeTravelDatabase();
  loseRestoreAnswer(database);
  const { project, post, migrate } = await setUp(database);
  const { restorePoint } = await migrate(USERS);

  const response = await post('/database/restore', { bookmark: restorePoint });

  expect(response.status).toBe(502);
  const body = await response.json<{ error: string; previousBookmark: string }>();
  expect(body.error).toBe('restore_unconfirmed');
  expect((await auditEvents(project.id)).at(-1)?.details).toMatchObject({
    outcome: 'unconfirmed',
    previousBookmark: body.previousBookmark,
  });
  expect((await post('/database/restore', { bookmark: body.previousBookmark })).status).toBe(200);
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([USERS.name]);
});

it('knows whether a database has every migration of a build', async () => {
  const { migrate, database } = await setUp();
  const hash = 'sha256:abc';
  const applied = () => isMigrationListApplied(env, 'd1-time-travel', { migrationListHash: hash });
  // No run recorded yet, so the table does not exist.
  expect(await applied()).toBe(false);

  await migrate(USERS);
  database.exec(
    `CREATE TABLE _void_migration_attempts (migration_list_hash TEXT, planned_names_json TEXT);
     INSERT INTO _void_migration_attempts VALUES ('${hash}', '["${USERS.name}","${POSTS.name}"]')`,
  );
  expect(await applied()).toBe(false);
  await migrate(POSTS);
  expect(await applied()).toBe(true);
  expect(
    await isMigrationListApplied(env, 'd1-time-travel', { migrationListHash: 'sha256:other' }),
  ).toBe(false);
});

it('knows that a database has every migration of a build that ran without the Worker', async () => {
  const { migrate } = await setUp();
  const names = [USERS.name, POSTS.name];
  const applied = () =>
    isMigrationListApplied(env, 'd1-time-travel', { migrationListHash: 'sha256:abc', names });
  // `void db migrate --remote` keeps no `_void_migration_attempts`.
  await migrate(USERS);
  expect(await applied()).toBe(false);
  await migrate(POSTS);
  expect(await applied()).toBe(true);
});
