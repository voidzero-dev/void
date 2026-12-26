import type { DatabaseSync } from 'node:sqlite';
import type { SqliteDatabase } from './runner.ts';

/** A `node:sqlite` or `better-sqlite3` database. */
export type AnySqliteDatabase = DatabaseSync | SqliteDatabase;

/** The ordinary tables; full-text and other virtual tables, and what they store, are left out. */
export function readTableNames(db: AnySqliteDatabase): Array<string> {
  const rows = db
    .prepare(
      String.raw`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/** Columns that hold a value of their own; SQLite computes the generated ones. */
export function readStoredColumns(
  db: AnySqliteDatabase,
  table: string,
): Array<{ name: string; type: string }> {
  return db
    .prepare('SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden = 0')
    .all(table) as Array<{ name: string; type: string }>;
}
