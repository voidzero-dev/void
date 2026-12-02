import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'pathslash';

/**
 * Void migrations use drizzle-kit 1.0's folder layout: one folder per migration, named
 * `<YYYYMMDDHHMMSS>_<name>`, holding `migration.sql` and (for generated migrations)
 * `snapshot.json`. A migration's name is `<folder>/migration.sql`, the path relative to the
 * migrations folder, which is also the name wrangler records in `d1_migrations` with
 * `migrations_pattern = "<dir>/*\/migration.sql"`.
 */
export const MIGRATION_FILE = 'migration.sql';
export const MIGRATION_SNAPSHOT_FILE = 'snapshot.json';

/**
 * `void db upgrade` records here how each drizzle-kit 0.x migration was renamed, so the
 * upgrade can rename the applied-migration records of every database, including other
 * developers' local ones, after the files moved. The file is meant to be committed.
 */
export const UPGRADE_MAP_FILE = 'void-upgrade.json';

/** Top-level files that belong in the migrations folder next to the migration folders. */
const ALLOWED_TOP_LEVEL_FILES = new Set(['seed.sql', UPGRADE_MAP_FILE, 'migrations.js']);

export type CollectedMigration = { name: string; sql: string };

/** The parts of a drizzle-kit 0.x migrations folder still present in `migrationsDir`. */
export type LegacyMigrationLayout = {
  /** Flat `<tag>.sql` migration files. */
  sqlFiles: Array<string>;
  /** `meta/_journal.json` exists. */
  journal: boolean;
  /** `meta/<prefix>_snapshot.json` files. */
  snapshots: Array<string>;
};

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Find a drizzle-kit 0.x layout (flat `.sql` files and `meta/`), or undefined when there is
 * none. `seed.sql` is a seed, not a migration.
 */
export function findLegacyMigrationLayout(
  migrationsDir: string,
): LegacyMigrationLayout | undefined {
  if (!existsSync(migrationsDir)) {
    return undefined;
  }
  const sqlFiles = readdirSync(migrationsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.name.endsWith('.sql') &&
        entry.name !== 'seed.sql' &&
        !isDirectory(join(migrationsDir, entry.name)),
    )
    .map((entry) => entry.name)
    .sort();
  const metaDir = join(migrationsDir, 'meta');
  const journal = existsSync(join(metaDir, '_journal.json'));
  const snapshots = isDirectory(metaDir)
    ? readdirSync(metaDir)
        .filter((name) => name.endsWith('_snapshot.json'))
        .sort()
    : [];
  if (sqlFiles.length === 0 && !journal && snapshots.length === 0) {
    return undefined;
  }
  return { sqlFiles, journal, snapshots };
}

/** The error every command but `void db upgrade` gives for a drizzle-kit 0.x layout. */
export class LegacyMigrationLayoutError extends Error {
  constructor(dir: string, layout: LegacyMigrationLayout) {
    const found = [
      ...(layout.sqlFiles.length > 0
        ? [
            `${layout.sqlFiles.length === 1 ? 'a flat file' : 'flat files'} such as ${dir}/${layout.sqlFiles[0]}`,
          ]
        : []),
      ...(layout.journal ? [`${dir}/meta/_journal.json`] : []),
      ...(!layout.journal && layout.snapshots.length > 0
        ? [`${dir}/meta/${layout.snapshots[0]}`]
        : []),
    ];
    super(
      `db: ${dir}/ uses the drizzle-kit 0.x migration layout (${found.join(', ')}). ` +
        (layout.journal
          ? 'Run `void db upgrade` once to move it to the drizzle-kit 1.0 layout, one `<timestamp>_<name>/migration.sql` folder per journal entry, and to rename the applied-migration records to match.'
          : 'Run `void db upgrade` once to move it to the drizzle-kit 1.0 layout, where each flat file moves to a folder of the same name (`<name>.sql` to `<name>/migration.sql`), and to rename the applied-migration records to match.'),
    );
    this.name = 'LegacyMigrationLayoutError';
  }
}

/** Throw `LegacyMigrationLayoutError` when `migrationsDir` still holds a drizzle-kit 0.x layout. */
export function assertCurrentMigrationLayout(
  migrationsDir: string,
  dir: string = 'db/migrations',
): void {
  const legacy = findLegacyMigrationLayout(migrationsDir);
  if (legacy) {
    throw new LegacyMigrationLayoutError(dir, legacy);
  }
}

/** The migration folders in `migrationsDir`, sorted, each with its `migration.sql`. */
export function listMigrationFolders(
  migrationsDir: string,
): Array<{ folder: string; hasSql: boolean; hasSnapshot: boolean }> {
  if (!existsSync(migrationsDir)) {
    return [];
  }
  return readdirSync(migrationsDir)
    .filter((name) => name !== 'meta' && isDirectory(join(migrationsDir, name)))
    .sort()
    .map((folder) => ({
      folder,
      hasSql: existsSync(join(migrationsDir, folder, MIGRATION_FILE)),
      hasSnapshot: existsSync(join(migrationsDir, folder, MIGRATION_SNAPSHOT_FILE)),
    }))
    .filter((entry) => entry.hasSql || entry.hasSnapshot);
}

/** The migration name of a folder: `<folder>/migration.sql`. */
export function migrationName(folder: string): string {
  return `${folder}/${MIGRATION_FILE}`;
}

/**
 * Collect the migrations in `migrationsDir`, sorted by folder name (their timestamp). Throws
 * `LegacyMigrationLayoutError` for a drizzle-kit 0.x layout, so an app that has not run
 * `void db upgrade` is told to, instead of running with no migrations.
 */
export function collectMigrations(
  migrationsDir: string,
  dir: string = 'db/migrations',
): Array<CollectedMigration> {
  if (!existsSync(migrationsDir)) {
    return [];
  }
  assertCurrentMigrationLayout(migrationsDir, dir);
  return listMigrationFolders(migrationsDir)
    .filter((entry) => entry.hasSql)
    .map(({ folder }) => ({
      name: migrationName(folder),
      sql: readFileSync(join(migrationsDir, folder, MIGRATION_FILE), 'utf8'),
    }));
}

/** Top-level files in `migrationsDir` that are neither migration folders nor known files. */
export function listStrayMigrationFiles(migrationsDir: string): Array<string> {
  if (!existsSync(migrationsDir)) {
    return [];
  }
  return readdirSync(migrationsDir)
    .filter(
      (name) =>
        !ALLOWED_TOP_LEVEL_FILES.has(name) &&
        name.endsWith('.sql') &&
        !isDirectory(join(migrationsDir, name)),
    )
    .sort();
}

export type MigrationRename = {
  /** The drizzle-kit 0.x name, `<tag>.sql`. */
  from: string;
  /** The drizzle-kit 1.0 name, `<folder>/migration.sql`. */
  to: string;
  /** SHA-256 of the migration's SQL, which the move keeps byte for byte. */
  sha256: string;
};

export type UpgradeMap = {
  version: 1;
  renames: Array<MigrationRename>;
};

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Read `void-upgrade.json`, or undefined when the project was never upgraded. */
export function readUpgradeMap(migrationsDir: string): UpgradeMap | undefined {
  const path = join(migrationsDir, UPGRADE_MAP_FILE);
  if (!existsSync(path)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `db: Failed to parse ${UPGRADE_MAP_FILE}: '${(error as Error).message}'. Restore it from version control.`,
      { cause: error },
    );
  }
  const map = parsed as Partial<UpgradeMap> | null;
  if (
    map === null ||
    typeof map !== 'object' ||
    map.version !== 1 ||
    !Array.isArray(map.renames) ||
    !map.renames.every(
      (rename) =>
        rename !== null &&
        typeof rename === 'object' &&
        typeof rename.from === 'string' &&
        typeof rename.to === 'string' &&
        typeof rename.sha256 === 'string',
    )
  ) {
    throw new Error(
      `db: ${UPGRADE_MAP_FILE} is malformed: expected { "version": 1, "renames": [{ "from", "to", "sha256" }] }. Restore it from version control.`,
    );
  }
  return map as UpgradeMap;
}

/** Write `void-upgrade.json` in one step: a crash leaves the old file or the new one. */
export function writeUpgradeMap(migrationsDir: string, map: UpgradeMap): void {
  const path = join(migrationsDir, UPGRADE_MAP_FILE);
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(map, null, 2) + '\n');
  renameSync(temp, path);
}

/**
 * Applied-migration names that `void db upgrade` renamed, but that a database still records
 * under their old name. Such a database needs `void db upgrade` before it can migrate: its
 * migrations would otherwise look unapplied and run again.
 */
export function findUnrenamedMigrations(
  migrationsDir: string,
  appliedNames: Iterable<string>,
): Array<MigrationRename> {
  const map = readUpgradeMap(migrationsDir);
  if (!map) {
    return [];
  }
  const applied = new Set(appliedNames);
  return map.renames.filter((rename) => applied.has(rename.from) && !applied.has(rename.to));
}

/** The error for a database whose records still use drizzle-kit 0.x names. */
export function unrenamedMigrationsError(where: string, renames: Array<MigrationRename>): Error {
  return new Error(
    [
      `${where} records ${renames.length === 1 ? 'a migration' : 'migrations'} under ${renames.length === 1 ? 'its' : 'their'} drizzle-kit 0.x name:`,
      ...renames.map((rename) => `  - ${rename.from} (now ${rename.to})`),
      '',
      'Run `void db upgrade` to rename the records, so these migrations do not run again.',
    ].join('\n'),
  );
}

/** Throw `unrenamedMigrationsError` when `where` still records drizzle-kit 0.x names. */
export function assertNoUnrenamedMigrations(
  migrationsDir: string,
  appliedNames: Iterable<string>,
  where: string,
): void {
  const unrenamed = findUnrenamedMigrations(migrationsDir, appliedNames);
  if (unrenamed.length > 0) {
    throw unrenamedMigrationsError(where, unrenamed);
  }
}

/**
 * Add `previousName`, the drizzle-kit 0.x name from `void-upgrade.json`, to each migration that
 * `void db upgrade` renamed. A deploy uses it to find a database that still records old names.
 */
export function withPreviousNames(
  migrationsDir: string,
  migrations: Array<CollectedMigration>,
): Array<CollectedMigration & { previousName?: string }> {
  const previous = new Map(
    (readUpgradeMap(migrationsDir)?.renames ?? []).map((rename) => [rename.to, rename.from]),
  );
  return migrations.map((migration) => {
    const previousName = previous.get(migration.name);
    return previousName === undefined ? migration : { ...migration, previousName };
  });
}
