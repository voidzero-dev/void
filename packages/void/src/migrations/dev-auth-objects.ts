import type { DatabaseSync } from 'node:sqlite';
import { setRowsAside } from '../drizzle/sqlite-rebuild.ts';
import {
  IDENTIFIER,
  identifierName,
  parseCreateIndex,
  quoteSqliteIdentifier as quote,
} from '../drizzle/sqlite-triggers.ts';
import { DEV_TABLE } from './runner.ts';
import type { SqliteDatabase } from './runner.ts';
import { readTableNames } from './sqlite-tables.ts';

type TrackedDdl = readonly [kind: 'table' | 'index' | 'column', name: string, tbl: string];

const LEADING_SQL_COMMENTS = /^(?:[ \t\n\f\r\uFEFF]+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/;
const re = (p: string) => new RegExp(p, 'i');
const TABLE_DDL = re(`^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENTIFIER}\\s*\\(`);
const COL_DDL = re(
  `^ALTER\\s+TABLE\\s+${IDENTIFIER}\\s+ADD\\s+(?:COLUMN\\s+)?${IDENTIFIER}(?=[ \\t\\n\\f\\r;]|$)`,
);
function parseTrackedDdl(sql: string): TrackedDdl | undefined {
  const head = sql.replace(LEADING_SQL_COMMENTS, '');
  const t = TABLE_DDL.exec(head);
  if (t) {
    return ['table', identifierName(t[1]), identifierName(t[1])];
  }
  const i = parseCreateIndex(head);
  if (i) {
    return ['index', i.index, i.table];
  }
  const c = COL_DDL.exec(head);
  return c ? ['column', identifierName(c[2]), identifierName(c[1])] : undefined;
}

/** Run one local SQLite Auth DDL statement and record the object when dev creates it. */
export function runDevAuthSql(db: DatabaseSync, sql: string): void {
  const obj = parseTrackedDdl(sql);
  // `IF NOT EXISTS` leaves the schema version alone when the object is there already.
  const version = () => db.prepare('PRAGMA schema_version').get()?.schema_version;
  const before = version();
  db.prepare(sql).run();
  if (obj && version() !== before) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${DEV_TABLE}(kind,name,tbl,PRIMARY KEY(kind,name,tbl))`);
    db.prepare(`INSERT OR IGNORE INTO ${DEV_TABLE} VALUES(?,?,?)`).run(...obj);
  }
}

/**
 * Whether the file only creates tables and indexes and adds columns. Anything else could read or
 * change rows, which this file moves, or need the foreign key actions the caller turns off.
 * `IF NOT EXISTS` would keep dev's object without an error.
 */
export function onlyAddsObjects(statements: Array<string>): boolean {
  return statements.every((sql) => parseTrackedDdl(sql) && !/\bIF\s+NOT\s+EXISTS\b/i.test(sql));
}

/** Let the migration create an object that dev created first, and keep the rows dev stored. */
function replaceDevObject(db: SqliteDatabase, [kind, name, tbl]: TrackedDdl, sql: string): void {
  if (kind === 'index') {
    db.exec(`DROP INDEX ${quote(name)}`);
    db.exec(sql);
    return;
  }
  const table = readTableNames(db).find((n) => n.toLowerCase() === tbl) ?? tbl;
  const attached = db
    .prepare<{ type: string; name: string; sql: string }>(
      "SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ? COLLATE NOCASE AND sql IS NOT NULL",
    )
    .all(table);
  // The migrations create the indexes of a new table, so the ones dev added go with the old one.
  const records =
    kind === 'table'
      ? db
          .prepare<{ kind: string; name: string }>(
            `DELETE FROM ${DEV_TABLE} WHERE tbl = ? RETURNING kind, name`,
          )
          .all(tbl)
      : [];
  const rows = setRowsAside(db, table, table);
  db.exec(rows.copy);
  for (const object of attached) {
    db.exec(`DROP ${object.type} ${quote(object.name)}`);
  }
  db.exec(
    kind === 'table'
      ? `DROP TABLE ${quote(table)}`
      : `DELETE FROM ${quote(table)}; ALTER TABLE ${quote(table)} DROP COLUMN ${quote(name)}`,
  );
  db.exec(sql);
  // This fails when the new table has no place for a column dev stored.
  db.exec(rows.restore);
  if (db.prepare(rows.changed).get()) {
    throw new Error(`The migration's ${table} table does not keep every row as dev stored it.`);
  }
  db.exec(rows.drop);
  for (const object of attached) {
    if (!records.some((r) => r.kind === object.type && r.name === object.name.toLowerCase())) {
      db.exec(object.sql);
    }
  }
}

/** Run a migration's statements. The caller turns foreign keys off, so no replaced table deletes rows that reference it. */
export function execReplacingDevObjects(db: SqliteDatabase, statements: Array<string>): void {
  const del = db.prepare(`DELETE FROM ${DEV_TABLE} WHERE kind=? AND name=? AND tbl=? RETURNING 1`);
  const violations = () =>
    db
      .prepare(
        'SELECT v."table", v."rowid", f."from", f."table" AS parent FROM pragma_foreign_key_check v JOIN pragma_foreign_key_list(v."table") f ON f.id = v.fkid',
      )
      .all()
      .map((row) => JSON.stringify(row));
  const before = new Set(violations());
  let replaced: Error | undefined;
  for (const sql of statements) {
    try {
      db.exec(sql);
    } catch (error) {
      const obj = parseTrackedDdl(sql);
      if (!obj || !del.get(...obj)) {
        throw error;
      }
      try {
        replaceDevObject(db, obj, sql);
      } catch {
        throw error;
      }
      replaced ??= error as Error;
    }
  }
  if (replaced && violations().some((row) => !before.has(row))) {
    throw replaced;
  }
}
