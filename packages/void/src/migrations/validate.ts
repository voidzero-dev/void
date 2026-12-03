import { hasStandalonePragma } from '@void/deploy-core';
import {
  assertCurrentMigrationLayout,
  listMigrationFolders,
  MIGRATION_FILE,
  MIGRATION_SNAPSHOT_FILE,
  migrationName,
} from './collect.ts';
import { DESTRUCTIVE_PRAGMA, getExecutableSql } from './plan.ts';

export type MigrationFile = {
  name: string;
  sql: string;
  destructive: boolean;
};

/**
 * Destructive SQL patterns that are rejected unless the migration
 * contains the `-- void:allow-destructive` pragma comment.
 */
const DESTRUCTIVE_PATTERNS = [
  /\bDROP\s+TABLE\b/i,
  /\bDROP\s+VIEW\b/i,
  /\bDROP\s+INDEX\b/i,
  /\bDROP\s+TRIGGER\b/i,
  /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+COLUMN\b/i,
  /\bALTER\s+TABLE\b[\s\S]*\bRENAME\b[\s\S]*\bTO\b/i,
  /\bTRUNCATE\b/i,
  /\bINSERT\s+OR\s+REPLACE\b/i,
];

function splitExecutableStatements(sql: string): Array<string> {
  return sql
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

function hasTopLevelKeyword(statement: string, keyword: string): boolean {
  let depth = 0;
  for (let index = 0; index < statement.length; index++) {
    const character = statement[index];
    if (character === '(') {
      depth++;
      continue;
    }
    if (character === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) {
      continue;
    }
    if (
      statement.slice(index, index + keyword.length).toUpperCase() === keyword &&
      !/[A-Z0-9_]/i.test(statement[index - 1] ?? '') &&
      !/[A-Z0-9_]/i.test(statement[index + keyword.length] ?? '')
    ) {
      return true;
    }
  }
  return false;
}

function hasUnboundedWrite(statement: string): boolean {
  // Referential actions in table definitions are not UPDATE/DELETE statements.
  // ALTER TABLE ADD ... REFERENCES may declare them outside parentheses, too.
  if (/^(?:CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?|ALTER\s+)TABLE\b/i.test(statement)) {
    return false;
  }
  if (/\bDELETE\s+FROM\b/i.test(statement)) {
    return !hasTopLevelKeyword(statement, 'WHERE');
  }
  if (/\bUPDATE\b[\s\S]*\bSET\b/i.test(statement)) {
    return !hasTopLevelKeyword(statement, 'WHERE');
  }
  return false;
}

/**
 * Check if a SQL migration contains destructive operations.
 */
export function isDestructive(sql: string): boolean {
  const executable = getExecutableSql(sql.replaceAll(/\r\n?/g, '\n'));
  return splitExecutableStatements(executable).some((statement) => {
    return (
      DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(statement)) ||
      hasUnboundedWrite(statement)
    );
  });
}

/**
 * Validate migration files. Returns the validated list with destructive flags.
 * Throws if any destructive migration lacks the allow-destructive pragma.
 */
export function validateMigrations(
  files: Array<{ name: string; sql: string }>,
): Array<MigrationFile> {
  const results: Array<MigrationFile> = [];
  const errors: Array<string> = [];

  for (const file of files) {
    const destructive = isDestructive(file.sql);
    if (destructive && !hasStandalonePragma(file.sql, DESTRUCTIVE_PRAGMA)) {
      errors.push(file.name);
    }
    results.push({ name: file.name, sql: file.sql, destructive });
  }

  if (errors.length > 0) {
    throw new Error(
      `Destructive migrations detected without pragma:\n` +
        errors.map((f) => `  - ${f}`).join('\n') +
        `\n\nAdd "${DESTRUCTIVE_PRAGMA}" to each file to allow the migration locally and on deploy.`,
    );
  }

  return results;
}

/** True when drizzle-kit manages the migrations: at least one folder has a `snapshot.json`. */
export function hasDrizzleSnapshots(migrationsDir: string): boolean {
  return listMigrationFolders(migrationsDir).some((entry) => entry.hasSnapshot);
}

/**
 * Assert that `migrationsDir` holds a coherent drizzle-kit 1.0 layout:
 * - no drizzle-kit 0.x files (`LegacyMigrationLayoutError`, which names `void db upgrade`);
 * - no folder with a `snapshot.json` but no `migration.sql` (a half-deleted migration);
 * - once drizzle-kit manages the folder, every later migration has a snapshot. The runners apply
 *   every `migration.sql`, but `drizzle-kit generate` diffs against the newest snapshot only, so a
 *   migration after it without one would reach the database without drizzle-kit knowing about it.
 *
 * Migrations before the first snapshot are hand-written history: the first snapshot already
 * describes the schema they build. drizzle-kit 0.x wrote no snapshots for them when a project
 * adopted it this way, so `drizzle-kit up` leaves them without one. A folder without any
 * snapshot is a hand-written project and is not checked further.
 * `sourceRelative` (`ProjectPaths.sourceRelative`) adds the configured `sourceDir` to the
 * paths in error messages.
 */
export function assertMigrationLayout(
  migrationsDir: string,
  sourceRelative: (path: string) => string = (path) => path,
): void {
  const dir = sourceRelative('db/migrations');
  assertCurrentMigrationLayout(migrationsDir, dir);
  const folders = listMigrationFolders(migrationsDir);

  const withoutSql = folders.filter((entry) => !entry.hasSql);
  if (withoutSql.length > 0) {
    throw new Error(
      [
        `These migration folders in ${dir}/ have a ${MIGRATION_SNAPSHOT_FILE} but no ${MIGRATION_FILE}:`,
        ...withoutSql.map((entry) => `  - ${dir}/${entry.folder}`),
        '',
        `Restore ${MIGRATION_FILE} from version control, or delete the folder if the migration was meant to be removed.`,
      ].join('\n'),
    );
  }

  const firstSnapshot = folders.findIndex((entry) => entry.hasSnapshot);
  if (firstSnapshot === -1) {
    return;
  }
  const withoutSnapshot = folders.slice(firstSnapshot + 1).filter((entry) => !entry.hasSnapshot);
  if (withoutSnapshot.length > 0) {
    throw new Error(
      [
        `These migrations in ${dir}/ have no ${MIGRATION_SNAPSHOT_FILE}, so drizzle-kit does not know about them:`,
        ...withoutSnapshot.map((entry) => `  - ${dir}/${migrationName(entry.folder)}`),
        '',
        `Create hand-written migrations with \`void gen migration <name>\`, which adds the snapshot. Otherwise move their changes into \`${sourceRelative('db/schema.ts')}\`, delete the folders, and run \`void db generate\`.`,
      ].join('\n'),
    );
  }
}
