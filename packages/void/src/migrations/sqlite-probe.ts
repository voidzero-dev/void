import type { DatabaseSync } from 'node:sqlite';
import { quoteSqliteIdentifier } from '../drizzle/sqlite-triggers.ts';

/** The ordinary tables; full-text and other virtual tables, and what they store, are left out. */
export function readTableNames(db: DatabaseSync): Array<string> {
  const rows = db
    .prepare(
      String.raw`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/** Columns that hold a value of their own; SQLite computes the generated ones. */
export function readStoredColumns(
  db: DatabaseSync,
  table: string,
): Array<{ name: string; type: string }> {
  return db
    .prepare('SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden = 0')
    .all(table) as Array<{ name: string; type: string }>;
}

/**
 * Add a row with the same value in every column, so every reference between filled tables holds.
 * The value is one a migration is unlikely to insert itself.
 */
export function fillTable(db: DatabaseSync, table: string): void {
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
export function fillTables(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
  for (const table of readTableNames(db)) {
    db.exec(`DELETE FROM ${quoteSqliteIdentifier(table)}`);
    fillTable(db, table);
  }
}
