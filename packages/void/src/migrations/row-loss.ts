import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'pathslash';
import {
  dropSqliteTrigger,
  quoteSqliteIdentifier,
  readSqliteTriggers,
} from '../drizzle/sqlite-triggers.ts';
import { getExecutableSql } from './executable-sql.ts';
import { formatRowLossError } from './row-loss-error.ts';
import type { MigrationRowLoss, RefusedMigration } from './row-loss-error.ts';
import { readStoredColumns, readTableNames } from './sqlite-tables.ts';
import { openMigrationValidationDatabase } from './sqlite-validation.ts';

type SqlMigration = { name: string; sql: string };

const DROP_TABLE = /\bDROP\s+TABLE\b[^;]*;?/gi;

function dropsTable({ sql }: SqlMigration): boolean {
  return getExecutableSql(sql).search(DROP_TABLE) !== -1;
}

function readFilledTables(db: DatabaseSync): Array<string> {
  return readTableNames(db).filter((table) =>
    db.prepare(`SELECT 1 FROM ${quoteSqliteIdentifier(table)} LIMIT 1`).get(),
  );
}

/** The tables that have rows, each with its columns that hold no value in any row. */
function readUnsetColumns(db: DatabaseSync): Map<string, Array<string>> {
  return new Map(
    readFilledTables(db).map((table) => {
      const unset = readStoredColumns(db, table).filter(({ name }) => {
        const column = quoteSqliteIdentifier(name);
        return !db
          .prepare(
            `SELECT 1 FROM ${quoteSqliteIdentifier(table)} WHERE ${column} IS NOT NULL LIMIT 1`,
          )
          .get();
      });
      return [table, unset.map((column) => column.name)];
    }),
  );
}

/**
 * Add a row with the same value in every column, so every reference between filled tables holds.
 * The value is one a migration is unlikely to insert itself. `unset` columns stay NULL.
 */
function fillTable(db: DatabaseSync, table: string, unset: Array<string> = []): void {
  const columns = readStoredColumns(db, table);
  const names = columns.map((column) => quoteSqliteIdentifier(column.name)).join(', ');
  const values = columns.map(({ name, type }) => {
    if (unset.includes(name)) {
      return 'NULL';
    }
    // STRICT tables accept only a blob in a BLOB column.
    return type.toUpperCase() === 'BLOB' ? "CAST('918273645' AS BLOB)" : '918273645';
  });
  db.exec(
    `INSERT OR IGNORE INTO ${quoteSqliteIdentifier(table)}(${names}) VALUES (${values.join(', ')})`,
  );
}

/**
 * Do to the rows that reference `parent` what D1 does when it drops `parent`, and return whether
 * any changed. SET DEFAULT counts as SET NULL: either way the row loses its reference.
 */
function runDeleteActions(db: DatabaseSync, parent: string): boolean {
  let changed = false;
  for (const child of readTableNames(db)) {
    const rows = db
      .prepare(
        'SELECT id, "from" AS name, on_delete AS action FROM pragma_foreign_key_list(?) WHERE lower("table") = lower(?)',
      )
      .all(child, parent) as Array<{ id: number; name: string; action: string }>;
    const table = quoteSqliteIdentifier(child);
    const ids = new Set(rows.map((row) => row.id));
    for (const id of ids) {
      const reference = rows.filter((row) => row.id === id);
      const { action } = reference[0];
      const names = reference.map((row) => quoteSqliteIdentifier(row.name));
      const where = names.map((name) => `${name} IS NOT NULL`).join(' AND ');
      if (action === 'CASCADE') {
        if (db.prepare(`DELETE FROM ${table} WHERE ${where}`).run().changes > 0) {
          changed = true;
          runDeleteActions(db, child);
        }
      } else if (action === 'SET NULL' || action === 'SET DEFAULT') {
        const cleared = names.map((name) => `${name} = NULL`).join(', ');
        const update = db.prepare(`UPDATE OR IGNORE ${table} SET ${cleared} WHERE ${where}`);
        changed = update.run().changes > 0 || changed;
      }
    }
  }
  return changed;
}

/**
 * Run a migration with foreign keys off. With `runActions`, a dropped table takes the rows that
 * reference it along, as on D1; returns the tables that did.
 */
function runMigration(db: DatabaseSync, sql: string, runActions: boolean): Array<string> {
  const dropped: Array<string> = [];
  let end = 0;
  for (const match of getExecutableSql(sql).matchAll(DROP_TABLE)) {
    db.exec(sql.slice(end, match.index));
    end = match.index + match[0].length;
    const filled = readFilledTables(db);
    db.exec(sql.slice(match.index, end));
    const left = new Set(readTableNames(db));
    const gone = filled.find((table) => !left.has(table));
    if (runActions && gone && runDeleteActions(db, gone)) {
      dropped.push(gone);
    }
  }
  db.exec(sql.slice(end));
  return dropped;
}

/** Count each table's rows, and the values in each of its columns. */
function countValues(db: DatabaseSync) {
  return new Map(
    readTableNames(db).map((table) => {
      const count = (expression: string) => {
        const row = db
          .prepare(`SELECT count(${expression}) AS total FROM ${quoteSqliteIdentifier(table)}`)
          .get() as { total: number };
        return row.total;
      };
      const columns = readStoredColumns(db, table).map(({ name }) => ({
        name,
        values: count(quoteSqliteIdentifier(name)),
      }));
      return [table, { rows: count('*'), columns }];
    }),
  );
}

/**
 * Run a migration, and return the rows it takes from other tables by dropping one they reference.
 *
 * Compares the migration with and without those deletes, so rows it deletes itself, or sets aside
 * and puts back, don't count.
 */
function runAndCompare(db: DatabaseSync, migration: SqlMigration): MigrationRowLoss | undefined {
  if (!dropsTable(migration)) {
    runMigration(db, migration.sql, false);
    return undefined;
  }
  db.exec('SAVEPOINT actions');
  const dropped = runMigration(db, migration.sql, true);
  const lossy = countValues(db);
  db.exec('ROLLBACK TO actions');
  runMigration(db, migration.sql, false);
  const deleted: Array<string> = [];
  const cleared: MigrationRowLoss['cleared'] = [];
  const kept = [...countValues(db)].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [table, { rows, columns }] of kept) {
    const after = lossy.get(table);
    if (!after || after.rows < rows) {
      deleted.push(table);
      continue;
    }
    const lost = columns.filter((column, index) => after.columns[index].values < column.values);
    if (lost.length > 0) {
      cleared.push({ table, columns: lost.map((column) => column.name) });
    }
  }
  return deleted.length + cleared.length > 0 ? { dropped, deleted, cleared } : undefined;
}

/**
 * Open a database with `history` applied and a row in each table: in every one, or, given the
 * `local` database's tables with rows, in those, with the columns it leaves unset NULL.
 */
function openFilledDatabase(
  history: Array<SqlMigration>,
  local: Map<string, Array<string>> | undefined,
): DatabaseSync {
  const db = openMigrationValidationDatabase(history);
  const triggers = readSqliteTriggers(db);
  for (const trigger of triggers) {
    dropSqliteTrigger(db, trigger.name);
  }
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
  const tables = readTableNames(db);
  for (const table of tables) {
    db.exec(`DELETE FROM ${quoteSqliteIdentifier(table)}`);
    if (!local || local.has(table)) {
      fillTable(db, table, local?.get(table));
    }
  }
  // A migration may drop a trigger by name, but none should run.
  for (const { name, table, sql } of triggers) {
    db.exec(
      tables.includes(table)
        ? `CREATE TRIGGER ${quoteSqliteIdentifier(name)} AFTER INSERT ON ${quoteSqliteIdentifier(table)} WHEN 0 BEGIN SELECT 1; END`
        : sql,
    );
  }
  // Inside a transaction, as on D1, a migration can't turn foreign keys back on.
  db.exec('BEGIN');
  return db;
}

/** Run a migration that failed on the made-up rows on empty tables, then fill them again. */
function runWithoutRows(db: DatabaseSync, { sql }: SqlMigration): void {
  const filled = readUnsetColumns(db);
  for (const table of filled.keys()) {
    db.exec(`DELETE FROM ${quoteSqliteIdentifier(table)}`);
  }
  runMigration(db, sql, false);
  const left = new Set(readTableNames(db));
  for (const [table, unset] of filled) {
    if (left.has(table)) {
      fillTable(db, table, unset);
    }
  }
}

/**
 * The pending migrations that take rows from other tables by dropping one they reference.
 *
 * Starts from the applied migrations with a made-up row in each table, or, given a local database,
 * in each table that has rows there, with a value only in the columns that hold one. A table a
 * pending migration creates starts empty. Then runs the pending migrations in order. One that fails
 * on those rows says nothing about real ones, such as a backfill written for the values the table
 * holds, so it is not judged.
 */
export function findRowLosses(
  migrations: Array<SqlMigration>,
  applied: ReadonlySet<string>,
  localDatabase?: string,
): Array<RefusedMigration> {
  const pending = migrations.filter((migration) => !applied.has(migration.name));
  if (!pending.some(dropsTable)) {
    return [];
  }
  let local: Map<string, Array<string>> | undefined;
  if (localDatabase) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    using database = new DatabaseSync(localDatabase, { readOnly: true });
    local = readUnsetColumns(database);
  }
  const losses: Array<RefusedMigration> = [];
  try {
    using db = openFilledDatabase(
      migrations.filter((migration) => applied.has(migration.name)),
      local,
    );
    for (const migration of pending) {
      db.exec('SAVEPOINT migration');
      try {
        const loss = runAndCompare(db, migration);
        if (loss) {
          losses.push({ name: migration.name, loss });
        }
      } catch {
        db.exec('ROLLBACK TO migration');
        runWithoutRows(db, migration);
      }
      db.exec('RELEASE migration');
    }
  } catch {
    // The files don't run in SQLite at all. D1 rejects them, or they need something only D1 has.
  }
  return losses;
}

// The dev server builds the Worker's plan again after each route change, mostly for the same files.
const bundledLosses = new Map<string, MigrationRowLoss | undefined>();

/**
 * What the deployed Worker needs to refuse `migrations[index]`. The Worker learns which migrations
 * are applied but can't run this check, so find the first one that must be: before it, the same
 * run creates the related tables, empty.
 */
export function findBundledRowLoss(
  migrations: Array<SqlMigration>,
  index: number,
): MigrationRowLoss | undefined {
  if (!dropsTable(migrations[index])) {
    return undefined;
  }
  const files = migrations.slice(0, index + 1);
  const key = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  if (!bundledLosses.has(key)) {
    bundledLosses.set(key, findLossAndCondition(files));
  }
  return bundledLosses.get(key);
}

function findLossAndCondition(files: Array<SqlMigration>): MigrationRowLoss | undefined {
  const names = files.map((file) => file.name);
  const last = names.length - 1;
  const lossAfter = (count: number) =>
    findRowLosses(files, new Set(names.slice(0, count))).find(({ name }) => name === names[last])
      ?.loss;
  const loss = lossAfter(last);
  if (!loss) {
    return undefined;
  }
  let count = 0;
  while (!lossAfter(count)) {
    count++;
  }
  return count === 0 ? loss : { ...loss, onlyAfter: names[count - 1] };
}

/**
 * Refuse pending D1 migrations that would delete rows of other tables by dropping one. A database
 * without migrations has no rows to lose, and applied migrations are never checked.
 */
export function assertPendingMigrationsKeepRows({
  migrations,
  applied,
  migrationsDir,
  directory,
  localDatabase,
}: {
  /** Every migration file, in order. */
  migrations: Array<SqlMigration>;
  applied: ReadonlySet<string>;
  migrationsDir: string;
  /** `migrationsDir` as errors name it. */
  directory: string;
  /** Path of the local database, whose rows can be read: empty tables have nothing to lose. */
  localDatabase?: string;
}): void {
  const refused = applied.size > 0 ? findRowLosses(migrations, applied, localDatabase) : [];
  if (refused.length === 0) {
    return;
  }
  // Snapshots build on each other, so a file can only go together with every later one.
  const first = migrations.findIndex((migration) => migration.name === refused[0].name);
  const later = migrations.slice(first).map((migration) => migration.name);
  const removable =
    existsSync(join(migrationsDir, 'meta', '_journal.json')) &&
    !later.some((name) => applied.has(name));
  const remove = later.flatMap((name) => {
    const tag = name.replace(/\.sql$/, '');
    return [
      `${directory}/${name}`,
      `${directory}/meta/${tag.split('_')[0]}_snapshot.json`,
      `the "${tag}" entry in ${directory}/meta/_journal.json`,
    ];
  });
  throw new Error(
    formatRowLossError(refused, {
      remove: removable ? remove : undefined,
      local: localDatabase !== undefined,
    }),
  );
}
