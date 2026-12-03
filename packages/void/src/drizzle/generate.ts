import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { collectMigrations } from '../migrations/collect.ts';
import { openMigrationValidationDatabase } from '../migrations/sqlite-validation.ts';

type DirectorySnapshot = { files: Map<string, Buffer>; directories: Set<string> };

function snapshotDirectory(root: string): DirectorySnapshot {
  const files = new Map<string, Buffer>();
  const directories = new Set<string>();
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile()) {
        files.set(path, readFileSync(path));
      } else if (entry.isDirectory()) {
        directories.add(path);
      }
    }
  }
  return { files, directories };
}

/** Put `root` back as `previous` recorded it: restore files, remove new files and folders. */
function restoreDirectory(root: string, previous: DirectorySnapshot): void {
  const current = snapshotDirectory(root);
  for (const path of current.files.keys()) {
    if (!previous.files.has(path)) {
      bestEffort(() => rmSync(path, { force: true }));
    }
  }
  // Deepest first, so a new folder is empty when it is removed.
  for (const path of [...current.directories].sort((a, b) => b.length - a.length)) {
    if (!previous.directories.has(path)) {
      bestEffort(() => rmSync(path, { recursive: true, force: true }));
    }
  }
  for (const [path, contents] of previous.files) {
    bestEffort(() => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    });
  }
}

const bestEffort = (step: () => void): void => {
  try {
    step();
  } catch {
    // The drizzle-kit failure is the error worth reporting.
  }
};

/**
 * Record the Drizzle outputs under `migrationsDir` and return a rollback for a failed
 * `drizzle-kit generate`: it removes the migration folder drizzle-kit started, so a half-written
 * `<timestamp>_<name>/` cannot fail the layout check of later `void db` commands.
 */
export function snapshotDrizzleOutputs(migrationsDir: string): () => void {
  const previous = snapshotDirectory(migrationsDir);
  // Keep a new migrations directory so a retry can reuse it.
  return () => restoreDirectory(migrationsDir, previous);
}

/** Keep each migration's SQL and drizzle-kit snapshot together when generation fails validation. */
export async function generateValidatedSqliteMigrations(
  migrationsDir: string,
  generate: () => void,
): Promise<void> {
  // An existing invalid migration needs repair; generating from its target snapshot cannot fix it.
  try {
    (await openMigrationValidationDatabase(collectMigrations(migrationsDir))).close();
  } catch (cause) {
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)}\n` +
        'Repair the unapplied migration before generating again. Drizzle diffs snapshots; rerunning generation does not repair existing SQL.',
      { cause },
    );
  }

  const existed = existsSync(migrationsDir);
  const previous = snapshotDirectory(migrationsDir);
  try {
    generate();
    (await openMigrationValidationDatabase(collectMigrations(migrationsDir))).close();
  } catch (cause) {
    if (!existed) {
      rmSync(migrationsDir, { recursive: true, force: true });
    } else {
      restoreDirectory(migrationsDir, previous);
    }
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)}\n` +
        'Migration generation failed; the previous migrations and snapshots were restored. Review the schema change before retrying. For additive changes, use an additive migration rather than rebuilding existing tables.',
      { cause },
    );
  }
}
