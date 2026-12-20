/**
 * Both test harnesses apply the app's migrations and auth tables to Void's own D1.
 * createTestApp recreates storage on reset. createTestEnv can often restore the
 * original database by deleting rows and keeping the migrated schema.
 */
import type { VoidAuthMigrationSchema } from '../auth/drizzle.ts';
import { classifyMigration } from '../migrations/plan.ts';
import { applySqliteAuthMigrations } from '../runtime/auth/migrations.ts';
import { applyMigrationPlans } from '../runtime/db/migrations/d1-handler.ts';
import type { MigrationEntry } from '../runtime/db/migrations/d1-handler.ts';

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

// Tables a reset keeps: SQLite and D1 reserve their prefixes, so no app table has them, and
// the migration records say the schema is in place.
const RESERVED_PREFIX = /^(?:sqlite_|_cf_)/;
const MIGRATION_TABLES = new Set([
  '_void_migrations',
  '_void_migration_attempts',
  '_void_migration_lock',
  '_void_migration_fences',
  'd1_migrations',
]);
const isInternalTable = (name: string) => RESERVED_PREFIX.test(name) || MIGRATION_TABLES.has(name);
// Tables that FTS and R*Tree virtual tables keep their data in.
const SHADOW_SUFFIXES = [
  '_config',
  '_content',
  '_data',
  '_docsize',
  '_idx',
  '_node',
  '_parent',
  '_rowid',
  '_segdir',
  '_segments',
  '_stat',
];

type SchemaRow = { type: string; name: string; sql: string | null };

/** The migrated schema, and how to bring the database back to it. */
export type D1Baseline = {
  schema: string;
  /** App tables to empty, in a fast reset. */
  tables: Array<string>;
  /** AUTOINCREMENT counters after migrating, or null without `sqlite_sequence`. */
  sequence: Array<{ name: string; seq: number }> | null;
  /**
   * A fast reset can't restore rows the migrations inserted, empty a virtual table
   * consistently with its shadow tables, or delete rows without firing triggers, so those
   * databases are rebuilt instead.
   */
  rebuild: boolean;
};

async function readSchema(database: D1Database): Promise<Array<SchemaRow>> {
  const { results } = await database
    .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
    .all<SchemaRow>();
  return results;
}

// SQLite and D1 add their own tables as they go (D1's _cf_METADATA on the first session).
const appSchema = (rows: Array<SchemaRow>) =>
  JSON.stringify(rows.filter((row) => !/^(?:sqlite_|_cf_)/.test(row.name)));

/** Record the schema right after migrating, for later resets. */
export async function readBaseline(database: D1Database): Promise<D1Baseline> {
  const rows = await readSchema(database);
  const virtual = rows
    .filter((row) => row.type === 'table' && row.sql?.startsWith('CREATE VIRTUAL TABLE'))
    .map((row) => row.name);
  const tables = rows
    .filter((row) => row.type === 'table' && !isInternalTable(row.name))
    .map((row) => row.name)
    .filter(
      (name) => !virtual.some((table) => SHADOW_SUFFIXES.some((suffix) => name === table + suffix)),
    );
  let seeded = false;
  if (tables.length > 0) {
    const results = await database.batch<{ rows: number }>(
      tables.map((table) =>
        database.prepare(`SELECT EXISTS(SELECT 1 FROM ${quote(table)}) AS rows`),
      ),
    );
    seeded = results.some((result) => result.results[0]?.rows === 1);
  }
  return {
    schema: appSchema(rows),
    tables,
    sequence: rows.some((row) => row.name === 'sqlite_sequence')
      ? (
          await database
            .prepare('SELECT name, seq FROM sqlite_sequence')
            .all<{ name: string; seq: number }>()
        ).results
      : null,
    // Deleting rows would fire triggers, which can write rows of their own.
    rebuild: seeded || virtual.length > 0 || rows.some((row) => row.type === 'trigger'),
  };
}

/**
 * Delete every app row in one transaction, with foreign keys checked at the end, and put
 * AUTOINCREMENT counters back where the migrations left them. Returns false when the schema differs from
 * the baseline, so the caller rebuilds it.
 */
export async function clearRows(database: D1Database, baseline: D1Baseline): Promise<boolean> {
  if (baseline.rebuild || appSchema(await readSchema(database)) !== baseline.schema) {
    return false;
  }
  await database.batch([
    database.prepare('PRAGMA defer_foreign_keys = ON'),
    ...baseline.tables.map((table) => database.prepare(`DELETE FROM ${quote(table)}`)),
    ...(baseline.sequence
      ? [
          database.prepare('DELETE FROM sqlite_sequence'),
          ...baseline.sequence.map((row) =>
            database
              .prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)')
              .bind(row.name, row.seq),
          ),
        ]
      : []),
  ]);
  return true;
}

/** Drop every app object, deferring foreign keys so parent tables can go first. */
export async function emptyD1(database: D1Database): Promise<void> {
  for (const where of [
    "type = 'view'",
    "type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'",
    String.raw`type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE '\_cf\_%' ESCAPE '\'`,
  ]) {
    const { results } = await database
      .prepare(`SELECT type, name FROM sqlite_master WHERE ${where}`)
      .all<{ type: string; name: string }>();
    if (results.length > 0) {
      await database.batch([
        database.prepare('PRAGMA defer_foreign_keys = ON'),
        ...results.map((row) =>
          database.prepare(`DROP ${row.type === 'view' ? 'VIEW' : 'TABLE'} ${quote(row.name)}`),
        ),
      ]);
    }
  }
}

/** Apply the app's migrations, then the Better Auth tables. */
export async function migrate(
  database: D1Database,
  migrations: Array<MigrationEntry>,
  authSchema: VoidAuthMigrationSchema | undefined,
): Promise<void> {
  try {
    await applyMigrationPlans(database, migrations, migrations.map(classifyMigration));
  } catch (error) {
    throw new Error(`testing: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (authSchema) {
    await applySqliteAuthMigrations(
      {
        async all<T extends Record<string, unknown>>(sql: string) {
          return ((await database.prepare(sql).all()).results ?? []) as Array<T>;
        },
        async run(sql: string) {
          await database.prepare(sql).run();
        },
      },
      authSchema,
    );
  }
}
