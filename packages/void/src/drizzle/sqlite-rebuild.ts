import type { DatabaseSync } from 'node:sqlite';
import { classifySqlMigration } from '@void/deploy-core';
import {
  fillTable,
  fillTables,
  readStoredColumns,
  readTableNames,
} from '../migrations/sqlite-probe.ts';
import { SqliteMigrationError } from '../migrations/sqlite-validation.ts';
import {
  dropSqliteTrigger,
  quoteSqliteIdentifier,
  readSqliteTriggers,
  tablesChangedBy,
} from './sqlite-triggers.ts';

const BREAKPOINT = '\n--> statement-breakpoint\n';

/** Every other table that references `table`, directly or through another, parents first. */
function readReferencingTables(db: DatabaseSync, table: string): Array<string> {
  const names = readTableNames(db);
  const parents = new Map(
    names.map((name) => {
      const rows = db
        .prepare('SELECT "table" AS parent FROM pragma_foreign_key_list(?)')
        .all(name) as Array<{ parent: string }>;
      return [name, new Set(rows.map((row) => row.parent.toLowerCase()))];
    }),
  );
  const seen = new Set([table.toLowerCase()]);
  const ordered: Array<string> = [];
  const visit = (parent: string): void => {
    for (const name of names) {
      if (!seen.has(name.toLowerCase()) && parents.get(name)?.has(parent.toLowerCase())) {
        seen.add(name.toLowerCase());
        visit(name);
        ordered.unshift(name);
      }
    }
  };
  visit(table);
  return ordered;
}

/** `base`, with underscores added until none of `taken` has the name. */
function unusedName(base: string, taken: Array<string>): string {
  const names = new Set(taken.map((name) => name.toLowerCase()));
  let name = base;
  while (names.has(name.toLowerCase())) {
    name += '_';
  }
  return name;
}

/**
 * Copy a table's rows aside, and put them back into `target`. The rowid is kept too, because a
 * full-text index may refer to it, unless the table has none or its own columns hide every alias.
 */
function setRowsAside(db: DatabaseSync, table: string, target: string) {
  const columns = readStoredColumns(db, table).map((column) => column.name);
  const { withoutRowid } = db
    .prepare("SELECT wr AS withoutRowid FROM pragma_table_list WHERE schema = 'main' AND name = ?")
    .get(table) as { withoutRowid: number };
  const hidden = new Set(columns.map((column) => column.toLowerCase()));
  const rowid = withoutRowid
    ? undefined
    : ['rowid', '_rowid_', 'oid'].find((alias) => !hidden.has(alias));
  const aside = quoteSqliteIdentifier(unusedName(`__keep_${target}`, readTableNames(db)));
  const list = columns.map(quoteSqliteIdentifier).join(', ');
  const selected = rowid
    ? `${rowid} AS ${quoteSqliteIdentifier(unusedName('__rowid', columns))}, ${list}`
    : list;
  return {
    copy: `CREATE TABLE ${aside} AS SELECT ${selected} FROM ${quoteSqliteIdentifier(table)};`,
    restore: [
      `INSERT INTO ${quoteSqliteIdentifier(target)}(${rowid ? `${rowid}, ` : ''}${list}) SELECT * FROM ${aside};`,
      `DROP TABLE ${aside};`,
    ],
  };
}

/** Run the migration on a row in every table, and return the tables whose row it lost or changed. */
function findLostRows(
  db: DatabaseSync,
  statements: Array<string>,
  tables: Array<string>,
): Array<string> {
  const readRow = (table: string) =>
    db.prepare(`SELECT * FROM ${quoteSqliteIdentifier(table)}`).get();
  fillTables(db);
  const before = new Map(tables.map((table) => [table, readRow(table)]));
  db.exec('PRAGMA foreign_keys = ON; BEGIN;');
  for (const statement of statements) {
    const existing = new Set(readTableNames(db));
    db.exec(statement);
    // A kept row may reference a table this migration creates.
    if (/^CREATE TABLE `(?!__new_|__keep_)/.test(statement)) {
      for (const table of readTableNames(db)) {
        if (!existing.has(table)) {
          fillTable(db, table);
        }
      }
    }
  }
  db.exec('COMMIT');
  return tables.filter((table) => {
    const old = before.get(table);
    const row = readRow(table);
    return (
      !old ||
      !row ||
      Object.keys(row).some(
        (column) => column in old && String(row[column]) !== String(old[column]),
      )
    );
  });
}

/** A migration's table SQL, and the tables whose rows it sets aside while it rebuilds others. */
export type SqliteRebuildMigration = {
  sql: string;
  /** Each table set aside, with the rebuilt table it references. */
  setAside: Map<string, string>;
};

/**
 * Make drizzle-kit's table rebuilds keep the rows of the tables that reference the rebuilt one.
 *
 * SQLite changes a column by copying the table, dropping it and renaming the copy. The drop runs
 * `ON DELETE` actions down every reference. drizzle-kit turns foreign keys off around it, but D1
 * never does, and SQLite ignores that PRAGMA inside a transaction. So copy the rows of every
 * table below it aside, delete them, and put them back once the new table has its name. The
 * whole file is one transaction.
 *
 * `openHistory` opens a new database with the existing migrations applied.
 */
export function keepRowsThroughRebuilds(
  openHistory: () => DatabaseSync,
  { name: migrationName, sql: tableSql }: { name: string; sql: string },
): SqliteRebuildMigration {
  const setAside = new Map<string, string>();
  const { rebuilt, dropped } = tablesChangedBy(tableSql);
  if (rebuilt.size === 0 && dropped.size === 0) {
    return { sql: tableSql, setAside };
  }
  const openWithoutTriggers = (): DatabaseSync => {
    const db = openHistory();
    for (const trigger of readSqliteTriggers(db)) {
      dropSqliteTrigger(db, trigger.name);
    }
    return db;
  };
  const classified = classifySqlMigration(tableSql);
  const generated =
    classified.kind === 'breakpoint-framed' ? classified.statements : [tableSql.trim()];
  const statements: Array<string> = [];
  using db = openWithoutTriggers();
  const run = (statement: string): void => {
    try {
      db.exec(statement);
    } catch (cause) {
      throw new SqliteMigrationError(migrationName, cause);
    }
    statements.push(statement);
  };

  const postponed: Array<{ table: string; statement: string }> = [];
  let restore: Array<string> = [];
  for (const statement of generated) {
    if (/^PRAGMA foreign_keys\b/i.test(statement)) {
      continue;
    }
    const [table] = /^DROP TABLE\b/i.test(statement) ? tablesChangedBy(statement).changed : [];
    if (table && dropped.has(table)) {
      // drizzle-kit drops a removed table before it rebuilds the tables that referenced it.
      if (readReferencingTables(db, table).some((name) => !dropped.has(name.toLowerCase()))) {
        postponed.push({ table, statement });
        continue;
      }
    }
    // The rename follows the drop, and the rows can go back right after it.
    const rowsToRestore = restore;
    restore = [];
    if (table && rebuilt.has(table)) {
      const parent = readTableNames(db).find((name) => name.toLowerCase() === table) ?? table;
      const referencing = readReferencingTables(db, table);
      if (referencing.length > 0) {
        run(
          `-- Dropping ${parent} would delete or change rows that reference it, so set them aside.\nPRAGMA defer_foreign_keys=ON;`,
        );
      }
      for (const name of referencing) {
        // A table that references itself is set aside as its new copy.
        const own = name.toLowerCase() === `__new_${table}`;
        const target = own ? name.slice('__new_'.length) : name;
        setAside.set(target, setAside.get(target) ?? parent);
        const rows = setRowsAside(db, name, target);
        run(rows.copy);
        restore.push(...rows.restore);
      }
      const childrenFirst = [...referencing].reverse();
      for (const name of childrenFirst) {
        run(`DELETE FROM ${quoteSqliteIdentifier(name)};`);
      }
    }
    run(statement);
    for (const line of rowsToRestore) {
      run(line);
    }
  }
  for (const { table, statement } of postponed) {
    const referencing = readReferencingTables(db, table).filter(
      (name) => !dropped.has(name.toLowerCase()),
    );
    if (referencing.length > 0) {
      throw new Error(
        `Dropping ${table} would delete or break rows in ${referencing.join(', ')}. Remove the reference to ${table} in an earlier migration.`,
      );
    }
    run(statement);
  }

  if (setAside.size > 0) {
    const tables = [...setAside.keys()];
    let lost: Array<string>;
    let cause: unknown;
    try {
      using filled = openWithoutTriggers();
      lost = findLostRows(filled, statements, tables);
    } catch (error) {
      lost = tables;
      cause = error;
    }
    if (lost.length > 0) {
      throw new Error(
        `This change rebuilds ${[...new Set(setAside.values())].join(', ')}, and Void cannot keep the rows of ${lost.join(', ')}${cause instanceof Error ? ` (${cause.message})` : ''}.`,
        { cause },
      );
    }
  }
  return { sql: `${statements.join(BREAKPOINT)}\n`, setAside };
}
