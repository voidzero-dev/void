import { mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { listDirectoryFiles } from '../project/source-tree.ts';
import { writeFileAtomic } from '../shared/atomic-write.ts';
import { deriveFromSource } from '../shared/source-analysis-cache.ts';

export function assertFlatMigrationLayout(migrationsDir: string): void {
  if (!existsSync(migrationsDir)) {
    return;
  }

  const entries = readdirSync(migrationsDir, { withFileTypes: true });
  const nested = entries.find(
    (entry) =>
      (entry.isDirectory() || entry.isSymbolicLink()) &&
      existsSync(join(migrationsDir, entry.name, 'migration.sql')),
  );
  if (nested) {
    throw new Error(
      `db: Unsupported nested migration folder '${join(migrationsDir, nested.name)}'. Void migrations use flat .sql files from drizzle-kit 0.x.`,
    );
  }
}

/**
 * Collect all .sql migration files from the migrations directory,
 * sorted by filename (lexicographic order). A migration that can't be read, such as a link
 * whose target is gone, fails here, before any migration applies.
 */
export function collectMigrations(migrationsDir: string): Array<{ name: string; sql: string }> {
  return listDirectoryFiles(migrationsDir, { includeUnreadable: true })
    .filter((f) => f.endsWith('.sql') && f !== 'seed.sql')
    .map((name) => ({
      name,
      sql: deriveFromSource(join(migrationsDir, name), 'migration-sql', (sql) => sql),
    }));
}

type DrizzleJournalEntry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};

export type DrizzleJournal = {
  version: string;
  dialect: string;
  entries: Array<DrizzleJournalEntry>;
};

/** Ends each error that a merge or a partial commit can cause. The guide has the steps. */
export function mergedMigrationsHint(directory: string): string {
  return `If you merged or rebased a branch, or didn't commit everything in ${directory}/, follow https://void.cloud/guide/database#merged-migrations first.`;
}

/**
 * Read `db/migrations/meta/_journal.json` if it exists. Drizzle maintains
 * this file whenever `drizzle-kit generate` runs; every `.sql` migration
 * under `db/migrations/` should correspond to an entry whose `tag` is the
 * filename without the `.sql` suffix. `sourceRelative` adds the configured
 * `sourceDir` to the path in the parse error.
 */
export function readJournal(
  migrationsDir: string,
  sourceRelative: (path: string) => string = (path) => path,
): DrizzleJournal | undefined {
  const journalPath = join(migrationsDir, 'meta', '_journal.json');
  if (!existsSync(journalPath)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(journalPath, 'utf8')) as DrizzleJournal;
  } catch (err) {
    throw new Error(
      [
        `db: Failed to parse ${sourceRelative('db/migrations/meta/_journal.json')}: '${(err as Error).message}'. Restore the file from version control.`,
        mergedMigrationsHint(sourceRelative('db/migrations')),
      ].join('\n\n'),
      { cause: err },
    );
  }
}

/**
 * Write `db/migrations/meta/_journal.json` with pretty-printed JSON and a
 * trailing newline, matching the format Drizzle itself emits. Creates the
 * `meta/` directory if it does not yet exist.
 */
export function writeJournal(migrationsDir: string, journal: DrizzleJournal): void {
  const journalPath = join(migrationsDir, 'meta', '_journal.json');
  mkdirSync(dirname(journalPath), { recursive: true });
  writeFileAtomic(journalPath, JSON.stringify(journal, null, 2) + '\n');
}

/**
 * Drop the `.sql` extension from a migration filename, leaving any other
 * suffix untouched. Used to line filenames up with journal `tag` values.
 */
export function stripSqlExt(name: string): string {
  return name.endsWith('.sql') ? name.slice(0, -4) : name;
}
