import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'pathslash';
import type { DatabaseDialect } from '../config.ts';
import {
  findLegacyMigrationLayout,
  listMigrationFolders,
  MIGRATION_FILE,
  MIGRATION_SNAPSHOT_FILE,
  migrationName,
  readUpgradeMap,
  sha256,
} from './collect.ts';
import type { MigrationRename, UpgradeMap } from './collect.ts';
import { findUniqueConstraintCalls } from './schema-scan.ts';
import type { SqliteDatabase } from './sqlite.ts';
import { sqliteTransaction } from './sqlite.ts';

/**
 * How `void db upgrade` moves a drizzle-kit 0.x migrations folder to the 1.0 layout:
 *
 *   journal  meta/_journal.json lists the migrations   → `drizzle-kit up` moves them
 *   flat     hand-written `<name>.sql` files, no journal → Void moves each to `<name>/migration.sql`
 *   current  already on the 1.0 layout                  → only the records are renamed
 */
export type MigrationUpgradePlan = {
  kind: 'journal' | 'flat' | 'current';
  renames: Array<MigrationRename>;
  /**
   * What an earlier run left when it stopped during the move, relative to the migrations
   * folder: a flat file whose folder was already written in full, or a folder written in part.
   * `removeMoveLeftovers` deletes them before the move runs again.
   */
  leftovers: Array<string>;
};

type JournalEntry = { idx?: unknown; when?: unknown; tag?: unknown };

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/** The folder name `drizzle-kit up` gives a journal entry: its `when` in UTC, then the tag after the first `_`. */
export function upgradedFolderName(tag: string, when: number): string {
  const date = new Date(when);
  const stamp =
    `${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}` +
    `${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}`;
  const underscore = tag.indexOf('_');
  return `${stamp}_${underscore === -1 ? '' : tag.slice(underscore + 1)}`;
}

function readJournalEntries(migrationsDir: string, dir: string): Array<JournalEntry> | undefined {
  const path = join(migrationsDir, 'meta', '_journal.json');
  if (!existsSync(path)) {
    return undefined;
  }
  let journal: unknown;
  try {
    journal = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `db: Failed to parse ${dir}/meta/_journal.json: '${(error as Error).message}'. Restore it from version control, then run \`void db upgrade\` again.`,
      { cause: error },
    );
  }
  const entries = (journal as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) {
    throw new Error(
      `db: ${dir}/meta/_journal.json is malformed: it has no \`entries\` array. Restore it from version control, then run \`void db upgrade\` again.`,
    );
  }
  return entries as Array<JournalEntry>;
}

function stem(file: string): string {
  return file.slice(0, -'.sql'.length);
}

function fail(dir: string, lines: Array<string>, fix: string): never {
  throw new Error(
    [`db: Cannot upgrade ${dir}/ to the drizzle-kit 1.0 layout:`, ...lines, '', fix].join('\n'),
  );
}

/**
 * Plan the upgrade of `migrationsDir` and check that it can finish. Throws, before any file
 * changes, for a state the upgrade cannot convert exactly: SQL outside the journal, a missing
 * file or snapshot, two migrations that would get one folder, or an order the move would change.
 */
export function planMigrationUpgrade(migrationsDir: string, dir: string): MigrationUpgradePlan {
  const existing = readUpgradeMap(migrationsDir);
  const legacy = findLegacyMigrationLayout(migrationsDir);
  if (!legacy) {
    return { kind: 'current', renames: existing?.renames ?? [], leftovers: [] };
  }
  if (existsSync(join(migrationsDir, 'migrations.js'))) {
    fail(
      dir,
      [`  - ${dir}/migrations.js imports each .sql file by its name, so the move would break it.`],
      `Delete ${dir}/migrations.js, then run \`void db upgrade\` again. Void reads the migration folders itself.`,
    );
  }
  const entries = readJournalEntries(migrationsDir, dir);
  const done = new Map((existing?.renames ?? []).map((rename) => [rename.from, rename]));
  const renames: Array<MigrationRename> = [];

  if (entries && entries.length > 0) {
    const problems: Array<string> = [];
    const tags = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      if (typeof entry.tag !== 'string' || typeof entry.when !== 'number') {
        problems.push(`  - journal entry ${index} has no string \`tag\` or number \`when\``);
        continue;
      }
      tags.add(entry.tag);
      const from = `${entry.tag}.sql`;
      const to = migrationName(upgradedFolderName(entry.tag, entry.when));
      const snapshot = `${entry.tag.split('_')[0]}_snapshot.json`;
      const sqlPath = join(migrationsDir, from);
      const previous = done.get(from);
      if (existsSync(sqlPath)) {
        if (!existsSync(join(migrationsDir, 'meta', snapshot))) {
          problems.push(
            `  - ${dir}/meta/${snapshot} is missing (drizzle-kit needs it for ${from})`,
          );
        }
        renames.push({ from, to, sha256: sha256(readFileSync(sqlPath)) });
      } else if (previous && previous.to === to && existsSync(join(migrationsDir, to))) {
        // An earlier run moved this one before it stopped.
        renames.push(previous);
      } else {
        problems.push(`  - ${dir}/${from} is listed in meta/_journal.json but missing`);
      }
    }
    for (const file of legacy.sqlFiles) {
      if (!tags.has(stem(file))) {
        problems.push(`  - ${dir}/${file} is not listed in meta/_journal.json`);
      }
    }
    if (problems.length > 0) {
      fail(
        dir,
        problems,
        'Restore the missing files from version control, or add each listed file to meta/_journal.json (or delete it), then run `void db upgrade` again. No file was changed.',
      );
    }
  } else {
    if (legacy.snapshots.length > 0) {
      fail(
        dir,
        [`  - ${dir}/meta/ holds snapshots such as ${legacy.snapshots[0]} but no journal entries`],
        'This is a partial drizzle-kit state. Restore meta/_journal.json from version control, or delete the meta/ folder if the migrations are hand-written, then run `void db upgrade` again. No file was changed.',
      );
    }
    for (const rename of existing?.renames ?? []) {
      if (!legacy.sqlFiles.includes(rename.from) && existsSync(join(migrationsDir, rename.to))) {
        renames.push(rename);
      }
    }
    for (const file of legacy.sqlFiles) {
      renames.push({
        from: file,
        to: migrationName(stem(file)),
        sha256: sha256(readFileSync(join(migrationsDir, file))),
      });
    }
  }

  // Two migrations in one folder, or a folder that already exists, would lose a migration.
  const targets = new Map<string, string>();
  const problems: Array<string> = [];
  const leftovers: Array<string> = [];
  const moving = new Set(legacy.sqlFiles);
  for (const rename of renames) {
    const other = targets.get(rename.to);
    if (other) {
      problems.push(`  - ${other} and ${rename.from} would both move to ${rename.to}`);
    }
    targets.set(rename.to, rename.from);
    if (moving.has(rename.from) && existsSync(join(migrationsDir, rename.to.split('/')[0]))) {
      // void-upgrade.json is written before the move, so it names a move that was cut short.
      const leftover =
        done.get(rename.from)?.to === rename.to
          ? interruptedMove(migrationsDir, rename)
          : undefined;
      if (leftover === undefined) {
        problems.push(
          `  - ${rename.from} would move to ${rename.to}, but that folder already exists`,
        );
      } else if (leftover === EDITED_FOLDER) {
        problems.push(
          `  - ${rename.from} came back, but ${rename.to} already exists and holds different SQL. Keep one of them: delete ${rename.from} to keep the folder, or delete the folder to move ${rename.from} again`,
        );
      } else {
        leftovers.push(leftover);
      }
    }
  }
  if (problems.length > 0) {
    fail(
      dir,
      problems,
      entries && entries.length > 0
        ? 'drizzle-kit names each folder after the `when` time of its journal entry. Give each entry a `when` at least one second apart in meta/_journal.json, then run `void db upgrade` again. No file was changed.'
        : 'Rename the files so each one gets its own folder, then run `void db upgrade` again. No file was changed.',
    );
  }

  // Migrations run in folder-name order, so the move must keep the order they ran in.
  const before = [...renames].sort((a, b) => compareNames(a.from, b.from));
  // Void sorts by folder name, so `a` runs before `a-b` although `a.sql` sorted after `a-b.sql`.
  const after = [...renames].sort((a, b) => compareNames(a.to.split('/')[0], b.to.split('/')[0]));
  if (before.some((rename, index) => rename !== after[index])) {
    fail(
      dir,
      [
        `  - before: ${before.map((rename) => rename.from).join(', ')}`,
        `  - after:  ${after.map((rename) => rename.to.split('/')[0]).join(', ')}`,
      ],
      entries && entries.length > 0
        ? 'The new folder names would run the migrations in another order. Set each `when` in meta/_journal.json so the times follow the order of the entries, then run `void db upgrade` again. No file was changed.'
        : 'The new folder names would run the migrations in another order. Rename the files so they sort the same with and without the `.sql` extension, then run `void db upgrade` again. No file was changed.',
    );
  }

  return { kind: entries && entries.length > 0 ? 'journal' : 'flat', renames, leftovers };
}

/** `interruptedMove` result for a folder whose migration.sql differs from the flat file. */
const EDITED_FOLDER = Symbol('edited folder');

/**
 * What a move that was cut short left for `rename`, whose flat file and folder both exist:
 * the flat file when the folder already holds its snapshot and the same SQL (`drizzle-kit up`
 * writes both, then deletes the flat file), or the folder when it holds no SQL or the same SQL
 * without its snapshot. A folder whose migration.sql differs may hold the user's edit, so it is
 * never deleted (`EDITED_FOLDER`). Undefined for a folder that holds other files.
 */
function interruptedMove(
  migrationsDir: string,
  rename: MigrationRename,
): string | typeof EDITED_FOLDER | undefined {
  const folder = rename.to.split('/')[0];
  const entries = readdirSync(join(migrationsDir, folder));
  if (!entries.every((name) => name === MIGRATION_FILE || name === MIGRATION_SNAPSHOT_FILE)) {
    return undefined;
  }
  if (!entries.includes(MIGRATION_FILE)) {
    return `${folder}/`;
  }
  if (sha256(readFileSync(join(migrationsDir, folder, MIGRATION_FILE))) !== rename.sha256) {
    return EDITED_FOLDER;
  }
  return entries.includes(MIGRATION_SNAPSHOT_FILE) ? rename.from : `${folder}/`;
}

/** Delete what a move that was cut short left (see `MigrationUpgradePlan.leftovers`). */
export function removeMoveLeftovers(migrationsDir: string, leftovers: Array<string>): void {
  for (const leftover of leftovers) {
    rmSync(join(migrationsDir, leftover), { recursive: true, force: true });
  }
}

/**
 * The snapshot format drizzle-kit 1.0.0-rc.6 writes for each dialect (the version each
 * `*Validator` in drizzle-kit's utils-node checks). An older one is a 0.x snapshot that
 * `drizzle-kit up` has not converted.
 */
const LATEST_SNAPSHOT_VERSION: Record<DatabaseDialect, number> = {
  sqlite: 7,
  postgresql: 10,
  mysql: 6,
};

/**
 * Migration folders whose snapshot.json is older than drizzle-kit 1.0's format, as
 * `<folder>/snapshot.json`. `drizzle-kit up` moves every folder before it converts any
 * snapshot, so a run that failed in between leaves these, and `generate` refuses them.
 */
export function findOutdatedSnapshots(
  migrationsDir: string,
  dialect: DatabaseDialect,
): Array<string> {
  const outdated: Array<string> = [];
  for (const { folder, hasSnapshot } of listMigrationFolders(migrationsDir)) {
    if (!hasSnapshot) {
      continue;
    }
    const name = `${folder}/${MIGRATION_SNAPSHOT_FILE}`;
    let version: number;
    try {
      const snapshot = JSON.parse(readFileSync(join(migrationsDir, name), 'utf8')) as {
        version?: unknown;
      } | null;
      version = Number(snapshot?.version);
    } catch {
      // drizzle-kit up reports a snapshot it cannot read.
      version = Number.NaN;
    }
    if (!(version >= LATEST_SNAPSHOT_VERSION[dialect])) {
      outdated.push(name);
    }
  }
  return outdated;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Move hand-written `<name>.sql` files to `<name>/migration.sql`, and drop an empty journal. */
export function moveFlatMigrations(migrationsDir: string, renames: Array<MigrationRename>): void {
  for (const rename of renames) {
    const from = join(migrationsDir, rename.from);
    if (!existsSync(from)) {
      continue;
    }
    mkdirSync(join(migrationsDir, rename.to.split('/')[0]), { recursive: true });
    renameSync(from, join(migrationsDir, rename.to));
  }
  const metaDir = join(migrationsDir, 'meta');
  if (existsSync(metaDir)) {
    const left = readdirSync(metaDir).filter((name) => name !== '_journal.json');
    if (left.length === 0) {
      rmSync(metaDir, { recursive: true, force: true });
    }
  }
}

/**
 * Check every migration landed in its folder with the same SQL. A folder drizzle-kit named
 * another way is found by the SQL's hash, and the returned map uses its real name. Without
 * `strict`, an existing folder is accepted as is.
 */
export function verifyUpgradedMigrations(
  migrationsDir: string,
  dir: string,
  renames: Array<MigrationRename>,
  options: { strict: boolean } = { strict: true },
): UpgradeMap {
  const legacy = findLegacyMigrationLayout(migrationsDir);
  if (legacy) {
    throw new Error(
      `db: The move to the drizzle-kit 1.0 layout did not finish: ${dir}/ still holds ${legacy.sqlFiles[0] ?? 'meta/'}. Run \`void db upgrade\` again; it continues from where it stopped.`,
    );
  }
  const byHash = new Map<string, Array<string>>();
  for (const { folder, hasSql } of listMigrationFolders(migrationsDir)) {
    if (hasSql) {
      const name = migrationName(folder);
      const hash = sha256(readFileSync(join(migrationsDir, folder, MIGRATION_FILE)));
      byHash.set(hash, [...(byHash.get(hash) ?? []), name]);
    }
  }
  const verified = renames.map((rename) => {
    const path = join(migrationsDir, rename.to);
    // After the move, the SQL may change only by a later edit, which a re-run must not refuse.
    if (existsSync(path) && (!options.strict || sha256(readFileSync(path)) === rename.sha256)) {
      return rename;
    }
    const matches = byHash.get(rename.sha256) ?? [];
    if (matches.length === 1) {
      return { ...rename, to: matches[0] };
    }
    throw new Error(
      `db: After the move, ${dir}/${rename.to} does not hold the SQL of ${rename.from}. Restore ${dir}/ from version control, then run \`void db upgrade\` again.`,
    );
  });
  return { version: 1, renames: verified };
}

/** The renames one store needs, and the migrations it records under both names. */
export type PendingRenames = {
  renames: Array<MigrationRename>;
  conflicts: Array<MigrationRename>;
};

/**
 * The renames one store needs: each migration it records under the old name only. A store
 * that records both names cannot be renamed safely, so it is returned as a conflict.
 */
export function pendingRenames(
  renames: Array<MigrationRename>,
  applied: Iterable<string>,
): PendingRenames {
  const names = new Set(applied);
  return {
    renames: renames.filter((rename) => names.has(rename.from) && !names.has(rename.to)),
    conflicts: renames.filter((rename) => names.has(rename.from) && names.has(rename.to)),
  };
}

export function renameConflictError(where: string, conflicts: Array<MigrationRename>): Error {
  return new Error(
    [
      `db: ${where} records these migrations under both the old and the new name:`,
      ...conflicts.map((rename) => `  - ${rename.from} and ${rename.to}`),
      '',
      'The migration probably ran twice. Check the database, delete the record you do not want from its migrations table, then run `void db upgrade` again.',
    ].join('\n'),
  );
}

/** Rename the records of a local SQLite database in one transaction. Returns how many changed. */
export function renameSqliteMigrationRecords(
  db: SqliteDatabase,
  renames: Array<MigrationRename>,
  where: string,
): number {
  let changed = 0;
  for (const table of ['_void_migrations', '_migrations']) {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(table);
    if (!exists) {
      continue;
    }
    const applied = (db.prepare(`SELECT name FROM ${table}`).all() as Array<{ name: unknown }>).map(
      (row) => String(row.name),
    );
    const pending = pendingRenames(renames, applied);
    if (pending.conflicts.length > 0) {
      throw renameConflictError(where, pending.conflicts);
    }
    if (pending.renames.length === 0) {
      continue;
    }
    const update = db.prepare(`UPDATE ${table} SET name = ? WHERE name = ?`);
    sqliteTransaction(db, () => {
      for (const rename of pending.renames) {
        update.run(rename.to, rename.from);
      }
    });
    changed += pending.renames.length;
  }
  return changed;
}

/** A schema call to replace before the next SQLite \`generate\`, and its replacement. */
export type UniqueCallToReplace = { at: string; call: string; replacement: string };

/** The names of the unique indexes in the newest migration snapshot. */
export function latestSnapshotUniqueIndexes(migrationsDir: string): Set<string> {
  const latest = listMigrationFolders(migrationsDir)
    .filter((entry) => entry.hasSnapshot)
    .at(-1);
  if (!latest) {
    return new Set();
  }
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(
      readFileSync(join(migrationsDir, latest.folder, MIGRATION_SNAPSHOT_FILE), 'utf8'),
    );
  } catch {
    return new Set();
  }
  const ddl = (snapshot as { ddl?: unknown } | null)?.ddl;
  if (!Array.isArray(ddl)) {
    return new Set();
  }
  return new Set(
    (ddl as Array<{ entityType?: unknown; isUnique?: unknown; name?: unknown }>)
      .filter((entry) => entry?.entityType === 'indexes' && entry.isUnique === true)
      .map((entry) => String(entry.name)),
  );
}

/**
 * SQLite schema calls that declare a unique constraint where the newest snapshot has the unique
 * index drizzle-kit 0.x created for it. drizzle-kit 1.0 writes \`.unique()\` and \`unique().on()\` as
 * constraints, so the next \`generate\` would rebuild the table with \`PRAGMA foreign_keys=OFF\`,
 * which D1 ignores. A \`uniqueIndex\` with the same name keeps the index as it is. PostgreSQL and
 * MySQL kept them as constraints, so they need no change.
 */
export function findUniqueCallsToReplace(
  files: Array<string>,
  migrationsDir: string,
): Array<UniqueCallToReplace> {
  const indexes = latestSnapshotUniqueIndexes(migrationsDir);
  if (indexes.size === 0) {
    return [];
  }
  return findUniqueConstraintCalls(files).flatMap((call) => {
    const name = call.names.find((candidate) => indexes.has(candidate));
    return name === undefined
      ? []
      : [{ at: `${call.file}:${call.line}`, call: call.call, replacement: call.replacement(name) }];
  });
}
