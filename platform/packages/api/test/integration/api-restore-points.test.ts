import { copyFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { getProjectMigrationNames } from '../../src/db.ts';
import app from '../../src/index.ts';
import {
  settleStoppedDatabaseRestores,
  startDatabaseRestore,
} from '../../src/migrations/database-restore.ts';
import { isMigrationListApplied } from '../../src/migrations/time-travel.ts';
import {
  deployments,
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
  const migrate = async (...migrations: Array<{ name: string; sql: string }>) => {
    const response = await post('/migrations/apply', { migrations });
    expect(response.status).toBe(200);
    return response.json<{ applied: Array<string>; restorePoint?: string }>();
  };
  return { user, project, database, post, migrate };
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

const USERS = { name: '001_users.sql', sql: 'CREATE TABLE users (id INTEGER)' };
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

it('restores the database and the records of its migrations, and can be undone', async () => {
  const { user, project, database, post, migrate } = await setUp();
  const deployment = await createTestDeployment(env.db, project.id, 'live');
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([USERS.name, POSTS.name]);

  const response = await post('/database/restore', { bookmark: restorePoint });
  expect(response.status).toBe(200);
  const restored = await response.json<{ applied: Array<string>; previousBookmark: string }>();
  expect(restored.applied).toEqual([USERS.name]);
  expect(database.names('sqlite_master')).not.toContain('posts');
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([USERS.name]);
  const [live] = await env.db.select().from(deployments).where(eq(deployments.id, deployment.id));
  expect(JSON.parse(live.applied_migrations!)).toEqual([USERS.name]);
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
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([USERS.name, POSTS.name]);
});

it('keeps the new name of a migration renamed after the restored point', async () => {
  const { project, post, migrate, database } = await setUp();
  await createTestDeployment(env.db, project.id, 'live');
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  const renamed = '20260101000000_users.sql';
  const rename = await post('/migrations/rename', { renames: [{ from: USERS.name, to: renamed }] });
  expect(rename.status).toBe(200);

  const response = await post('/database/restore', { bookmark: restorePoint });

  expect(await response.json()).toMatchObject({ applied: [renamed] });
  expect(database.names()).toEqual([renamed]);
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([renamed]);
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

it('refuses to roll back to a deployment that needs a migration the restore removed', async () => {
  const { project, post, migrate } = await setUp();
  const newer = await createTestDeployment(env.db, project.id, 'live');
  const live = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({
      retained: true,
      manifest: JSON.stringify({ version: 4, type: 'void' }),
      applied_migrations: JSON.stringify([USERS.name, POSTS.name]),
    })
    .where(eq(deployments.id, newer.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, project.id));
  await migrate(USERS);
  const { restorePoint } = await migrate(POSTS);
  expect((await post('/database/restore', { bookmark: restorePoint })).status).toBe(200);

  const response = await post('/rollback', { deploymentId: newer.id });

  expect(response.status).toBe(409);
  const body = await response.json<{ message: string }>();
  expect(body).toMatchObject({
    error: 'rollback_migrations_missing',
    missingMigrations: [POSTS.name],
  });
  expect(body.message).toContain(`needs: ${POSTS.name}. Roll back`);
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
  const applied = () => isMigrationListApplied(env, 'd1-time-travel', hash);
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
  expect(await isMigrationListApplied(env, 'd1-time-travel', 'sha256:other')).toBe(false);
});
