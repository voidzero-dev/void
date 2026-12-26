import type { DatabaseSync } from 'node:sqlite';
import { tokenizeSql } from '@void/deploy-core';

/** Marks a trigger `void db generate` owns. SQLite keeps it in the stored `CREATE TRIGGER`. */
export const MANAGED_TRIGGER_MARKER = '-- void:managed';

const BREAKPOINT = '\n--> statement-breakpoint\n';

/** Quote a SQLite identifier the way drizzle-kit does, with backticks. */
export function quoteSqliteIdentifier(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``;
}

/** A trigger as the schema declares it, or as SQLite stores it. */
export type SqliteTriggerDefinition = {
  name: string;
  /** The table the trigger is attached to. */
  table: string;
  sql: string;
};

type SqliteTriggerChangeKind =
  | 'new'
  | 'changed'
  | 'removed'
  | 'adopted'
  | 'recreated'
  | 'kept'
  | 'untouched';

export type SqliteTriggerChange = {
  name: string;
  kind: SqliteTriggerChangeKind;
  /** For `recreated` and `kept`: the table this migration changes that the trigger depends on. */
  table?: { name: string; change: 'rebuilt' | 'set aside' | 'changed' };
};

/** What a migration does to triggers: drops before the table SQL, creates after it. */
export type SqliteTriggerPlan = {
  drops: Array<string>;
  creates: Array<string>;
  /** Every stored and declared trigger, including hand-written ones the migration leaves alone. */
  changes: Array<SqliteTriggerChange>;
};

export function readSqliteTriggers(db: DatabaseSync): Array<SqliteTriggerDefinition> {
  return db
    .prepare(
      'SELECT name, tbl_name AS "table", sql FROM sqlite_master WHERE type = \'trigger\' AND sql IS NOT NULL ORDER BY name',
    )
    .all() as Array<SqliteTriggerDefinition>;
}

export function readSqliteTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((row) => row.name.toLowerCase()));
}

export function isManagedTrigger(sql: string): boolean {
  for (const segment of tokenizeSql(sql)) {
    if (
      segment.kind === 'line-comment' &&
      sql.slice(segment.start, segment.end).trim() === MANAGED_TRIGGER_MARKER
    ) {
      return true;
    }
  }
  return false;
}

/**
 * A form of a `CREATE TRIGGER` statement for comparing definitions. It drops comments, quoting,
 * case, whitespace and `IF NOT EXISTS`, and spells out the implied `FOR EACH ROW`, so a trigger
 * written by hand matches the same trigger rendered from the schema.
 */
export function canonicalTriggerSql(sql: string): string {
  let text = '';
  // String literals are set aside while whitespace is normalized, so `'a  b'` and `'a b'` differ.
  const strings: Array<string> = [];
  for (const segment of tokenizeSql(sql)) {
    const raw = sql.slice(segment.start, segment.end);
    if (segment.kind === 'sql') {
      text += raw.toUpperCase();
    } else if (segment.kind === 'string') {
      text += `\0${strings.push(raw) - 1}\0`;
    } else if (segment.kind === 'ident-quote') {
      text += ` ${raw.slice(1, -1).toUpperCase()} `;
    } else {
      text += ' ';
    }
  }
  text = text
    .replaceAll(/\s+/g, ' ')
    .replaceAll(/\s*([(),;=.])\s*/g, '$1')
    .trim()
    .replace(/;$/, '')
    .replace(/^CREATE TRIGGER IF NOT EXISTS /, 'CREATE TRIGGER ');
  const begin = text.search(/\bBEGIN\b/);
  if (begin !== -1 && !/\bFOR EACH ROW\b/.test(text.slice(0, begin))) {
    const when = text.slice(0, begin).search(/\bWHEN\b/);
    const at = when === -1 ? begin : when;
    text = `${text.slice(0, at).trimEnd()} FOR EACH ROW ${text.slice(at)}`;
  }
  return text.replaceAll(/\0(\d+)\0/g, (_, index: string) => strings[Number(index)]);
}

export function identifierName(token: string): string {
  return (/^[`"[]/.test(token) ? token.slice(1, -1) : token).toLowerCase();
}

export const IDENTIFIER: string = String.raw`(\`[^\`]+\`|"[^"]+"|\[[^\]]+\]|[\w$]+)`;

/** The tables a migration's table SQL changes, and the subsets it rebuilds and drops for good. */
export type SqliteTablesChangedBy = {
  changed: Set<string>;
  rebuilt: Set<string>;
  dropped: Set<string>;
};

/**
 * The tables drizzle-kit's SQL drops, rebuilds, drops a column from or renames. A trigger on or
 * referring to one of them can block that SQL, or be deleted by it.
 */
export function tablesChangedBy(tableSql: string): SqliteTablesChangedBy {
  const dropped = new Set<string>();
  const renamedInto = new Set<string>();
  const changed = new Set<string>();
  for (const match of tableSql.matchAll(
    new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENTIFIER}`, 'gi'),
  )) {
    dropped.add(identifierName(match[1]));
  }
  const alter = new RegExp(
    String.raw`\bALTER\s+TABLE\s+${IDENTIFIER}\s+(DROP|RENAME)\b(?:\s+TO\s+${IDENTIFIER})?`,
    'gi',
  );
  for (const match of tableSql.matchAll(alter)) {
    const table = identifierName(match[1]);
    if (table.startsWith('__new_')) {
      renamedInto.add(table.slice('__new_'.length));
    } else {
      changed.add(table);
    }
  }
  const rebuilt = new Set([...dropped].filter((table) => renamedInto.has(table)));
  for (const table of dropped) {
    changed.add(table);
  }
  return {
    changed,
    rebuilt,
    dropped: new Set([...dropped].filter((table) => !rebuilt.has(table))),
  };
}

/** The index and table names of a `CREATE INDEX` statement. */
export function parseCreateIndex(statement: string): { index: string; table: string } | undefined {
  const m = new RegExp(
    String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?${IDENTIFIER}\s+ON\s+${IDENTIFIER}`,
    'i',
  ).exec(statement);
  return m ? { index: identifierName(m[1]), table: identifierName(m[2]) } : undefined;
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** The first of `tables` the trigger is attached to or refers to. */
function dependency(trigger: SqliteTriggerDefinition, tables: Set<string>): string | undefined {
  if (tables.has(trigger.table.toLowerCase())) {
    return trigger.table;
  }
  const words = canonicalTriggerSql(trigger.sql)
    .toLowerCase()
    .split(/[^\w$]+/);
  return words.find((word) => tables.has(word));
}

/**
 * Compare the triggers the migration history creates with the ones the schema declares, given
 * the table SQL drizzle-kit generated for this migration. `setAside` names the tables whose rows
 * the migration deletes and puts back while it rebuilds another, which must not run triggers.
 */
export function planSqliteTriggerChanges({
  stored,
  declared,
  tableSql,
  setAside,
}: {
  stored: Array<SqliteTriggerDefinition>;
  declared: Array<SqliteTriggerDefinition>;
  tableSql: string;
  setAside: Iterable<string>;
}): SqliteTriggerPlan {
  const { changed, rebuilt } = tablesChangedBy(tableSql);
  const aside = new Set([...setAside].map((name) => name.toLowerCase()));
  const describeTable = (name: string): NonNullable<SqliteTriggerChange['table']> => {
    const key = name.toLowerCase();
    return {
      name,
      change: rebuilt.has(key) ? 'rebuilt' : aside.has(key) ? 'set aside' : 'changed',
    };
  };
  const wanted = new Map(declared.map((trigger) => [trigger.name.toLowerCase(), trigger]));
  const existing = new Set(stored.map((trigger) => trigger.name.toLowerCase()));
  const drops: Array<string> = [];
  const recreate = new Set<string>();
  const keep: Array<SqliteTriggerDefinition> = [];
  const changes: Array<SqliteTriggerChange> = [];

  for (const trigger of stored) {
    const next = wanted.get(trigger.name.toLowerCase());
    const managed = isManagedTrigger(trigger.sql);
    const table = dependency(trigger, new Set([...(next ? changed : rebuilt), ...aside]));
    let change: SqliteTriggerChange | undefined;
    if (next) {
      if (canonicalTriggerSql(next.sql) !== canonicalTriggerSql(trigger.sql)) {
        change = { name: trigger.name, kind: 'changed' };
      } else if (!managed) {
        change = { name: trigger.name, kind: 'adopted' };
      } else if (table) {
        change = {
          name: trigger.name,
          kind: 'recreated',
          table: describeTable(table),
        };
      }
      if (change) {
        recreate.add(next.name.toLowerCase());
      }
    } else if (managed) {
      change = { name: trigger.name, kind: 'removed' };
    } else if (table) {
      // A trigger the schema doesn't declare is left alone, but a rebuild would delete it, and
      // setting a table's rows aside would run it.
      change = { name: trigger.name, kind: 'kept', table: describeTable(table) };
      keep.push(trigger);
    }
    if (change) {
      drops.push(trigger.name);
      changes.push(change);
    } else if (!next) {
      changes.push({ name: trigger.name, kind: 'untouched' });
    }
  }
  for (const trigger of declared) {
    if (!existing.has(trigger.name.toLowerCase())) {
      recreate.add(trigger.name.toLowerCase());
      changes.push({ name: trigger.name, kind: 'new' });
    }
  }

  return {
    drops: [...drops].sort(),
    creates: [
      ...declared.filter((trigger) => recreate.has(trigger.name.toLowerCase())).sort(byName),
      ...[...keep]
        .sort(byName)
        .map((trigger) => ({ ...trigger, sql: `${trigger.sql.trimEnd()};` })),
    ].map((trigger) => trigger.sql),
    changes: [...changes].sort(byName),
  };
}

/**
 * Wrap drizzle-kit's table SQL in the plan's drops and creates, one statement per breakpoint. A
 * file holding a single trigger statement still ends with one, so it stays breakpoint-framed and
 * its `BEGIN … END` body reaches D1 as one statement.
 */
export function writeSqliteTriggerMigration(tableSql: string, plan: SqliteTriggerPlan): string {
  const statements = [
    ...plan.drops.map((name) => `DROP TRIGGER ${quoteSqliteIdentifier(name)};`),
    ...(tableSql.trim() ? [tableSql.trim()] : []),
    ...plan.creates,
  ];
  return statements.join(BREAKPOINT) + (statements.length === 1 ? BREAKPOINT : '\n');
}

/**
 * The triggers the schema doesn't declare that were lost although their table still exists. A
 * table rebuild deletes them; generate and push must put them back.
 */
function lostUndeclaredTriggers({
  before,
  declared,
  after,
  tables,
}: {
  before: Array<SqliteTriggerDefinition>;
  declared: Array<SqliteTriggerDefinition>;
  after: Array<SqliteTriggerDefinition>;
  tables: Set<string>;
}): Array<SqliteTriggerDefinition> {
  const wanted = new Set(declared.map((trigger) => trigger.name.toLowerCase()));
  const found = new Set(after.map((trigger) => trigger.name.toLowerCase()));
  return before.filter(
    (trigger) =>
      !wanted.has(trigger.name.toLowerCase()) &&
      !isManagedTrigger(trigger.sql) &&
      !found.has(trigger.name.toLowerCase()) &&
      tables.has(trigger.table.toLowerCase()),
  );
}

/**
 * Check the triggers after replaying the whole history: each declared trigger exists, marked and
 * as declared; no trigger generate owns outlives its declaration; and no trigger the schema
 * doesn't declare was lost while its table still exists.
 */
export function verifySqliteTriggers({
  before,
  declared,
  after,
  tables,
}: {
  before: Array<SqliteTriggerDefinition>;
  declared: Array<SqliteTriggerDefinition>;
  after: Array<SqliteTriggerDefinition>;
  tables: Set<string>;
}): Array<string> {
  const problems: Array<string> = [];
  const found = new Map(after.map((trigger) => [trigger.name.toLowerCase(), trigger]));
  const wanted = new Set(declared.map((trigger) => trigger.name.toLowerCase()));
  for (const trigger of declared) {
    const stored = found.get(trigger.name.toLowerCase());
    if (!stored) {
      problems.push(
        `trigger ${trigger.name} is declared in the schema but the migrations don't create it`,
      );
    } else if (
      canonicalTriggerSql(stored.sql) !== canonicalTriggerSql(trigger.sql) ||
      !isManagedTrigger(stored.sql)
    ) {
      problems.push(`trigger ${trigger.name} in the migrations differs from the schema`);
    }
  }
  for (const trigger of after) {
    if (isManagedTrigger(trigger.sql) && !wanted.has(trigger.name.toLowerCase())) {
      problems.push(`trigger ${trigger.name} is no longer declared but the migrations keep it`);
    }
  }
  for (const trigger of lostUndeclaredTriggers({ before, declared, after, tables })) {
    problems.push(`trigger ${trigger.name} on ${trigger.table} would be deleted`);
  }
  return problems;
}

export function dropSqliteTrigger(db: DatabaseSync, name: string): void {
  db.exec(`DROP TRIGGER ${quoteSqliteIdentifier(name)}`);
}

/**
 * Put back the triggers a failed `void db push` dropped, from the SQL read before it. A trigger
 * whose table the push already changed may no longer apply; it is reported and skipped.
 */
export function restoreSqliteTriggers(
  db: DatabaseSync,
  before: Array<SqliteTriggerDefinition>,
): Array<string> {
  const current = new Set(readSqliteTriggers(db).map((trigger) => trigger.name.toLowerCase()));
  const failed: Array<string> = [];
  for (const trigger of before) {
    if (!current.has(trigger.name.toLowerCase())) {
      try {
        db.exec(trigger.sql);
      } catch {
        failed.push(trigger.name);
      }
    }
  }
  return failed;
}

/**
 * Bring a live database's triggers in line with the schema, for `void db push`. `before` holds
 * the triggers read before drizzle-kit pushed: a trigger the schema doesn't declare that the
 * push's table rebuild deleted is put back from its original SQL. Changes nothing if any trigger
 * can't be created.
 */
export function applySqliteTriggers(
  db: DatabaseSync,
  {
    before,
    declared,
  }: { before: Array<SqliteTriggerDefinition>; declared: Array<SqliteTriggerDefinition> },
): void {
  db.exec('BEGIN');
  try {
    syncSqliteTriggers(db, before, declared);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function syncSqliteTriggers(
  db: DatabaseSync,
  before: Array<SqliteTriggerDefinition>,
  declared: Array<SqliteTriggerDefinition>,
): void {
  const current = new Map(
    readSqliteTriggers(db).map((trigger) => [trigger.name.toLowerCase(), trigger]),
  );
  const wanted = new Set(declared.map((trigger) => trigger.name.toLowerCase()));
  for (const trigger of declared) {
    const stored = current.get(trigger.name.toLowerCase());
    if (
      stored &&
      isManagedTrigger(stored.sql) &&
      canonicalTriggerSql(stored.sql) === canonicalTriggerSql(trigger.sql)
    ) {
      continue;
    }
    if (stored) {
      dropSqliteTrigger(db, stored.name);
    }
    db.exec(trigger.sql);
  }
  for (const trigger of current.values()) {
    if (isManagedTrigger(trigger.sql) && !wanted.has(trigger.name.toLowerCase())) {
      dropSqliteTrigger(db, trigger.name);
    }
  }
  const lost = lostUndeclaredTriggers({
    before,
    declared,
    after: [...current.values()],
    tables: readSqliteTables(db),
  });
  for (const trigger of lost) {
    db.exec(trigger.sql);
  }
}
