import type { DatabaseSync } from 'node:sqlite';
import { tokenizeSql } from '@void/deploy-core';
import Database from 'better-sqlite3';
import { IDENTIFIER, identifierName, parseCreateIndex } from '../drizzle/sqlite-triggers.ts';
import { DEV_TABLE } from './runner.ts';
import type { SqliteDatabase } from './runner.ts';

type SqliteCol = [name: string, sig: string, dflt: string | null, notnull: number];
type TrackedDdl = readonly [kind: 'table' | 'index' | 'column', name: string, tbl: string];

const LEADING_SQL_COMMENTS = /^(?:[ \t\n\f\r\uFEFF]+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/;
const re = (p: string) => new RegExp(p, 'i');
const TABLE_DDL = re(`^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENTIFIER}\\s*\\(`);
const COL_DDL = re(
  `^ALTER\\s+TABLE\\s+${IDENTIFIER}\\s+ADD\\s+(?:COLUMN\\s+)?${IDENTIFIER}(?=[ \\t\\n\\f\\r;]|$)`,
);
const COL_SQL = `SELECT lower(name), json_array(name, upper(type), "notnull", pk, pk AND EXISTS (SELECT 1 FROM pragma_index_list(arg) WHERE origin = 'pk')), dflt_value, "notnull"
  FROM pragma_table_info(?) ORDER BY cid`;
const FK_SQL = `SELECT json_array(lower("table"), upper(on_update), upper(on_delete), json_group_array(json_array(lower("from"), lower(coalesce("to", ''))) ORDER BY seq))
  FROM pragma_foreign_key_list(?) GROUP BY id HAVING ? IS NULL OR max(lower("from") = ?) ORDER BY 1`;
const IDX_SQL = `SELECT json_array("unique", partial, (SELECT json_group_array(json_array(lower(name), desc, upper(coll)) ORDER BY seqno) FROM pragma_index_xinfo(il.name) WHERE key = 1))
  FROM pragma_index_list(?) AS il WHERE lower(il.name) = ? AND NOT EXISTS (SELECT 1 FROM pragma_index_xinfo(il.name) WHERE cid = -2)`;

// The pragmas above leave out parts of a definition, such as a generated column, an inline UNIQUE,
// a CHECK or a COLLATE, so only definitions made of these words are compared.
const INDEX_WORDS = new Set('create unique index if not exists on asc desc'.split(' '));
const TABLE_WORDS = new Set(
  (
    'create table if not exists alter add column integer text primary key null default true false ' +
    'foreign references on update delete no action cascade restrict set'
  ).split(' '),
);

function usesOnly(words: Set<string>, sql: string): boolean {
  let text = '';
  for (const { kind, start, end } of tokenizeSql(sql)) {
    text += kind === 'sql' ? sql.slice(start, end).toLowerCase() : ' ';
  }
  return text
    .split(/[\s(),;]+/)
    .every((word) => word === '' || /^[-+]?[\d.]+(?:e[-+]?\d+)?$/.test(word) || words.has(word));
}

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
  db.prepare(sql).run();
  if (obj) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${DEV_TABLE}(kind,name,tbl,PRIMARY KEY(kind,name,tbl))`);
    db.prepare(`INSERT OR IGNORE INTO ${DEV_TABLE} VALUES(?,?,?)`).run(...obj);
  }
}

function devObjectMatchesStatement(
  db: SqliteDatabase,
  [kind, name, tbl]: TrackedDdl,
  sql: string,
): boolean {
  const tblQ = "SELECT name, sql FROM sqlite_master WHERE type='table' AND lower(name)=?";
  const row = db.prepare<[string, string]>(tblQ).raw().get(tbl);
  if (!row?.[1]) {
    return false;
  }
  if (
    kind === 'index'
      ? !usesOnly(INDEX_WORDS, sql)
      : !usesOnly(TABLE_WORDS, sql) || !usesOnly(TABLE_WORDS, row[1])
  ) {
    return false;
  }
  const mem: SqliteDatabase = new Database(':memory:');
  try {
    if (kind === 'table' || kind === 'column') {
      const col = kind === 'column' ? name : null;
      if (col !== null) {
        mem.exec(`CREATE TABLE "${row[0].replaceAll('"', '""')}" (${name === '_' ? '__' : '_'})`);
      }
      mem.exec(sql);
      const cols = (d: SqliteDatabase) => d.prepare<SqliteCol>(COL_SQL).raw().all(tbl);
      const fks = (d: SqliteDatabase) => JSON.stringify(d.prepare(FK_SQL).raw().all(tbl, col, col));
      const devColQ = `SELECT name FROM ${DEV_TABLE} WHERE kind='column' AND tbl=?`;
      const devCols = new Set(db.prepare<[string]>(devColQ).raw().all(tbl).flat());
      let [cur, next] = [cols(db), cols(mem)];
      if (col !== null) {
        // The statement adds the column last, so only columns that no migration has added yet may follow it.
        const at = cur.findIndex(([c]) => c === col);
        if (cur.some(([c], i) => i !== at && devCols.has(c) !== i > at)) {
          return false;
        }
        [cur, next] = [cur.slice(at, at + 1), next.slice(-1)];
        devCols.add(col);
      }
      // Dev fills existing rows of a required column it adds with a default; Drizzle's SQL has none.
      const eq = ([c, s, d, n]: SqliteCol, i: number) =>
        s === next[i][1] &&
        (d === next[i][2] || (devCols.has(c) && n === 1 && next[i][2] === null));
      return cur.length > 0 && cur.length === next.length && cur.every(eq) && fks(db) === fks(mem);
    }
    mem.exec(row[1]);
    mem.exec(sql);
    const idx = (d: SqliteDatabase) => d.prepare<[string]>(IDX_SQL).raw().get(tbl, name)?.[0];
    const cur = idx(db);
    return cur !== undefined && cur === idx(mem);
  } catch {
    return false;
  } finally {
    mem.close();
  }
}

export function execStatementsSkippingDevObjects(
  db: SqliteDatabase,
  statements: Array<string>,
): void {
  const del = db.prepare(`DELETE FROM ${DEV_TABLE} WHERE kind=? AND name=? AND tbl=? RETURNING 1`);
  const delCols = db.prepare(`DELETE FROM ${DEV_TABLE} WHERE kind='column' AND tbl=?`);
  for (const sql of statements) {
    try {
      db.exec(sql);
    } catch (error) {
      const obj = parseTrackedDdl(sql);
      if (!obj || !del.get(...obj) || !devObjectMatchesStatement(db, obj, sql)) {
        throw error;
      }
      if (obj[0] === 'table') {
        // The skipped CREATE TABLE now defines the columns dev added, so a later ADD of one is a real duplicate.
        delCols.run(obj[2]);
      }
    }
  }
}
