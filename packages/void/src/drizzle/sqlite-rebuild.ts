import type { DatabaseSync } from 'node:sqlite';
import { classifySqlMigration } from '@void/deploy-core';
import { readStoredColumns, readTableNames } from '../migrations/sqlite-tables.ts';
import type { AnySqliteDatabase } from '../migrations/sqlite-tables.ts';
import {
  openMigrationValidationDatabase,
  SqliteMigrationError,
} from '../migrations/sqlite-validation.ts';
import {
  dropSqliteTrigger,
  parseCreateIndex,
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

export type RowsAside = {
  copy: string;
  restore: string;
  /** Selects each row that `target` does not hold unchanged. */
  changed: string;
  drop: string;
};

/**
 * Copy a table's rows aside, and put them back into `target`. The rowid is kept too, because a
 * full-text index may refer to it, unless the table has none or its own columns hide every alias.
 */
export function setRowsAside(db: AnySqliteDatabase, table: string, target: string): RowsAside {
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
  const stored = rowid ? `${rowid}, ${list}` : list;
  const into = quoteSqliteIdentifier(target);
  return {
    copy: `CREATE TABLE ${aside} AS SELECT ${selected} FROM ${quoteSqliteIdentifier(table)};`,
    restore: `INSERT INTO ${into}(${stored}) SELECT * FROM ${aside};`,
    changed: `SELECT * FROM ${aside} EXCEPT SELECT ${stored} FROM ${into}`,
    drop: `DROP TABLE ${aside};`,
  };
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
 */
export function keepRowsThroughRebuilds(
  history: Array<{ name: string; sql: string }>,
  { name: migrationName, sql: tableSql }: { name: string; sql: string },
): SqliteRebuildMigration {
  const setAside = new Map<string, string>();
  const { rebuilt, dropped } = tablesChangedBy(tableSql);
  if (rebuilt.size === 0 && dropped.size === 0) {
    return { sql: tableSql, setAside };
  }
  const classified = classifySqlMigration(tableSql);
  const generated =
    classified.kind === 'breakpoint-framed' ? classified.statements : [tableSql.trim()];
  const statements: Array<string> = [];
  using db = openMigrationValidationDatabase(history);
  // The migration drops the triggers these tables need gone before this SQL runs.
  for (const trigger of readSqliteTriggers(db)) {
    dropSqliteTrigger(db, trigger.name);
  }
  const execute = (sql: string): void => {
    try {
      db.exec(sql);
    } catch (cause) {
      throw new SqliteMigrationError(migrationName, cause);
    }
  };
  const run = (statement: string): void => {
    execute(statement);
    statements.push(statement);
  };
  execute('BEGIN');

  const postponed: Array<{ table: string; statement: string }> = [];
  let restore: Array<string> = [];
  const indexed = new Set<string>();
  for (const [position, statement] of generated.entries()) {
    if (/^PRAGMA foreign_keys\b/i.test(statement) || indexed.has(statement)) {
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
        restore.push(rows.restore, rows.drop);
      }
      // Rows may reference a unique column, which needs its index back before they do.
      const indexes = generated
        .slice(position)
        .filter((later) => referencing.length > 0 && parseCreateIndex(later)?.table === table);
      restore.unshift(...indexes);
      for (const index of indexes) {
        indexed.add(index);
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
  execute('COMMIT');

  return { sql: `${statements.join(BREAKPOINT)}\n`, setAside };
}
