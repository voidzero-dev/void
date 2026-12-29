import { readFile } from 'node:fs/promises';
import type { PGlite } from '@electric-sql/pglite';
import { getPlatformRuntimeDirectory, readPlatformRuntimeManifest } from '@void/platform/installer';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import {
  assertRollbackSafe,
  claimPlatformDatabase,
  removedRollbackProtocols,
} from '../../src/cli/platform-installer-database.ts';
import { acquirePlatformDatabaseLifecycleLock } from '../../src/cli/platform-installer.ts';
import type { PlatformDatabaseLifecycleLock } from '../../src/cli/platform-installer.ts';

const mocks = vi.hoisted(() => ({ pool: vi.fn() }));
vi.mock('pg', () => ({ Pool: mocks.pool }));
let database: PGlite;
let lock: PlatformDatabaseLifecycleLock | undefined;
let queries: Array<string>;

beforeEach(async () => {
  database = await createTestPostgres();
  queries = [];
  mocks.pool.mockImplementation(function MockPool() {
    const query = async (sql: string, values?: Array<unknown>) => {
      queries.push(sql);
      // PGlite has one session and no advisory locks. All ownership, migration,
      // checkpoint, and protocol SQL still runs against real PostgreSQL.
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      return pgQueryConnection(database).query(sql, values);
    };
    return {
      connect: async () => ({ query, on: () => {}, release: () => {} }),
      on: () => {},
      query,
      end: async () => {},
    };
  });
}, 30_000);
afterEach(async () => {
  await lock?.();
  lock = undefined;
  await database.close();
});

it('preserves every database lifecycle capability through the pool wrapper on install and resume', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  lock = await acquirePlatformDatabaseLifecycleLock(url, 'test-install', 'test-owner');
  expect(lock.prepareSandboxDrain).toBeTypeOf('function');
  expect(lock.verifyDatabase).toBeTypeOf('function');
  expect(lock.checkpoint).toBeTypeOf('function');
  expect(lock.requiredSafetyProtocols).toEqual({ sandboxDrain: 0 });
  const runtime = readPlatformRuntimeManifest();
  const directory = getPlatformRuntimeDirectory();
  await lock.prepareDatabase!(directory, runtime.database, null, false);
  const checkpoint = await lock.prepareSandboxDrain!(2);
  expect(checkpoint).toMatchObject({ admissionProtocol: 2, state: 'complete' });
  await expect(lock.verifyDatabase!(directory, runtime.database)).resolves.toBeUndefined();
  await lock();
  lock = undefined;
  expect(queries.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(true);

  lock = await acquirePlatformDatabaseLifecycleLock(url, 'test-install', 'test-owner');
  expect(lock.requiredSafetyProtocols).toEqual({ sandboxDrain: 2 });
  expect(await lock.prepareSandboxDrain!(2)).toEqual(checkpoint);
  await expect(lock.verifyDatabase!(directory, runtime.database)).resolves.toBeUndefined();
}, 30_000);

it('reads the connection slots left for roles without SUPERUSER', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  lock = await acquirePlatformDatabaseLifecycleLock(url, 'test-install', 'test-owner');
  const settings = await database.query<{ max: number; superuser: number; reserved: number }>(
    `SELECT current_setting('max_connections')::int AS "max",
            current_setting('superuser_reserved_connections')::int AS "superuser",
            COALESCE(current_setting('reserved_connections', true), '0')::int AS "reserved"`,
  );
  const { max, superuser, reserved } = settings.rows[0];
  expect(max).toBeGreaterThan(superuser + reserved);
  await expect(lock.readConnectionSlots!()).resolves.toBe(max - superuser - reserved);
}, 30_000);

it('refuses leftover migration history before claiming and still resumes its own claim', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await database.exec(`
    CREATE SCHEMA "drizzle";
    CREATE TABLE "drizzle"."__drizzle_migrations" ("id" serial PRIMARY KEY, "hash" text NOT NULL);
  `);
  await expect(claimPlatformDatabase(url, 'test-install', 'test-owner')).rejects.toThrow(
    'non-empty PostgreSQL database (found drizzle.__drizzle_migrations)',
  );
  const claim = await database.query(
    `SELECT to_regclass('"__void_platform_installation"')::text AS "relation"`,
  );
  expect(claim.rows).toEqual([{ relation: null }]);

  // A resumed installation has already claimed the database and written its
  // own migration history; the matching claim must still be accepted.
  await database.exec(`DROP SCHEMA "drizzle" CASCADE`);
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  lock = await acquirePlatformDatabaseLifecycleLock(url, 'test-install', 'test-owner');
  const runtime = readPlatformRuntimeManifest();
  await lock.prepareDatabase!(getPlatformRuntimeDirectory(), runtime.database, null, false);
  await lock();
  lock = undefined;
  await expect(claimPlatformDatabase(url, 'test-install', 'test-owner')).resolves.toBeUndefined();
}, 30_000);

it('tells a reinstall on the same database to use a new empty database', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  // Uninstall leaves the claim and the data, and a reinstall gets a new owner.
  await expect(claimPlatformDatabase(url, 'test-install', 'next-owner')).rejects.toThrow(
    'platform: This PostgreSQL database is already claimed by Void platform installation test-install. Uninstall keeps the database and its data, so use a dedicated empty database for each installation.',
  );
}, 30_000);

it('turns a dropped lifecycle lock connection into a clear failure instead of a crash', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  const { EventEmitter } = await import('node:events');
  const pool = new EventEmitter();
  const client = new EventEmitter();
  let dropped = false;
  const releases: Array<unknown> = [];
  const query = async (sql: string, values?: Array<unknown>) => {
    queries.push(sql);
    if (dropped) {
      throw new Error('Client has encountered a connection error and is not queryable');
    }
    if (sql.includes('pg_try_advisory_lock')) {
      return { rows: [{ acquired: true }] };
    }
    return pgQueryConnection(database).query(sql, values);
  };
  mocks.pool.mockImplementation(function MockPool() {
    return Object.assign(pool, {
      connect: async () =>
        Object.assign(client, {
          query,
          release: (error?: unknown) => releases.push(error),
        }),
      end: async () => {},
    });
  });
  lock = await acquirePlatformDatabaseLifecycleLock(url, 'test-install', 'test-owner');
  const runtime = readPlatformRuntimeManifest();
  const directory = getPlatformRuntimeDirectory();
  await lock.prepareDatabase!(directory, runtime.database, null, false);

  // pg emits 'error' on a checked-out client when the server resets its socket,
  // for example while the upgrade is deploying Workers and the client is idle.
  const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  dropped = true;
  expect(() => client.emit('error', reset)).not.toThrow();
  // The pool reports idle client errors on itself.
  expect(() => pool.emit('error', reset)).not.toThrow();

  const lost =
    'platform: The PostgreSQL connection that holds the lifecycle lock was closed (read ECONNRESET). Rerun the command to continue.';
  await expect(lock.verifyDatabase!(directory, runtime.database)).rejects.toThrow(lost);
  await expect(lock.readAdministratorSetup!()).rejects.toThrow(lost);

  // The server ends the session lock with the connection, so release only
  // closes the broken client and the pool.
  queries = [];
  await expect(lock()).resolves.toBeUndefined();
  lock = undefined;
  expect(queries).toEqual([]);
  expect(releases).toEqual([reset]);
}, 30_000);

it('allows downgrades without feature flag support once the last app and pending cleanup job are gone', async () => {
  await database.exec(`
    CREATE TABLE resources (type text);
    CREATE TABLE project_cleanup_jobs (kind text, payload jsonb);
    INSERT INTO resources VALUES ('kv'), ('flagship');
    INSERT INTO project_cleanup_jobs VALUES ('cf-resource', '{"type":"flagship"}');
  `);
  const check = () => assertRollbackSafe({ query: (text) => database.query(text) }, ['flagship']);
  await expect(check()).rejects.toThrow('feature flag resources');
  await database.exec("DELETE FROM resources WHERE type='flagship'");
  await expect(check()).rejects.toThrow('feature flag resources');
  await database.exec('DELETE FROM project_cleanup_jobs');
  await expect(check()).resolves.toBeUndefined();
});

it('allows an additive schema rollback until a Workflow, cleanup job or saved Workflow plan requires the new runtime', async () => {
  await database.exec(`
    CREATE TABLE resources (type text);
    CREATE TABLE project_cleanup_jobs (kind text, payload jsonb);
    CREATE TABLE platform_settings (key text, value jsonb);
  `);
  const check = () =>
    assertRollbackSafe({ query: (text) => database.query(text) }, ['managedWorkflows']);
  await check();
  await database.exec("INSERT INTO resources VALUES ('workflow')");
  await expect(check()).rejects.toThrow('supports managed Workflows');
  await database.exec(
    'DELETE FROM resources; INSERT INTO project_cleanup_jobs VALUES (\'cf-resource\',\'{"type":"workflow"}\')',
  );
  await expect(check()).rejects.toThrow('supports managed Workflows');
  await database.exec(
    'DELETE FROM project_cleanup_jobs; INSERT INTO platform_settings VALUES (\'plans:catalog\',\'{"plans":[{"limits":{"workflowsPerProject":3}}]}\')',
  );
  await expect(check()).rejects.toThrow('supports managed Workflows');
  await database.exec('DELETE FROM platform_settings');
  await check();
});

it('refuses a rollback past custom domain routes until every removed domain is checked', async () => {
  const guide = await readFile(
    new URL('../../../../docs/guide/platform/installation/uninstall.md', import.meta.url),
    'utf8',
  );
  const statements = [...guide.matchAll(/```sql\s+([\s\S]*?)```/g)].map(([, sql]) => sql);
  expect(statements).toHaveLength(2);
  const [list, remove] = statements;
  await database.exec(`
    CREATE TABLE domains (id text);
    CREATE TABLE project_cleanup_jobs (kind text, payload jsonb, last_error text);
    INSERT INTO domains VALUES ('dom_1');
    INSERT INTO project_cleanup_jobs VALUES
      ('worker', '{"name":"w"}', 'other'),
      ('project-domain', '{"assignment":"dom_1","hostname":"used.example.dev"}', NULL);
  `);
  const check = () =>
    assertRollbackSafe(
      pgQueryConnection(database),
      removedRollbackProtocols({ sandboxSizeLimit: 1 }, [
        { customDomainRoutes: 1, projectDomains: 1 },
      ]),
    );
  await check();
  await database.exec(
    `INSERT INTO project_cleanup_jobs VALUES ('custom-domain-route', '{"hostname":"shop.example.com"}', NULL)`,
  );
  await expect(check()).rejects.toThrow(/within 75 minutes .*#custom-domain-route-jobs\.$/);
  await database.exec(
    "UPDATE project_cleanup_jobs SET last_error = 'Forbidden' WHERE kind = 'custom-domain-route'",
  );
  await expect(check()).rejects.toThrow('Last error: Forbidden');

  // The way out in the guide, for a platform that doesn't run the job any more.
  await database.exec(
    `INSERT INTO project_cleanup_jobs VALUES ('project-domain', '{"assignment":"dom_0","hostname":"old.example.dev"}', NULL)`,
  );
  expect((await database.query(list)).rows).toEqual([
    { kind: 'custom-domain-route', domain: 'shop.example.com', last_error: 'Forbidden' },
    { kind: 'project-domain', domain: 'old.example.dev', last_error: null },
  ]);
  await database.exec(remove);
  await check();
  expect((await database.query('SELECT kind FROM project_cleanup_jobs')).rows).toEqual([
    { kind: 'worker' },
    { kind: 'project-domain' },
  ]);
});

it('refuses a rollback past project domains only while a removed one is left to clean up', async () => {
  await database.exec(`
    CREATE TABLE domains (id text);
    CREATE TABLE project_cleanup_jobs (kind text, payload jsonb, last_error text);
    INSERT INTO domains VALUES ('dom_1');
    INSERT INTO project_cleanup_jobs VALUES ('project-domain', '{"assignment":"dom_1"}', NULL);
  `);
  const check = () =>
    assertRollbackSafe(
      pgQueryConnection(database),
      removedRollbackProtocols({ sandboxSizeLimit: 1 }, [{ projectDomains: 1 }]),
    );
  // A project still has the domain, and an older runtime can go on serving it.
  await check();
  await database.exec('DELETE FROM domains');
  await expect(check()).rejects.toThrow('separate domains that were removed from projects');
  await database.exec('DELETE FROM project_cleanup_jobs');
  await check();
});

it('refuses a rollback past project limits only while the catalog saves one', async () => {
  await database.exec('CREATE TABLE platform_settings (key text, value jsonb)');
  const check = () =>
    assertRollbackSafe(
      { query: (text, values) => database.query(text, values as Array<unknown>) },
      ['projectLimits'],
    );
  await check();
  // Plans at their default omit the limit, so a catalog without changes stays readable.
  await database.exec(
    `INSERT INTO platform_settings VALUES ('plans:catalog', '{"plans":[{"id":"standard","limits":{"requestsPerMonth":1}},{"id":"employee","limits":{"maxProjects":20}}]}')`,
  );
  await expect(check()).rejects.toThrow(
    'The rollback runtime cannot read the project, resource or Sandbox snapshot limits saved on these plans: employee (maxProjects is 20, default 0).',
  );
  await database.exec(
    `UPDATE platform_settings SET value = '{"plans":[{"id":"team","limits":{"resourcesPerProject":5}}]}'`,
  );
  await expect(check()).rejects.toThrow(
    'saved on these plans: team (resourcesPerProject is 5, default 0).',
  );
  await database.exec(
    `UPDATE platform_settings SET value = '{"plans":[{"id":"employee","limits":{"requestsPerMonth":1}}]}'`,
  );
  await check();
});

it('refuses a rollback past Sandbox size limits while a plan has one', async () => {
  await database.exec('CREATE TABLE platform_settings (key text, value jsonb)');
  const check = () =>
    assertRollbackSafe({ query: (text) => database.query(text) }, ['sandboxSizeLimit']);
  const save = (plans: Array<Record<string, unknown>>) =>
    database.query('INSERT INTO platform_settings VALUES ($1, $2)', [
      'plans:catalog',
      JSON.stringify({ plans }),
    ]);
  await check();
  await save([{ id: 'standard' }, { id: 'pro', sandboxMaxInstanceType: 'standard-4' }]);
  await check();
  for (const max of ['standard-2', 'none']) {
    await database.exec('DELETE FROM platform_settings');
    await save([{ id: 'standard' }, { id: 'pro', sandboxMaxInstanceType: max }]);
    await expect(check()).rejects.toThrow('A plan on this installation limits the Sandbox size');
  }
});

it('refuses a rollback past Sandbox snapshot limits only while the catalog saves one', async () => {
  await database.exec('CREATE TABLE platform_settings (key text, value jsonb)');
  const check = (flags: Parameters<typeof assertRollbackSafe>[1]) =>
    assertRollbackSafe(
      { query: (text, values) => database.query(text, values as Array<unknown>) },
      flags,
    );
  await database.exec(
    `INSERT INTO platform_settings VALUES ('plans:catalog', '{"plans":[{"id":"sponsored","limits":{"requestsPerMonth":1}},{"id":"sponsored-capped","limits":{"sandboxMaxSnapshotBytes":5000000000}},{"id":"team","limits":{"maxProjects":4}}]}')`,
  );
  // A runtime that reads project limits but not snapshot limits fails on the capped plan only.
  await expect(check(['sandboxSnapshotLimits'])).rejects.toThrow(
    'The rollback runtime cannot read the project, resource or Sandbox snapshot limits saved on these plans: sponsored-capped (sandboxMaxSnapshotBytes is 5000000000, default 20000000000).',
  );
  // A runtime from before both reads neither.
  await expect(check(['projectLimits', 'sandboxSnapshotLimits'])).rejects.toThrow(
    'saved on these plans: sponsored-capped (sandboxMaxSnapshotBytes is 5000000000, default 20000000000), team (maxProjects is 4, default 0).',
  );
  await database.exec(
    `UPDATE platform_settings SET value = '{"plans":[{"id":"team","limits":{"maxProjects":4}}]}'`,
  );
  await check(['sandboxSnapshotLimits']);
});
