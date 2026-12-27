import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { getProjectMigrationNames } from '../../src/db.ts';
import app from '../../src/index.ts';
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
      sqlite = new DatabaseSync(join(folder, bookmark!));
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
  const [event] = await env.db
    .select()
    .from(projectAuditEvents)
    .where(eq(projectAuditEvents.project_id, project.id));
  expect(event).toMatchObject({
    action: 'database_restored',
    actor_user_id: user.id,
    details: { restoredTo: restorePoint, previousBookmark: restored.previousBookmark },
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

it.each([{}, { bookmark: '../x' }, { timestamp: 'soon' }, { bookmark: '0-1', timestamp: '2026' }])(
  'refuses %j as a restore point',
  async (body) => {
    const { database, post } = await setUp();
    expect((await post('/database/restore', body)).status).toBe(400);
    expect(database.calls).toEqual([]);
  },
);

it('says when Cloudflare refuses a restore, and records nothing', async () => {
  const database = timeTravelDatabase();
  database.mocks.restoreD1 = () => cfError('bookmark is too old', 400);
  const { project, post } = await setUp(database);

  const response = await post('/database/restore', { timestamp: '2020-01-01T00:00:00Z' });

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'restore_refused' });
  expect(
    await env.db
      .select()
      .from(projectAuditEvents)
      .where(eq(projectAuditEvents.project_id, project.id)),
  ).toEqual([]);
});

it('returns the way back when the answer to a restore is lost', async () => {
  const database = timeTravelDatabase();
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
  const { project, post, migrate } = await setUp(database);
  const { restorePoint } = await migrate(USERS);

  const response = await post('/database/restore', { bookmark: restorePoint });

  expect(response.status).toBe(502);
  const body = await response.json<{ error: string; previousBookmark: string }>();
  expect(body.error).toBe('restore_unconfirmed');
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([]);
  expect((await post('/database/restore', { bookmark: body.previousBookmark })).status).toBe(200);
  expect(await getProjectMigrationNames(env.db, project.id)).toEqual([USERS.name]);
  const events = await env.db
    .select({ action: projectAuditEvents.action })
    .from(projectAuditEvents)
    .orderBy(asc(projectAuditEvents.created_at));
  expect(events).toHaveLength(2);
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
