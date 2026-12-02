import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { Buffer } from '../cli/node-buffer.ts';
import { assertNoUnrenamedMigrations, collectMigrations } from './collect.ts';
import { classifyMigration } from './plan.ts';
import { openSqliteDatabase, sqliteTransaction } from './sqlite.ts';
import type { SqliteDatabase } from './sqlite.ts';

export {
  openSqliteDatabase,
  sqliteTransaction,
  type SqliteDatabase,
  type SqliteOpenOptions,
  type SqliteStatement,
} from './sqlite.ts';

export type AppliedMigration = {
  name: string;
  applied_at: string;
};

const SQLITE_INTERNAL_TABLES = new Set([
  '_cf_METADATA',
  '_migrations',
  '_void_migrations',
  '__drizzle_migrations',
]);

/**
 * Read the list of applied migrations from the local SQLite database.
 * Returns [] if the DB file or tracking table doesn't exist.
 */
export async function getAppliedMigrations(dbPath: string): Promise<Array<AppliedMigration>> {
  if (!existsSync(dbPath)) {
    return [];
  }

  const db = await openSqliteDatabase(dbPath, { readOnly: true });

  try {
    // Check for current table name, fall back to legacy `_migrations` for
    // projects that haven't run `void db migrate` yet (which auto-upgrades).
    let tableName: string | null = null;
    for (const candidate of ['_void_migrations', '_migrations']) {
      const exists = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='${candidate}'`)
        .get();
      if (exists) {
        tableName = candidate;
        break;
      }
    }

    if (!tableName) {
      return [];
    }

    return db
      .prepare(`SELECT name, applied_at FROM ${tableName} ORDER BY name`)
      .all() as Array<AppliedMigration>;
  } finally {
    db.close();
  }
}

/**
 * Compute the miniflare D1 SQLite database path.
 * Miniflare uses a deterministic hash based on the database_id
 * to store local D1 data.
 */
export function getMiniflareDatabasePath(persistRoot: string, databaseId: string): string {
  const uniqueKey = 'miniflare-D1DatabaseObject';
  const key = createHash('sha256').update(uniqueKey).digest();
  const nameHmac = createHmac('sha256', key).update(databaseId).digest().subarray(0, 16);
  const hmac = createHmac('sha256', key).update(nameHmac).digest().subarray(0, 16);
  const hash = Buffer.concat([nameHmac, hmac]).toString('hex');

  return join(persistRoot, 'v3', 'd1', uniqueKey, `${hash}.sqlite`);
}

/**
 * Move the legacy `_migrations` rows into `_void_migrations`. The check runs inside an
 * IMMEDIATE transaction so two local runners cannot both copy and drop the old table.
 */
function upgradeTrackingTable(db: SqliteDatabase): void {
  sqliteTransaction(
    db,
    () => {
      const legacy = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='_migrations'")
        .get();
      if (!legacy) {
        return;
      }
      db.exec(`
      CREATE TABLE IF NOT EXISTS _void_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT DEFAULT (datetime('now'))
      )
    `);
      db.exec(
        `INSERT OR IGNORE INTO _void_migrations (name, applied_at) SELECT name, applied_at FROM _migrations`,
      );
      db.exec(`DROP TABLE IF EXISTS _migrations`);
    },
    'immediate',
  );
}

function getApplicationTableNames(db: SqliteDatabase): Array<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as Array<{ name: string }>;

  return rows
    .map((row) => row.name)
    .filter((name) => !name.startsWith('sqlite_') && !SQLITE_INTERNAL_TABLES.has(name));
}

export async function getApplicationTables(dbPath: string): Promise<Array<string>> {
  if (!existsSync(dbPath)) {
    return [];
  }

  const db = await openSqliteDatabase(dbPath, { readOnly: true });
  try {
    return getApplicationTableNames(db);
  } finally {
    db.close();
  }
}

function assertLocalMigrationState(
  migrations: Array<{ name: string; sql: string }>,
  appliedNames: Set<string>,
  applicationTables: Array<string>,
  dir: string,
): void {
  const migrationNames = new Set(migrations.map((migration) => migration.name));
  const missingFiles = [...appliedNames].filter((name) => !migrationNames.has(name)).sort();

  if (missingFiles.length > 0) {
    throw new Error(
      [
        `Local database migration history does not match ${dir}/.`,
        '',
        'These migrations are recorded as applied locally but no longer exist on disk:',
        ...missingFiles.map((name) => `  - ${name}`),
        '',
        'If the migration files were renamed, restore their old names.',
        'If the migration history was intentionally rewritten, run `void db reset` to recreate the local database from the current files.',
      ].join('\n'),
    );
  }

  if (appliedNames.size === 0 && migrations.length > 0 && applicationTables.length > 0) {
    throw new Error(
      [
        'Local database already has application tables but no Void migration history.',
        '',
        `Existing tables: ${applicationTables.join(', ')}`,
        '',
        'This usually means the schema was applied with `void db push` or the local database was created before migration tracking existed.',
        `Run \`void db reset\` to recreate the local database from ${dir}/, or delete the local D1 state if you do not need its data.`,
      ].join('\n'),
    );
  }
}

/**
 * Apply pending SQL migrations and record them in `_void_migrations`.
 * Each file runs through one `exec` so SQLite parses multi-statement SQL itself.
 * `sourceRelative` (`ProjectPaths.sourceRelative`) adds the configured `sourceDir` to the
 * migrations folder that errors name.
 */
export async function runMigrations(
  migrationsDir: string,
  dbPath: string,
  sourceRelative: (path: string) => string = (path) => path,
): Promise<Array<string>> {
  const allMigrations = collectMigrations(migrationsDir, sourceRelative('db/migrations'));
  if (allMigrations.length === 0) {
    return [];
  }

  mkdirSync(dirname(dbPath), { recursive: true });

  const db = await openSqliteDatabase(dbPath);

  try {
    upgradeTrackingTable(db);

    db.exec(`
      CREATE TABLE IF NOT EXISTS _void_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT DEFAULT (datetime('now'))
      )
    `);

    const appliedSet = new Set(
      (db.prepare('SELECT name FROM _void_migrations').all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const applicationTables = getApplicationTableNames(db);

    assertNoUnrenamedMigrations(migrationsDir, appliedSet, 'The local database');
    assertLocalMigrationState(
      allMigrations,
      appliedSet,
      applicationTables,
      sourceRelative('db/migrations'),
    );

    const pending = allMigrations.filter((m) => !appliedSet.has(m.name));
    if (pending.length === 0) {
      return [];
    }
    for (const migration of pending) {
      classifyMigration(migration);
    }

    const insertStmt = db.prepare('INSERT INTO _void_migrations (name) VALUES (?)');
    const checkStmt = db.prepare('SELECT 1 FROM _void_migrations WHERE name = ?');
    const appliedNames: Array<string> = [];

    for (const migration of pending) {
      // A throw inside the transaction rolls the whole file back.
      let applied: boolean;
      try {
        applied = sqliteTransaction(
          db,
          () => {
            // Re-check under the write lock: a concurrent local runner may have applied it already.
            if (checkStmt.get(migration.name)) {
              return false;
            }
            db.exec(migration.sql);
            insertStmt.run(migration.name);
            return true;
          },
          'immediate',
        );
      } catch (err) {
        throw new Error(
          `migration ${migration.name} failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      if (applied) {
        appliedNames.push(migration.name);
      }
    }

    return appliedNames;
  } finally {
    db.close();
  }
}
