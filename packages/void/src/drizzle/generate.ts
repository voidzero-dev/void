import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'pathslash';
import { collectMigrations } from '../migrations/collect.ts';
import { openMigrationValidationDatabase } from '../migrations/sqlite-validation.ts';
import {
  planSqliteTriggerChanges,
  readSqliteTables,
  readSqliteTriggers,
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
): Promise<Array<SqliteTriggerChange>> {
  // An existing invalid migration needs repair; generating from its target snapshot cannot fix it.
  const history = collectMigrations(migrationsDir);
  let stored: Array<SqliteTriggerDefinition>;
  try {
    const db = await openMigrationValidationDatabase(history);
    stored = readSqliteTriggers(db);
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
  let changes: Array<SqliteTriggerChange> = [];
  try {
    generate();
    const declared = triggers.declared();
    let target = added().at(-1);
    const plan = planSqliteTriggerChanges({ stored, declared, tableSql: target?.sql ?? '' });
    if (plan.drops.length > 0 || plan.creates.length > 0) {
      if (!target) {
        triggers.generateCustom();
        target = added().at(-1);
        if (!target) {
          throw new Error('drizzle-kit did not create a migration for the trigger changes.');
        }
        target = { ...target, sql: '' };
      }
      writeFileSync(
        join(migrationsDir, target.name),
        writeSqliteTriggerMigration(target.sql, plan),
      );
      changes = plan.changes;
    }
    const db = await openMigrationValidationDatabase(collectMigrations(migrationsDir));
    try {
      const problems = verifySqliteTriggers({
        before: stored,
        declared,
        after: readSqliteTriggers(db),
        tables: readSqliteTables(db),
      });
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
  return changes;
}
