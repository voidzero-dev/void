import type { DeployManifest } from '@void/deploy-core';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db.ts';
import { migrationRenames, resources } from '../schema.ts';
import type { Resource } from '../types.ts';

/** A migration of a D1 database that got another name. */
export type MigrationRename = Readonly<{ from: string; to: string }>;

/** A rename as the database logs it. The platform's records have the same `id`. */
export type LoggedMigrationRename = MigrationRename & Readonly<{ id: string }>;

/** A rename in the platform's records. */
export type SavedMigrationRename = LoggedMigrationRename &
  Readonly<{
    /** An older platform made it, so the database can have it without logging it. */
    unlogged?: true;
  }>;

/** A bookmark that the platform gave out, to restore the database to. */
type DatabaseRestorePoint = Readonly<{
  bookmark: string;
  savedAt: string;
  /**
   * How many of the renames the database had, for those that it didn't log. Missing when nobody
   * corrected its names before.
   */
  renames?: number;
}>;

/** Cloudflare can't restore a database to an older bookmark, on any plan. */
const RESTORE_POINT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * What one D1 database has, saved with its resource. A deployment only knows what was applied while
 * it was live, which is the other question: what did this build have? Nothing here changes that.
 *
 * Read and write it under the project lock.
 */
type DatabaseMigrations = Readonly<{
  /**
   * The applied migrations, read from the database by a restore and kept current since. An empty
   * list means that the database has none. Without a list the database was never restored.
   */
  applied?: ReadonlyArray<string>;
  /** Every rename, in the order they happened. A name can come up more than once. */
  renames?: ReadonlyArray<SavedMigrationRename>;
  restorePoints?: ReadonlyArray<DatabaseRestorePoint>;
}>;

function databaseMigrations(database: Resource): DatabaseMigrations {
  return (database.metadata.migrations as DatabaseMigrations | undefined) ?? {};
}

async function saveDatabaseMigrations(
  tx: Db,
  database: Resource,
  changes: DatabaseMigrations,
): Promise<Resource> {
  const migrations = { ...databaseMigrations(database), ...changes };
  const metadata = { ...database.metadata, migrations };
  await tx.update(resources).set({ metadata }).where(eq(resources.id, database.id));
  return { ...database, metadata };
}

/**
 * The resource of a D1 database. An older platform saved renames for the whole project. They move
 * to the database here, unless the project has several and nobody can tell which one they were in.
 */
async function openDatabase(
  tx: Db,
  projectId: string,
  databaseId: string,
): Promise<Resource | undefined> {
  const databases = await tx
    .select()
    .from(resources)
    .where(and(eq(resources.project_id, projectId), eq(resources.type, 'd1')));
  const database = databases.find(({ cf_id }) => cf_id === databaseId);
  if (!database || databases.length > 1) {
    return database;
  }
  const older = await tx
    .delete(migrationRenames)
    .where(eq(migrationRenames.project_id, projectId))
    .returning();
  return older.length === 0
    ? database
    : saveDatabaseMigrations(tx, database, {
        renames: [
          ...(databaseMigrations(database).renames ?? []),
          ...older
            .sort((a, b) => a.created_at.localeCompare(b.created_at))
            .map(({ created_at, from_name, to_name }) => ({
              // The same one if this transaction fails after D1 logged it.
              id: `${created_at} ${from_name} ${to_name}`,
              from: from_name,
              to: to_name,
              unlogged: true as const,
            })),
        ],
      });
}

/** The parts of a deployment's manifest that say where its migrations run. */
export type DeployedMigrations = Readonly<{
  d1?: ReadonlyArray<string> | null;
  dialect?: string | null;
}>;

/** A saved manifest that isn't JSON says nothing, so it doesn't stop a list of deployments. */
export function deployedMigrations(manifest: string | null | undefined): DeployedMigrations {
  let build: Partial<DeployManifest>;
  try {
    build = JSON.parse(manifest ?? '{}') as Partial<DeployManifest>;
  } catch {
    return {};
  }
  return { d1: build.bindings?.d1, dialect: build.migrations?.dialect };
}

/** PostgreSQL and MySQL have no bookmark, and an app that uses them can have a D1 database too. */
export function usesExternalDatabase(dialect: string | null | undefined): boolean {
  return dialect === 'postgresql' || dialect === 'mysql';
}

/**
 * The D1 databases that a deployment can mean. Renaming a binding makes a new database and keeps
 * the old one, so the deployment's binding decides. Without one that matches, the answer is every
 * database of the project.
 */
export function deployedDatabases(
  projectResources: ReadonlyArray<Resource>,
  { d1 }: DeployedMigrations,
): ReadonlyArray<Resource> {
  const databases = projectResources.filter((resource) => resource.type === 'd1');
  const bound = databases.filter((database) => d1?.includes(database.binding_name));
  return databases.length > 1 && bound.length > 0 ? bound : databases;
}

/** The applied migrations of a database, or undefined when no restore ever read them. */
export function knownMigrations(database: Resource): ReadonlyArray<string> | undefined {
  return databaseMigrations(database).applied;
}

/** Save the complete list of a database that was just read. */
export async function saveKnownMigrations(
  tx: Db,
  projectId: string,
  databaseId: string,
  applied: ReadonlyArray<string>,
): Promise<void> {
  const database = await openDatabase(tx, projectId, databaseId);
  if (database) {
    await saveDatabaseMigrations(tx, database, { applied });
  }
}

/** Keep the list of a database current after a run. A list that isn't known stays unknown. */
export async function addKnownMigrations(
  tx: Db,
  projectId: string,
  databaseId: string,
  names: ReadonlyArray<string>,
): Promise<void> {
  const database = await openDatabase(tx, projectId, databaseId);
  const applied = database && knownMigrations(database);
  if (applied) {
    await saveDatabaseMigrations(tx, database, { applied: [...new Set([...applied, ...names])] });
  }
}

/** Save renames that the database has now. */
export async function saveMigrationRenames(
  tx: Db,
  projectId: string,
  databaseId: string,
  renames: ReadonlyArray<SavedMigrationRename>,
): Promise<void> {
  const database = await openDatabase(tx, projectId, databaseId);
  if (!database) {
    return;
  }
  const newNames = new Map(renames.map(({ from, to }) => [from, to]));
  const saved = databaseMigrations(database);
  await saveDatabaseMigrations(tx, database, {
    ...(saved.applied && { applied: saved.applied.map((name) => newNames.get(name) ?? name) }),
    renames: [...(saved.renames ?? []), ...renames],
  });
}

/** The renames of a database's log that a request made without getting to save them. */
export async function findUnsavedRenames(
  tx: Db,
  projectId: string,
  databaseId: string,
  log: ReadonlyArray<LoggedMigrationRename>,
): Promise<ReadonlyArray<LoggedMigrationRename>> {
  const database = await openDatabase(tx, projectId, databaseId);
  const saved = new Set(
    (database && databaseMigrations(database).renames)?.map((rename) => rename.id),
  );
  return log.filter(({ id }) => !saved.has(id));
}

/** Whether this rename already happened in the database, and the migration still has that name. */
export async function wasMigrationRenamed(
  tx: Db,
  projectId: string,
  databaseId: string,
  { from, to }: MigrationRename,
): Promise<boolean> {
  const database = await openDatabase(tx, projectId, databaseId);
  const renames = (database && databaseMigrations(database).renames) ?? [];
  const [last] = renames.filter((rename) => rename.from === to || rename.to === to).slice(-1);
  return last?.from === from && last.to === to;
}

/**
 * Remember which database a bookmark belongs to before anyone gets it. Set `corrected` to false
 * while an earlier restore may have left the old names in the database.
 */
export async function saveRestorePoint(
  tx: Db,
  projectId: string,
  databaseId: string,
  bookmark: string,
  { corrected = true }: { corrected?: boolean } = {},
): Promise<void> {
  const database = await openDatabase(tx, projectId, databaseId);
  if (!database) {
    return;
  }
  const { renames = [], restorePoints = [] } = databaseMigrations(database);
  if (restorePoints.some((point) => point.bookmark === bookmark)) {
    return;
  }
  const expired = new Date(Date.now() - RESTORE_POINT_LIFETIME_MS).toISOString();
  await saveDatabaseMigrations(tx, database, {
    restorePoints: [
      ...restorePoints.filter(({ savedAt }) => savedAt > expired),
      {
        bookmark,
        savedAt: new Date().toISOString(),
        ...(corrected && { renames: renames.length }),
      },
    ],
  });
}

/** The other database that this bookmark belongs to, if the platform saved it for that one only. */
export function findOtherBookmarkDatabase(
  projectResources: ReadonlyArray<Resource>,
  database: Resource,
  bookmark: string,
): Resource | undefined {
  const owners = projectResources.filter(
    (resource) =>
      resource.type === 'd1' &&
      databaseMigrations(resource).restorePoints?.some((point) => point.bookmark === bookmark),
  );
  return owners.some(({ id }) => id === database.id) ? undefined : owners[0];
}

/** Nobody can tell which names some migrations of a restored database should have. */
export class AmbiguousMigrationNamesError extends Error {
  constructor(names: ReadonlyArray<string>) {
    super(
      `An older platform moved names from one migration to another, and nothing says if the restored database is from before or after that. This affects ${names.join(', ')}. Undo the restore, then restore to a point after the renames. To check the names that the database has now, read its table _void_migrations.`,
    );
    this.name = 'AmbiguousMigrationNamesError';
  }
}

/** The name that each migration of a database has after `renames`. */
function repeatRenames(
  restored: ReadonlySet<string>,
  renames: ReadonlyArray<MigrationRename>,
): ReadonlyMap<string, string> {
  const oldNames = new Map(Array.from(restored, (name) => [name, name]));
  for (const { from, to } of renames) {
    const oldName = oldNames.get(from);
    // The restored database can lack this migration altogether.
    if (oldName !== undefined && !oldNames.has(to)) {
      oldNames.delete(from);
      oldNames.set(to, oldName);
    }
  }
  return new Map(Array.from(oldNames, ([name, oldName]) => [oldName, name]));
}

/**
 * The renames that a restored database lacks, in order, and the names it has after them.
 *
 * Its own `log` ends with the last rename it has. Only those of an older platform aren't logged: a
 * bookmark of this platform counts them. At any other point the database can have all of them up to
 * one after which every name they gave out is in it. If that leaves more than one result, this
 * throws instead of choosing.
 */
export async function getMissingMigrationRenames(
  tx: Db,
  projectId: string,
  databaseId: string,
  restored: ReadonlySet<string>,
  log: ReadonlyArray<LoggedMigrationRename>,
  bookmark: string | undefined,
): Promise<
  Readonly<{ missing: ReadonlyArray<LoggedMigrationRename>; names: ReadonlyArray<string> }>
> {
  const database = await openDatabase(tx, projectId, databaseId);
  const { renames = [], restorePoints } = database ? databaseMigrations(database) : {};
  const logged = new Set(log.map(({ id }) => id));
  const point = restorePoints?.find((saved) => saved.bookmark === bookmark);
  const missing = renames.slice(
    Math.max(point?.renames ?? 0, renames.map(({ id }) => logged.has(id)).lastIndexOf(true) + 1),
  );
  const newNames = repeatRenames(restored, missing);
  if (point?.renames === undefined) {
    const given = new Set<string>();
    for (const [index, { from, to, unlogged }] of missing.entries()) {
      if (!unlogged) {
        break;
      }
      given.delete(from);
      given.add(to);
      if ([...given].every((name) => restored.has(name))) {
        const other = repeatRenames(restored, missing.slice(index + 1));
        const unclear = [...restored].filter((name) => newNames.get(name) !== other.get(name));
        if (unclear.length > 0) {
          throw new AmbiguousMigrationNamesError(unclear.sort());
        }
      }
    }
  }
  return { missing, names: [...newNames.values()].sort() };
}
