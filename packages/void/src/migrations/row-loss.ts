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
import type { MigrationRowLoss } from './row-loss-error.ts';
import { readStoredColumns, readTableNames } from './sqlite-tables.ts';
import { openMigrationValidationDatabase } from './sqlite-validation.ts';

type SqlMigration = { name: string; sql: string };

const DROP_TABLE = /\bDROP\s+TABLE\b[^;]*;?/gi;

function hasRows(db: DatabaseSync, table: string): boolean {
  return db.prepare(`SELECT 1 FROM ${quoteSqliteIdentifier(table)} LIMIT 1`).get() !== undefined;
}

/**
 * Add a row with the same value in every column, so every reference between filled tables holds.
 * The value is one a migration is unlikely to insert itself.
 */
function fillTable(db: DatabaseSync, table: string): void {
  const columns = readStoredColumns(db, table);
  const names = columns.map((column) => quoteSqliteIdentifier(column.name)).join(', ');
  // STRICT tables accept only a blob in a BLOB column.
  const values = columns.map(({ type }) =>
    type.toUpperCase() === 'BLOB' ? "CAST('918273645' AS BLOB)" : '918273645',
  );
  db.exec(
    `INSERT OR IGNORE INTO ${quoteSqliteIdentifier(table)}(${names}) VALUES (${values.join(', ')})`,
  );
}

/** Replace every table's rows with one row. The database must have no triggers. */
function fillTables(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
  for (const table of readTableNames(db)) {
    db.exec(`DELETE FROM ${quoteSqliteIdentifier(table)}`);
    fillTable(db, table);
  }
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
    for (const id of new Set(rows.map((row) => row.id))) {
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
 * Run a migration on a row in every table, with foreign keys off, and count the values each table
 * ends with. With `runActions`, a dropped table takes the rows that reference it along, as on D1.
 */
function countValuesAfter(history: Array<SqlMigration>, sql: string, runActions: boolean) {
  using db = openMigrationValidationDatabase(history);
  const triggers = readSqliteTriggers(db);
  for (const trigger of triggers) {
    dropSqliteTrigger(db, trigger.name);
  }
  fillTables(db);
  // The migration may drop a trigger by name, but none should run.
  const tables = new Set(readTableNames(db));
  for (const { name, table, sql: original } of triggers) {
    db.exec(
      tables.has(table)
        ? `CREATE TRIGGER ${quoteSqliteIdentifier(name)} AFTER INSERT ON ${quoteSqliteIdentifier(table)} WHEN 0 BEGIN SELECT 1; END`
        : original,
    );
  }
  // Inside a transaction, as on D1, the migration can't turn foreign keys back on.
  db.exec('BEGIN');
  const dropped: Array<string> = [];
  let end = 0;
  for (const match of getExecutableSql(sql).matchAll(DROP_TABLE)) {
    db.exec(sql.slice(end, match.index));
    end = match.index + match[0].length;
    const filled = readTableNames(db).filter((table) => hasRows(db, table));
    db.exec(sql.slice(match.index, end));
    const left = new Set(readTableNames(db));
    const gone = filled.find((table) => !left.has(table));
    if (runActions && gone && runDeleteActions(db, gone)) {
      dropped.push(gone);
    }
  }
  db.exec(sql.slice(end));
  const values = new Map(
    readTableNames(db).map((table) => {
      const counts = readStoredColumns(db, table).map(
        (column) => `count(${quoteSqliteIdentifier(column.name)})`,
      );
      const row = db
        .prepare(`SELECT ${counts.join(' + ')} AS total FROM ${quoteSqliteIdentifier(table)}`)
        .get() as { total: number };
      return [table, row.total];
    }),
  );
  return { values, dropped };
}

/**
 * The rows a migration takes from other tables by dropping one they reference, or `undefined`.
 *
 * Compares the migration with and without those deletes, so rows it deletes itself, or sets aside
 * and puts back, don't count. SQL that fails on these rows says nothing about real ones, such as a
 * cast or a backfill written for the values the table holds, so it is not judged.
 */
export function findRowLoss(
  history: Array<SqlMigration>,
  migration: SqlMigration,
): MigrationRowLoss | undefined {
  if (getExecutableSql(migration.sql).search(DROP_TABLE) === -1) {
    return undefined;
  }
  try {
    const kept = countValuesAfter(history, migration.sql, false).values;
    const { values, dropped } = countValuesAfter(history, migration.sql, true);
    const tables = [...kept.keys()].filter(
      (table) => (values.get(table) ?? 0) < (kept.get(table) ?? 0),
    );
    return tables.length > 0 ? { dropped, tables } : undefined;
  } catch {
    return undefined;
  }
}

function readFilledTables(databasePath: string): Set<string> {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  using db = new DatabaseSync(databasePath, { readOnly: true });
  return new Set(readTableNames(db).filter((table) => hasRows(db, table)));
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
  if (applied.size === 0) {
    return;
  }
  const losses = migrations.flatMap((migration, index) => {
    const loss = applied.has(migration.name)
      ? undefined
      : findRowLoss(migrations.slice(0, index), migration);
    return loss ? [{ name: migration.name, loss }] : [];
  });
  const filled = localDatabase && losses.length > 0 ? readFilledTables(localDatabase) : undefined;
  const refused = losses.filter(
    ({ loss }) => !filled || loss.tables.some((table) => filled.has(table)),
  );
  if (refused.length > 0) {
    throw new Error(
      formatRowLossError({
        losses: refused,
        names: migrations.map((migration) => migration.name),
        applied,
        directory,
        journal: existsSync(join(migrationsDir, 'meta', '_journal.json')),
        local: localDatabase !== undefined,
      }),
    );
  }
}
