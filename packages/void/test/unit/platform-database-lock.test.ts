import type { PGlite } from '@electric-sql/pglite';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
} from '@void/platform';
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

/** A record without `featureSettings`, as a CLI from before them saves it. */
async function saveInstallationRecord(platformVersion: string) {
  const record = createPlatformInstallationManifest({
    account: { id: 'account', name: 'Account' },
    createdAt: '2026-10-05T00:00:00.000Z',
    deployment: createPlatformDeploymentManifest({
      application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
      displayName: 'Example',
      installationSlug: 'example',
    }),
    id: 'test-install',
    ownershipNonce: '0123456789abcdef0123456789abcdef',
    platformVersion,
  });
  await database.exec(
    'ALTER TABLE __void_platform_installation ADD COLUMN IF NOT EXISTS lifecycle_manifest jsonb',
  );
  await database.query('UPDATE __void_platform_installation SET lifecycle_manifest = $1', [
    JSON.stringify(record),
  ]);
}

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

it.each([
  ['flagship', 'flagship', ['cf-resource'], 'feature flags'],
  ['vectorize', 'vectorize', ['cf-resource'], 'Vectorize indexes'],
  ['pipelines', 'pipeline', ['cf-resource'], 'Basin Pipelines'],
  ['aiSearch', 'ai-search', ['cf-resource', 'ai-search-namespace'], 'AI Search indexes'],
  [
    'cloudflareArtifacts',
    'artifacts',
    ['cf-resource', 'artifacts-namespace', 'artifacts-tokens'],
    'Artifacts repositories',
  ],
] as const)(
  'refuses a rollback past %s until no project has a resource of it and every cleanup job is done',
  async (protocol, type, kinds, title) => {
    await database.exec(`
      CREATE TABLE projects (id text, slug text);
      CREATE TABLE resources (project_id text, type text);
      INSERT INTO projects VALUES ('p1', 'web'), ('p2', 'docs'), ('p3', 'plain');
      INSERT INTO resources VALUES ('p1', '${type}'), ('p2', '${type}'), ('p3', 'kv');
    `);
    const check = () => assertRollbackSafe(pgQueryConnection(database), {}, [protocol]);
    await expect(check()).rejects.toThrow(
      `can't delete ${title}, and these projects have some:\n  docs\n  web\n`,
    );
    await database.exec("DELETE FROM resources WHERE type <> 'kv'");
    // A platform from before the table has no jobs.
    await check();
    await database.exec(`
      CREATE TABLE project_cleanup_jobs (kind text, payload jsonb, last_error text);
      INSERT INTO project_cleanup_jobs VALUES ('cf-resource', '{"type":"kv"}', NULL);
    `);
    await check();
    for (const kind of kinds) {
      const payload = JSON.stringify(kind === 'cf-resource' ? { type } : { namespace: 'n' });
      await database.query('INSERT INTO project_cleanup_jobs VALUES ($1, $2, NULL)', [
        kind,
        payload,
      ]);
      await expect(check()).rejects.toThrow(`still deleting ${title}`);
      await database.query(
        "DELETE FROM project_cleanup_jobs WHERE payload->>'type' <> 'kv' OR kind = $1 AND $1 <> 'cf-resource'",
        [kind],
      );
    }
    await check();
  },
);

it('allows an additive schema rollback until a Workflow, cleanup job or saved Workflow plan requires the new runtime', async () => {
  await database.exec(`
    CREATE TABLE resources (type text);
    CREATE TABLE project_cleanup_jobs (kind text, payload jsonb);
    CREATE TABLE platform_settings (key text, value jsonb);
  `);
  const check = () =>
    assertRollbackSafe({ query: (text) => database.query(text) }, {}, ['managedWorkflows']);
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

it('names every reason against a rollback in one error', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  await saveInstallationRecord('1.22.0');
  await database.exec(`
    CREATE TABLE projects (id text, slug text);
    CREATE TABLE resources (project_id text, type text);
    CREATE TABLE platform_settings (key text, value jsonb);
    CREATE TABLE project_cleanup_jobs (kind text, payload jsonb, last_error text);
    INSERT INTO projects VALUES ('p1', 'web');
    INSERT INTO resources VALUES ('p1', 'vectorize');
    INSERT INTO platform_settings VALUES ('plans:catalog', '{"plans":[{"id":"small","limits":{},"sandboxMaxInstanceType":"lite"}]}');
    INSERT INTO project_cleanup_jobs VALUES
      ('ai-search-namespace', '{"namespace":"n"}', NULL);
  `);
  const error = await assertRollbackSafe(
    pgQueryConnection(database),
    {},
    removedRollbackProtocols({}, []),
  ).catch((error: unknown) => error);
  expect((error as Error).message.split('\n\n')).toEqual([
    'platform: 3 things prevent this rollback:',
    expect.stringMatching(/^1\. The platform is still deleting AI Search indexes/),
    expect.stringMatching(/^2\. The chosen runtime can't delete Vectorize indexes[^]*\n {2}web\n/),
    expect.stringMatching(/^3\. A plan on this installation limits the Sandbox size/),
  ]);
});

it('checks what features that are off left when an older CLI dropped the marker of feature settings', async () => {
  const url = 'postgresql://owner:pw@db.example.com/platform?sslmode=require';
  await claimPlatformDatabase(url, 'test-install', 'test-owner');
  const check = () =>
    assertRollbackSafe(pgQueryConnection(database), {}, removedRollbackProtocols({}, [{}]));
  await database.exec(`
    CREATE TABLE projects (id text, slug text);
    CREATE TABLE resources (project_id text, type text);
    CREATE TABLE platform_settings (key text, value jsonb);
    CREATE TABLE domains (project_id text);
    INSERT INTO projects VALUES ('p1', 'web');
    INSERT INTO domains VALUES ('p1');
  `);
  // This version never had them, and lacks the tables of later ones.
  await saveInstallationRecord('1.22.0');
  await check();

  await database.exec(`
    CREATE TABLE security_scans (project_id text, status text, input_r2_key text, finished_at timestamp);
    CREATE TABLE deployments (project_id text, status text, retained boolean, manifest text);
    CREATE TABLE sandbox_snapshots (project_id text);
  `);
  await saveInstallationRecord('1.23.0');
  await expect(check()).rejects.toThrow(
    'Custom domains are off, and these projects have some:\n  web\n',
  );
});

it('refuses a rollback past project limits only while the catalog saves one', async () => {
  await database.exec('CREATE TABLE platform_settings (key text, value jsonb)');
  const check = () =>
    assertRollbackSafe(
      { query: (text, values) => database.query(text, values as Array<unknown>) },
      {},
      ['projectLimits'],
    );
  await check();
  // Plans at their default omit the limit, so a catalog without changes stays readable.
  await database.exec(
    `INSERT INTO platform_settings VALUES ('plans:catalog', '{"plans":[{"id":"standard","limits":{"requestsPerMonth":1}},{"id":"employee","limits":{"maxProjects":20}}]}')`,
  );
  await expect(check()).rejects.toThrow(
    'The rollback runtime cannot read the project, resource, Sandbox snapshot or Images limits saved on these plans: employee (maxProjects is 20, default 0).',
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
    assertRollbackSafe({ query: (text) => database.query(text) }, {}, ['sandboxSizeLimit']);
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
  const check = (flags: Parameters<typeof assertRollbackSafe>[2]) =>
    assertRollbackSafe(
      { query: (text, values) => database.query(text, values as Array<unknown>) },
      {},
      flags,
    );
  await database.exec(
    `INSERT INTO platform_settings VALUES ('plans:catalog', '{"plans":[{"id":"sponsored","limits":{"requestsPerMonth":1}},{"id":"sponsored-capped","limits":{"sandboxMaxSnapshotBytes":5000000000}},{"id":"team","limits":{"maxProjects":4}}]}')`,
  );
  // A runtime that reads project limits but not snapshot limits fails on the capped plan only.
  await expect(check(['sandboxSnapshotLimits'])).rejects.toThrow(
    'The rollback runtime cannot read the project, resource, Sandbox snapshot or Images limits saved on these plans: sponsored-capped (sandboxMaxSnapshotBytes is 5000000000, default 20000000000).',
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
