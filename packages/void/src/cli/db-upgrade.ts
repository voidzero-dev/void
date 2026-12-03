import { existsSync, readdirSync } from 'node:fs';
import { extname, join } from 'pathslash';
import type { DatabaseDialect } from '../config.ts';
import { writeUpgradeMap } from '../migrations/collect.ts';
import type { MigrationRename, UpgradeMap } from '../migrations/collect.ts';
import type { MySqlClient } from '../migrations/runner-mysql.ts';
import { findRelationsImports } from '../migrations/schema-scan.ts';
import {
  findOutdatedSnapshots,
  findUniqueCallsToReplace,
  moveFlatMigrations,
  pendingRenames,
  planMigrationUpgrade,
  removeMoveLeftovers,
  renameConflictError,
  renameSqliteMigrationRecords,
  verifyUpgradedMigrations,
} from '../migrations/upgrade.ts';
import { readProjectPaths } from '../project-paths.ts';
import { loadLocalEnv } from '../shared/env.ts';
import { getToken } from './auth.ts';
import { PlatformClient } from './client.ts';
import { quoteSqlIdentifier, quoteSqlString } from './db-export-sequences.ts';
import {
  configuredD1Binding,
  getLocalD1Target,
  hasDeployedCloudflareDatabase,
  runDrizzleKit,
} from './db.ts';
import { log } from './interactive-prompts.ts';
import { formatCount, getErrorMessage, printSuccess } from './output.ts';
import { readDeploymentPlatform, readProjectConfig } from './project.ts';

/**
 * `void db upgrade`: move a drizzle-kit 0.x migrations folder to the 1.0 layout, then rename
 * the applied-migration records of every database it can reach.
 *
 *   plan (no file changed) → void-upgrade.json → move files → verify by hash
 *     → rename records: local DB, deployed DB → migrations_pattern (once every rename passed)
 *     → schema warnings: SQLite unique constraints, 0.x relations()
 *
 * `void-upgrade.json` is written before the move, so a run that stops continues where it left
 * off: a move cut short is finished, and snapshots `drizzle-kit up` did not convert are
 * converted. Running it again on the 1.0 layout only renames records that still use old names,
 * which is how a teammate's local database catches up.
 */
export async function runDbUpgrade(root: string, dialect: DatabaseDialect): Promise<void> {
  const paths = readProjectPaths(root);
  const migrationsDir = paths.migrationsDir;
  const dir = paths.sourceRelative('db/migrations');
  if (!existsSync(migrationsDir)) {
    log.info(`No migrations folder at ${dir}/. Nothing to upgrade.`);
    return;
  }

  let map: UpgradeMap;
  try {
    const plan = planMigrationUpgrade(migrationsDir, dir);
    if (plan.kind === 'current') {
      // `drizzle-kit up` moves every folder before it converts the snapshots, so a run that
      // failed in between leaves the 1.0 layout with 0.x snapshots.
      const outdated = findOutdatedSnapshots(migrationsDir, dialect);
      if (outdated.length > 0) {
        log.info(
          `${dir}/${outdated[0]}${outdated.length > 1 ? ` and ${formatCount(outdated.length - 1, 'other snapshot')}` : ''} still use the drizzle-kit 0.x format. Running \`drizzle-kit up\` again to convert them.`,
        );
        await runDrizzleKitUp(root, dialect);
      }
      map = verifyUpgradedMigrations(migrationsDir, dir, plan.renames, { strict: false });
      if (map.renames.length === 0 && outdated.length === 0) {
        log.info(`${dir}/ already uses the drizzle-kit 1.0 layout.`);
      }
    } else {
      writeUpgradeMap(migrationsDir, { version: 1, renames: plan.renames });
      if (plan.leftovers.length > 0) {
        log.info(
          `Finishing the move that an earlier \`void db upgrade\` started: removing ${plan.leftovers.map((leftover) => `${dir}/${leftover}`).join(', ')}.`,
        );
        removeMoveLeftovers(migrationsDir, plan.leftovers);
      }
      if (plan.kind === 'journal') {
        await runDrizzleKitUp(root, dialect);
      } else {
        moveFlatMigrations(migrationsDir, plan.renames);
      }
      map = verifyUpgradedMigrations(migrationsDir, dir, plan.renames, { strict: true });
      for (const rename of map.renames) {
        log.step(`${rename.from} → ${rename.to}`);
      }
    }
    if (map.renames.length > 0) {
      writeUpgradeMap(migrationsDir, map);
    }
  } catch (error) {
    log.error(getErrorMessage(error));
    process.exit(1);
  }

  // Each store is renamed on its own, so one that cannot be reached does not block the others.
  const failures: Array<string> = [];
  const warnings: Array<string> = [];
  const renamed: Array<string> = [];
  if (map.renames.length > 0) {
    const stores: Array<[string, () => Promise<number | undefined>]> = [
      ['the local database', () => renameLocalRecords(root, dialect, map.renames)],
      ['the deployed database', () => renameDeployedRecords(root, dialect, map.renames)],
    ];
    for (const [where, rename] of stores) {
      try {
        const count = await rename();
        if (count !== undefined) {
          renamed.push(`${where}: ${formatCount(count, 'record')} renamed`);
        }
      } catch (error) {
        failures.push(getErrorMessage(error));
      }
    }
  }

  if (dialect === 'sqlite') {
    if (failures.length > 0) {
      // With the pattern, wrangler reads the folder names. A database that still records the
      // 0.x names would then see every migration as unapplied.
      warnings.push(
        '`migrations_pattern` was not added to the wrangler config yet, because some records still use the drizzle-kit 0.x names. The next `void db upgrade` adds it once they are renamed.',
      );
    } else {
      try {
        await writeD1MigrationsPattern(root);
      } catch (error) {
        failures.push(getErrorMessage(error));
      }
    }
  }

  const files = schemaFiles(paths.schemaFile, paths.schemaDir);
  const uniqueCalls = dialect === 'sqlite' ? findUniqueCallsToReplace(files, migrationsDir) : [];
  if (uniqueCalls.length > 0) {
    log.warn(
      [
        'drizzle-kit 0.x created these unique constraints as unique indexes, and drizzle-kit 1.0 writes them as constraints:',
        ...uniqueCalls.map(({ at, call, replacement }) => `  - ${at}: ${call} → ${replacement}`),
        '',
        "Before the next `void db generate`, remove each call and add its replacement to the table's index callback, for example `sqliteTable('users', { ... }, (table) => [uniqueIndex('users_email_unique').on(table.email)])`, with `uniqueIndex` from 'void/schema-d1'. The index keeps its name, so the database does not change. Otherwise drizzle-kit 1.0 rebuilds each table, and on D1 the rebuild runs with foreign keys on.",
      ].join('\n'),
    );
  }

  const relationsImports = findRelationsImports(files);
  if (relationsImports.length > 0) {
    log.warn(
      [
        'These schema files import `relations`, which drizzle-orm 1.0 removed:',
        ...relationsImports.map(({ at, from }) => `  - ${at} (from '${from}')`),
        '',
        "Replace the `relations()` calls with one `export const relations = defineRelations({ users, posts }, (r) => ({ ... }))` in the schema, with `defineRelations` from 'void/db'. Until then, the schema fails to load.",
      ].join('\n'),
    );
  }

  for (const warning of warnings) {
    log.warn(warning);
  }

  for (const line of renamed) {
    log.step(line);
  }
  if (failures.length > 0) {
    for (const failure of failures) {
      log.error(failure);
    }
    log.error(
      'Fix the problems above, then run `void db upgrade` again. The files are already moved; the next run renames the records that still use old names and finishes the rest.',
    );
    process.exit(1);
  }
  printSuccess(
    map.renames.length > 0
      ? `Upgraded ${formatCount(map.renames.length, 'migration')} to the drizzle-kit 1.0 layout. Commit ${dir}/, including ${dir}/void-upgrade.json, which lets teammates rename their local records with \`void db upgrade\`.`
      : `${dir}/ uses the drizzle-kit 1.0 layout.`,
  );
}

async function runDrizzleKitUp(root: string, dialect: DatabaseDialect): Promise<void> {
  const { PLACEHOLDER_DB_URL, writeDrizzleConfig } = await import('../drizzle/config.ts');
  const configPath = writeDrizzleConfig(root, PLACEHOLDER_DB_URL[dialect], dialect);
  try {
    runDrizzleKit(root, ['up', '--config', configPath]);
  } catch {
    throw new Error(
      'db: `drizzle-kit up` failed (see its error above). Fix the problem, then run `void db upgrade` again. It continues from where it stopped.',
    );
  }
}

function schemaFiles(schemaFile: string, schemaDir: string): Array<string> {
  const files = existsSync(schemaFile) ? [schemaFile] : [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (['.ts', '.mts', '.js', '.mjs'].includes(extname(entry.name))) {
        files.push(path);
      }
    }
  };
  if (existsSync(schemaDir)) {
    visit(schemaDir);
  }
  return files.sort();
}

/** Rename the records of the local database. Undefined when there is none yet. */
async function renameLocalRecords(
  root: string,
  dialect: DatabaseDialect,
  renames: Array<MigrationRename>,
): Promise<number | undefined> {
  if (dialect === 'sqlite') {
    const { databasePath } = getLocalD1Target(root);
    if (!existsSync(databasePath)) {
      return undefined;
    }
    const { openSqliteDatabase } = await import('../migrations/sqlite.ts');
    const db = await openSqliteDatabase(databasePath);
    try {
      return renameSqliteMigrationRecords(db, renames, 'The local database');
    } finally {
      db.close();
    }
  }
  const url = loadLocalEnv(root).DATABASE_URL;
  if (!url) {
    return undefined;
  }
  return renameSqlRecords(dialect, url, renames, 'The local database');
}

/** Rename `_void_migrations` rows in a PostgreSQL or MySQL database, in one transaction. */
async function renameSqlRecords(
  dialect: 'postgresql' | 'mysql',
  url: string,
  renames: Array<MigrationRename>,
  where: string,
): Promise<number> {
  if (dialect === 'postgresql') {
    const { readPgAppliedMigrations } = await import('../migrations/runner-pg.ts');
    const { Client } = await import('pg');
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      return await renameRecords(
        await readPgAppliedMigrations(client),
        renames,
        where,
        async (pending) => {
          await client.query('BEGIN');
          try {
            for (const rename of pending) {
              await client.query('UPDATE _void_migrations SET name = $1 WHERE name = $2', [
                rename.to,
                rename.from,
              ]);
            }
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          }
        },
      );
    } finally {
      await client.end();
    }
  }
  const { readMySqlAppliedMigrations, toMySqlClient } =
    await import('../migrations/runner-mysql.ts');
  const { createConnection } = await import('mysql2/promise');
  const connection = await createConnection(url);
  const client: MySqlClient = toMySqlClient(connection);
  try {
    return await renameRecords(
      await readMySqlAppliedMigrations(client),
      renames,
      where,
      async (pending) => {
        await client.query('START TRANSACTION');
        try {
          for (const rename of pending) {
            await client.query('UPDATE `_void_migrations` SET `name` = ? WHERE `name` = ?', [
              rename.to,
              rename.from,
            ]);
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      },
    );
  } finally {
    await connection.end();
  }
}

async function renameRecords(
  applied: Iterable<string>,
  renames: Array<MigrationRename>,
  where: string,
  apply: (pending: Array<MigrationRename>) => Promise<void>,
): Promise<number> {
  const pending = pendingRenames(renames, applied);
  if (pending.conflicts.length > 0) {
    throw renameConflictError(where, pending.conflicts);
  }
  if (pending.renames.length > 0) {
    await apply(pending.renames);
  }
  return pending.renames.length;
}

/**
 * Rename the records of the deployed database: the hosted platform through its rename API, or
 * a direct Cloudflare D1 database through wrangler. A direct PostgreSQL or MySQL database needs
 * `DATABASE_URL` in the shell. Undefined when nothing is deployed.
 */
async function renameDeployedRecords(
  root: string,
  dialect: DatabaseDialect,
  renames: Array<MigrationRename>,
): Promise<number | undefined> {
  const platform = readDeploymentPlatform(root);
  const project = readProjectConfig(root);
  const direct =
    platform === 'cloudflare' ||
    (!project && platform !== 'void' && (await hasDeployedCloudflareDatabase(root)));

  if (direct) {
    if (dialect !== 'sqlite') {
      const url = process.env.DATABASE_URL;
      if (!url) {
        log.warn(
          'The deployed database records were not renamed: set DATABASE_URL in the shell to the production database and run `void db upgrade` again. `void deploy` stops until they are renamed.',
        );
        return undefined;
      }
      return renameSqlRecords(dialect, url, renames, 'The deployed database');
    }
    const { executeCloudflareD1Sql, resolveCloudflareD1Context } =
      await import('./cloudflare-operations.ts');
    const context = resolveCloudflareD1Context(root, configuredD1Binding(root));
    let total = 0;
    for (const table of new Set([context.migrationsTable, '_void_migrations'])) {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await executeCloudflareD1Sql(
          context,
          `SELECT name FROM ${quoteSqlIdentifier(table)}`,
        );
      } catch (error) {
        if (getErrorMessage(error).toLowerCase().includes('no such table')) {
          continue;
        }
        throw error;
      }
      total += await renameRecords(
        rows.map((row) => String(row.name)),
        renames,
        'The deployed D1 database',
        async (pending) => {
          // One request runs as one D1 batch, which commits all of the updates or none.
          await executeCloudflareD1Sql(
            context,
            pending
              .map(
                (rename) =>
                  `UPDATE ${quoteSqlIdentifier(table)} SET name = ${quoteSqlString(rename.to)} WHERE name = ${quoteSqlString(rename.from)};`,
              )
              .join('\n'),
          );
        },
      );
    }
    return total;
  }

  if (platform !== 'void' && !project) {
    return undefined;
  }
  if (!project) {
    throw new Error(
      'db: This project deploys to Void but is not linked, so the deployed records were not renamed. Run `void project link`, then `void db upgrade` again.',
    );
  }
  const token = getToken(root);
  if (!token) {
    throw new Error(
      'db: Not logged in, so the deployed records were not renamed. Run `void account login`, then `void db upgrade` again.',
    );
  }
  const client = new PlatformClient(token, { root });
  const status = await client.getMigrationStatus(project.projectId, dialect);
  return renameRecords(
    status.applied.map((migration) => migration.name),
    renames,
    'The deployed database',
    async (pending) => {
      await client.renameMigrations(
        project.projectId,
        pending.map(({ from, to }) => ({ from, to })),
      );
    },
  );
}

/** Point wrangler at the migration folders: `migrations_pattern = "<dir>/*\/migration.sql"`. */
async function writeD1MigrationsPattern(root: string): Promise<void> {
  const { readRootWranglerConfig, writeProvisionedWranglerConfig } = await import('./wrangler.ts');
  const wrangler = readRootWranglerConfig(root);
  const binding = configuredD1Binding(root);
  const entries = wrangler?.config.d1_databases;
  const entry = Array.isArray(entries)
    ? (entries as Array<Record<string, unknown> | null>).find(
        (candidate) => candidate?.binding === binding,
      )
    : undefined;
  if (!wrangler || typeof entry?.migrations_dir !== 'string') {
    return;
  }
  writeProvisionedWranglerConfig(
    root,
    { d1MigrationsDir: { binding, dir: entry.migrations_dir } },
    { configPath: wrangler.configPath },
  );
}
