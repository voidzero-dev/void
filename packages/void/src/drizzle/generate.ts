import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'pathslash';
import { collectMigrations } from '../migrations/collect.ts';
import { describeRowLoss } from '../migrations/row-loss-error.ts';
import { findRowLoss } from '../migrations/row-loss.ts';
import { openMigrationValidationDatabase } from '../migrations/sqlite-validation.ts';
import { keepRowsThroughRebuilds } from './sqlite-rebuild.ts';
import {
  isManagedTrigger,
  planSqliteTriggerChanges,
  readSqliteTables,
  readSqliteTriggers,
  tablesChangedBy,
  verifySqliteTriggers,
  writeSqliteTriggerMigration,
} from './sqlite-triggers.ts';
import type { SqliteTriggerChange, SqliteTriggerDefinition } from './sqlite-triggers.ts';

function snapshotFiles(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        const path = join(entry.parentPath, entry.name);
        files.set(path, readFileSync(path));
      }
    }
  }
  return files;
}

function listFiles(dir: string, suffix: string): Set<string> {
  return new Set(existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(suffix)) : []);
}

const bestEffort = (step: () => void): void => {
  try {
    step();
  } catch {
    // The drizzle-kit failure is the error worth reporting.
  }
};

/**
 * Record the Drizzle outputs under `migrationsDir` and return a rollback for a
 * failed `drizzle-kit generate`, so partial files cannot fail the journal check
 * of later `void db` commands.
 */
export function snapshotDrizzleOutputs(migrationsDir: string): () => void {
  const metaDir = join(migrationsDir, 'meta');
  const journalPath = join(metaDir, '_journal.json');
  const metaDirExisted = existsSync(metaDir);
  const journal = existsSync(journalPath) ? readFileSync(journalPath) : null;
  const snapshots = listFiles(metaDir, '_snapshot.json');
  const sqlFiles = listFiles(migrationsDir, '.sql');
  const removeNewFiles = (dir: string, suffix: string, before: Set<string>): void => {
    for (const file of listFiles(dir, suffix)) {
      if (!before.has(file)) {
        bestEffort(() => unlinkSync(join(dir, file)));
      }
    }
  };

  return () => {
    if (metaDirExisted) {
      if (journal !== null) {
        bestEffort(() => writeFileSync(journalPath, journal));
      }
      bestEffort(() => removeNewFiles(metaDir, '_snapshot.json', snapshots));
    } else {
      bestEffort(() => rmSync(metaDir, { recursive: true, force: true }));
    }
    // Keep a new migrations directory so a retry can reuse it.
    bestEffort(() => removeNewFiles(migrationsDir, '.sql', sqlFiles));
  };
}

type SqliteColumnShape = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

function readSqliteTableShapes(db: DatabaseSync): Map<string, Array<SqliteColumnShape>> {
  const tables = db
    .prepare(
      String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`,
    )
    .all() as Array<{ name: string }>;
  return new Map(
    tables.map(({ name }) => [
      name,
      db.prepare('SELECT * FROM pragma_table_info(?)').all(name) as Array<SqliteColumnShape>,
    ]),
  );
}

/** A table the new migration adds, drops or changes, for the summary `void db generate` prints. */
export type SqliteTableChange = {
  name: string;
  kind: 'new' | 'dropped' | 'changed' | 'set aside';
  detail: string;
};

function describeColumnChange(before: SqliteColumnShape, after: SqliteColumnShape): string {
  const parts: Array<string> = [];
  if (before.type !== after.type) {
    parts.push(after.type || 'no type');
  }
  if (before.notnull !== after.notnull) {
    parts.push(after.notnull ? 'NOT NULL' : 'NULL');
  }
  if (before.dflt_value !== after.dflt_value) {
    parts.push(after.dflt_value === null ? 'no default' : `DEFAULT ${after.dflt_value}`);
  }
  if (before.pk !== after.pk) {
    parts.push(after.pk ? 'PRIMARY KEY' : 'not PRIMARY KEY');
  }
  return parts.length > 0 ? `${after.name} ${parts.join(' ')}` : '';
}

function diffSqliteTables(
  before: Map<string, Array<SqliteColumnShape>>,
  after: Map<string, Array<SqliteColumnShape>>,
  rebuilt: Set<string>,
  setAside: Map<string, string>,
): Array<SqliteTableChange> {
  const changes: Array<SqliteTableChange> = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(name);
    const next = after.get(name);
    if (!next) {
      changes.push({ name, kind: 'dropped', detail: 'dropped' });
      continue;
    }
    if (!old) {
      const count = next.length;
      changes.push({ name, kind: 'new', detail: `${count} column${count === 1 ? '' : 's'}` });
      continue;
    }
    const details: Array<string> = [];
    for (const column of next) {
      const previous = old.find((candidate) => candidate.name === column.name);
      const detail = previous ? describeColumnChange(previous, column) : `+ ${column.name}`;
      if (detail) {
        details.push(detail);
      }
    }
    for (const column of old) {
      if (!next.some((candidate) => candidate.name === column.name)) {
        details.push(`− ${column.name}`);
      }
    }
    if (rebuilt.has(name.toLowerCase())) {
      changes.push({
        name,
        kind: 'changed',
        detail: details.length > 0 ? `rebuilt: ${details.join(', ')}` : 'rebuilt',
      });
    } else if (details.length > 0) {
      changes.push({ name, kind: 'changed', detail: details.join(', ') });
    }
    const parent = setAside.get(name);
    if (parent && !rebuilt.has(name.toLowerCase())) {
      changes.push({
        name,
        kind: 'set aside',
        detail: `rows set aside while ${parent} is rebuilt`,
      });
    }
  }
  return changes;
}

/** What `void db generate` wrote, for the summary it prints. */
export type SqliteGenerationReport = {
  /** The migration written, if any; `custom` when only triggers changed. */
  migration?: { name: string; custom: boolean };
  tables: Array<SqliteTableChange>;
  /** Each stored and declared trigger; `origin` names the migration an adopted one came from. */
  triggers: Array<SqliteTriggerChange & { origin?: string }>;
  /** The triggers the full history replays to. */
  replayed: { declared: number; handWritten: number };
};

/** How generation writes the triggers the schema declares. */
export type SqliteTriggerGeneration = {
  /** The declared triggers, rendered to SQL. */
  declared: () => Array<SqliteTriggerDefinition>;
  /** Create an empty migration (`drizzle-kit generate --custom`) for trigger-only changes. */
  generateCustom: () => void;
};

/**
 * Keep SQL and Drizzle's snapshot/journal together when generation fails validation.
 *
 * Drizzle doesn't know triggers, so the migration history is their snapshot: replaying it gives
 * the triggers every database has. The trigger changes are written around drizzle-kit's table
 * SQL, drops first and creates last, and the full history must then replay to the declared
 * triggers.
 */
export async function generateValidatedSqliteMigrations(
  migrationsDir: string,
  generate: () => void,
  triggers: SqliteTriggerGeneration,
): Promise<SqliteGenerationReport> {
  // An existing invalid migration needs repair; generating from its target snapshot cannot fix it.
  const history = collectMigrations(migrationsDir);
  let stored: Array<SqliteTriggerDefinition>;
  let tablesBefore: Map<string, Array<SqliteColumnShape>>;
  // The migration that last created each trigger, named when generate adopts one.
  const origins = new Map<string, { migration: string; sql: string }>();
  try {
    const db = openMigrationValidationDatabase(history, (migration, replayed) => {
      for (const trigger of readSqliteTriggers(replayed)) {
        const name = trigger.name.toLowerCase();
        if (origins.get(name)?.sql !== trigger.sql) {
          origins.set(name, { migration: migration.name, sql: trigger.sql });
        }
      }
    });
    stored = readSqliteTriggers(db);
    tablesBefore = readSqliteTableShapes(db);
    db.close();
  } catch (cause) {
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)}\n` +
        'Repair the unapplied migration before generating again. Drizzle diffs snapshots; rerunning generation does not repair existing SQL.',
      { cause },
    );
  }

  const existed = existsSync(migrationsDir);
  const previous = snapshotFiles(migrationsDir);
  const known = new Set(history.map((migration) => migration.name));
  const added = () =>
    collectMigrations(migrationsDir).filter((migration) => !known.has(migration.name));
  let report: SqliteGenerationReport;
  try {
    generate();
    const declared = triggers.declared();
    let target = added().at(-1);
    let custom = false;
    const tableSql = target?.sql ?? '';
    const rebuild = keepRowsThroughRebuilds(history, {
      name: target?.name ?? '',
      sql: tableSql,
    });
    const plan = planSqliteTriggerChanges({
      stored,
      declared,
      tableSql,
      setAside: rebuild.setAside.keys(),
    });
    if (plan.drops.length > 0 || plan.creates.length > 0 || rebuild.sql !== tableSql) {
      if (!target) {
        triggers.generateCustom();
        target = added().at(-1);
        if (!target) {
          throw new Error('drizzle-kit did not create a migration for the trigger changes.');
        }
        custom = true;
      }
      writeFileSync(
        join(migrationsDir, target.name),
        writeSqliteTriggerMigration(rebuild.sql, plan),
      );
    }
    for (const migration of added()) {
      const loss = findRowLoss(history, migration);
      if (loss) {
        throw new Error(`${describeRowLoss({ name: migration.name, loss })}.`);
      }
    }
    const db = openMigrationValidationDatabase(collectMigrations(migrationsDir));
    try {
      const after = readSqliteTriggers(db);
      const problems = verifySqliteTriggers({
        before: stored,
        declared,
        after,
        tables: readSqliteTables(db),
      });
      report = {
        migration: target && { name: target.name, custom },
        tables: diffSqliteTables(
          tablesBefore,
          readSqliteTableShapes(db),
          tablesChangedBy(tableSql).rebuilt,
          rebuild.setAside,
        ),
        triggers: plan.changes.map((change) =>
          change.kind === 'adopted'
            ? { ...change, origin: origins.get(change.name.toLowerCase())?.migration }
            : change,
        ),
        replayed: {
          declared: declared.length,
          handWritten: after.filter((trigger) => !isManagedTrigger(trigger.sql)).length,
        },
      };
      if (problems.length > 0) {
        throw new Error(
          `The migrations don't match the schema's triggers:\n  - ${problems.join('\n  - ')}`,
        );
      }
    } finally {
      db.close();
    }
  } catch (cause) {
    if (!existed) {
      rmSync(migrationsDir, { recursive: true, force: true });
    } else {
      for (const path of snapshotFiles(migrationsDir).keys()) {
        if (!previous.has(path)) {
          rmSync(path);
        }
      }
      for (const [path, contents] of previous) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents);
      }
    }
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)}\n` +
        'Migration generation failed; previous SQL, snapshots and journal were restored. Review the schema change before retrying. For additive changes, use an additive migration rather than rebuilding existing tables.',
      { cause },
    );
  }
  return report;
}
