import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  getPlatformRuntimeDirectory,
  platformDatabaseSchemaDigest,
  readPlatformRuntimeManifest,
} from '@void/platform/installer';
import type { PlatformRuntimeDatabaseManifest } from '@void/platform/installer';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import {
  inspectPlatformDatabaseStateConnection,
  preparePlatformDatabaseConnection,
} from '../../src/cli/platform-installer-database.ts';

let database: PGlite | undefined;

afterEach(async () => {
  await database?.close();
  database = undefined;
});

// Each case applies the whole packaged schema in PGlite (under a second alone). Under a
// full `vp run test`, with every PGlite worker busy, the first case passed 5 seconds.
describe('platform database migrations', { timeout: 20_000 }, () => {
  it.each([
    { version: '1.14.0', lastMigration: 69, policyMode: 'public' },
    { version: '1.14.0', lastMigration: 70, policyMode: 'selected' },
    { version: '1.15.0', lastMigration: 71, policyMode: 'public' },
    { version: '1.15.1', lastMigration: 71, policyMode: 'selected' },
    { version: '1.17.1', lastMigration: 76, policyMode: 'selected' },
  ])(
    'upgrades a $version database at migration $lastMigration',
    async ({ version, lastMigration, policyMode }) => {
      database = await createTestPostgres();
      const { database: target } = readPlatformRuntimeManifest();
      const directory = getPlatformRuntimeDirectory();
      const connection = pgQueryConnection(database);
      const migrations = target.migrations.filter(({ index }) => index <= lastMigration);
      const previous = {
        ...target,
        migrations,
        schemaDigest: platformDatabaseSchemaDigest(target.lineage, migrations),
      };
      await preparePlatformDatabaseConnection(connection, directory, previous, null, false);
      await database.exec(`
        INSERT INTO users (id, login) VALUES ('owner', 'owner');
        INSERT INTO projects (id, user_id, slug) VALUES ('project', 'owner', 'project');
        INSERT INTO deployment_operations
          (id, project_id, actor_id, idempotency_key, input_digest, input_prefix, payload)
          VALUES ('op', 'project', 'owner', 'key', 'digest', 'prefix', '{}');
      `);
      await database.query(
        `INSERT INTO security_scans (id, project_id, deployment_id, status, trigger, policy_mode_at_enqueue)
         VALUES ('scan', 'project', 'deployment', 'queued', 'deploy', $1)`,
        [policyMode],
      );

      const upgrade = await preparePlatformDatabaseConnection(
        connection,
        directory,
        target,
        version,
        true,
      );
      expect(upgrade.appliedMigrations).toBe(target.migrations.length - migrations.length);
      const scans = await database.query('SELECT policy_mode_at_enqueue FROM security_scans');
      expect(scans.rows).toEqual([{ policy_mode_at_enqueue: policyMode }]);
      const operations = await database.query(
        'SELECT status, progress_step, progress_at FROM deployment_operations',
      );
      expect(operations.rows).toEqual([
        { status: 'queued', progress_step: null, progress_at: null },
      ]);
    },
  );

  it('upgrades a 1.15.0 database to the Insights tables, keeping its rows and queries', async () => {
    database = await createTestPostgres();
    const { database: target } = readPlatformRuntimeManifest();
    const directory = getPlatformRuntimeDirectory();
    const connection = pgQueryConnection(database);
    const migrations = target.migrations.filter(({ index }) => index <= 71);
    const previous = {
      ...target,
      migrations,
      schemaDigest: platformDatabaseSchemaDigest(target.lineage, migrations),
    };
    expect(previous.schemaDigest).toBe(
      '9bf381149ce7d2e01d8d06ea91e7c2f77dd849838fc6883e8490a1747fe5c278',
    );
    await preparePlatformDatabaseConnection(connection, directory, previous, null, false);
    await database.exec(`
      INSERT INTO users (id, login) VALUES ('owner', 'owner');
      INSERT INTO projects (id, user_id, slug) VALUES ('proj_aaaaaaaaaaaa', 'owner', 'site');
    `);

    // The 1.15.0 Workers keep serving during the upgrade, so it must be declared safe.
    const upgrade = await preparePlatformDatabaseConnection(
      connection,
      directory,
      target,
      '1.15.0',
      true,
    );
    expect(upgrade.appliedMigrations).toBe(target.migrations.length - migrations.length);
    // What a 1.15.0 Worker does still works: the tables it knows did not change.
    await database.exec(
      "INSERT INTO projects (id, user_id, slug) VALUES ('proj_bbbbbbbbbbbb', 'owner', 'docs')",
    );
    await database.exec(`
      INSERT INTO insight_core (project_id, grain, bucket_start, type, latency_bins)
      VALUES ('proj_aaaaaaaaaaaa', '5m', '2026-12-14T10:00:00Z', 'ssr', '{1,2}')
    `);
    await expect(
      database.exec(`
        INSERT INTO insight_core (project_id, grain, bucket_start, type, latency_bins)
        VALUES ('proj_aaaaaaaaaaaa', '2m', '2026-12-14T10:00:00Z', 'ssr', '{}')
      `),
    ).rejects.toMatchObject({ code: '23514' });
    await database.exec("DELETE FROM projects WHERE id = 'proj_aaaaaaaaaaaa'");
    expect((await database.query('SELECT * FROM insight_core')).rows).toEqual([]);
  });

  it.each(['1.6.0', '1.7.0'])(
    'upgrades a released %s database before applying project AI logging policies',
    async (version) => {
      database = await createTestPostgres();
      const runtime = readPlatformRuntimeManifest();
      const connection = pgQueryConnection(database);
      const migrations = runtime.database.migrations.filter((migration) => migration.index < 64);
      const previous = {
        ...runtime.database,
        migrations,
        schemaDigest: platformDatabaseSchemaDigest(runtime.database.lineage, migrations),
      };
      expect(previous.schemaDigest).toBe(
        '41c9f2abec1a793d64d2acd71aa2fd737c3b3a594bc3d1c3c19b9546da05263c',
      );
      await preparePlatformDatabaseConnection(
        connection,
        getPlatformRuntimeDirectory(),
        previous,
        null,
        false,
      );
      await database.exec(
        "INSERT INTO users (id, login) VALUES ('ai-owner', 'ai-owner'); INSERT INTO projects (id, user_id, slug) VALUES ('private-ai', 'ai-owner', 'private-ai')",
      );
      const upgraded = await preparePlatformDatabaseConnection(
        connection,
        getPlatformRuntimeDirectory(),
        runtime.database,
        version,
        true,
      );
      expect(upgraded.appliedMigrations).toBe(
        runtime.database.migrations.length - migrations.length,
      );
      expect((await database.query('SELECT * FROM project_ai_logging')).rows).toEqual([]);
      await database.exec(
        "INSERT INTO project_ai_logging (project_id, mode) VALUES ('private-ai', 'off')",
      );
      await expect(
        database.exec("UPDATE project_ai_logging SET mode='invalid'"),
      ).rejects.toMatchObject({ code: '23514' });
      await database.exec("DELETE FROM projects WHERE id='private-ai'");
      expect((await database.query('SELECT * FROM project_ai_logging')).rows).toEqual([]);
    },
  );

  it('applies and recognizes the complete packaged PostgreSQL schema', async () => {
    database = await createTestPostgres();
    const runtime = readPlatformRuntimeManifest();
    const connection = pgQueryConnection(database);

    const migrated = await preparePlatformDatabaseConnection(
      connection,
      getPlatformRuntimeDirectory(),
      runtime.database,
      null,
      false,
    );
    expect(migrated.appliedMigrations).toBe(runtime.database.migrations.length);
    expect(migrated.schemaDigest).toBe(runtime.database.schemaDigest);

    const state = await inspectPlatformDatabaseStateConnection(connection, runtime.database);
    expect(state).toEqual({
      pendingMigrations: [],
      schemaDigest: runtime.database.schemaDigest,
    });
    await expect(
      preparePlatformDatabaseConnection(
        connection,
        getPlatformRuntimeDirectory(),
        runtime.database,
        runtime.platformVersion,
        true,
      ),
    ).resolves.toEqual({
      appliedMigrations: 0,
      previousSchemaDigest: runtime.database.schemaDigest,
      schemaDigest: runtime.database.schemaDigest,
    });
  }, 30_000);

  it('applies an attested forward upgrade from an exact schema prefix', async () => {
    database = await createTestPostgres();
    const runtime = readPlatformRuntimeManifest();
    const connection = pgQueryConnection(database);
    const prefixMigrations = runtime.database.migrations.slice(0, 2);
    const prefixDigest = platformDatabaseSchemaDigest(runtime.database.lineage, prefixMigrations);
    const prefix = {
      ...runtime.database,
      migrations: prefixMigrations,
      rollbackSafeFrom: [],
      schemaDigest: prefixDigest,
    } satisfies PlatformRuntimeDatabaseManifest;
    await preparePlatformDatabaseConnection(
      connection,
      getPlatformRuntimeDirectory(),
      prefix,
      null,
      false,
    );
    const target = {
      ...runtime.database,
      rollbackSafeFrom: [{ platformVersion: '0.10.13', schemaDigest: prefixDigest }],
    } satisfies PlatformRuntimeDatabaseManifest;

    const migrated = await preparePlatformDatabaseConnection(
      connection,
      getPlatformRuntimeDirectory(),
      target,
      '0.10.13',
      true,
    );

    expect(migrated.appliedMigrations).toBe(
      runtime.database.migrations.length - prefixMigrations.length,
    );
    expect(migrated.previousSchemaDigest).toBe(prefixDigest);
    expect(migrated.schemaDigest).toBe(runtime.database.schemaDigest);
  }, 30_000);

  it('runs the migration SQL it verified even if the file changes afterwards', async () => {
    database = await createTestPostgres();
    const directory = await mkdtemp(join(tmpdir(), 'void-runtime-'));
    try {
      await cp(join(getPlatformRuntimeDirectory(), 'drizzle'), join(directory, 'drizzle'), {
        recursive: true,
      });
      const { database: target } = readPlatformRuntimeManifest();
      const migrations = target.migrations.slice(0, 1);
      const first = {
        ...target,
        migrations,
        schemaDigest: platformDatabaseSchemaDigest(target.lineage, migrations),
      };
      const db = database;
      const pg = pgQueryConnection(db);
      let replaced = false;
      // The first query comes after the integrity check; replace the file then.
      const connection = {
        query: async (sql: string, values?: Array<unknown>) => {
          if (!replaced) {
            replaced = true;
            await writeFile(
              join(directory, 'drizzle', `${migrations[0].tag}.sql`),
              'CREATE TABLE "replaced" ("id" integer)',
            );
          }
          return pg.query(sql, values);
        },
      } as unknown as Parameters<typeof preparePlatformDatabaseConnection>[0];

      await preparePlatformDatabaseConnection(connection, directory, first, null, false);

      const tables = await db.query<{ replaced: string | null }>(
        `SELECT to_regclass('public.replaced')::text AS "replaced"`,
      );
      expect(replaced).toBe(true);
      expect(tables.rows).toEqual([{ replaced: null }]);
      expect((await inspectPlatformDatabaseStateConnection(connection, first)).schemaDigest).toBe(
        first.schemaDigest,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
