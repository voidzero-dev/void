import type { DeployManifest } from '@void/deploy-core';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db.ts';
import { migrationRenames, resources } from '../schema.ts';
import type { Resource } from '../types.ts';

/** A migration of a D1 database that got another name. */
export type MigrationRename = Readonly<{ from: string; to: string }>;

/**
 * What the platform knows about the migrations in one D1 database, saved with the database's
 * resource. Rollbacks and restores ask this, and not the live deployment: a deployment only knows
 * what it ran itself, and a rollback replaces it.
 *
 * Read and write it under the project lock.
 */
type DatabaseMigrations = Readonly<{
  /**
   * The applied migrations, read from the database by a restore and kept current since. An empty
   * list means that the database has none. Without a list nobody looked, so it can have any.
   */
  applied?: ReadonlyArray<string>;
  /** Every rename, in the order they happened. A name can come up more than once. */
  renames?: ReadonlyArray<MigrationRename & { readonly at: string }>;
}>;

function databaseMigrations(database: Resource | undefined): DatabaseMigrations {
  return (database?.metadata.migrations as DatabaseMigrations | undefined) ?? {};
}

async function saveDatabaseMigrations(
  tx: Db,
  database: Resource,
  changes: DatabaseMigrations,
): Promise<void> {
  const migrations = { ...databaseMigrations(database), ...changes };
  await tx
    .update(resources)
    .set({ metadata: { ...database.metadata, migrations } })
    .where(eq(resources.id, database.id));
}

async function getDatabase(
  tx: Db,
  projectId: string,
  databaseId: string,
): Promise<Resource | undefined> {
  const [database] = await tx
    .select()
    .from(resources)
    .where(
      and(
        eq(resources.project_id, projectId),
        eq(resources.type, 'd1'),
        eq(resources.cf_id, databaseId),
      ),
    );
  return database;
}

/**
 * The D1 databases that a deployment can mean, by its saved manifest. Renaming a binding makes a
 * new database and keeps the old one, so the manifest's binding decides. Without one that
 * matches, the answer is every database of the project.
 */
export function deployedDatabases(
  projectResources: ReadonlyArray<Resource>,
  manifest: string | null | undefined,
): ReadonlyArray<Resource> {
  const databases = projectResources.filter((resource) => resource.type === 'd1');
  if (databases.length < 2 || !manifest) {
    return databases;
  }
  const names = (JSON.parse(manifest) as DeployManifest).bindings.d1;
  const bound = databases.filter((database) => names?.includes(database.binding_name));
  return bound.length > 0 ? bound : databases;
}

/** The applied migrations of a database, or undefined when no restore ever read them. */
export function knownMigrations(database: Resource | undefined): ReadonlyArray<string> | undefined {
  return databaseMigrations(database).applied;
}

/** Save the complete list of a database that was just read. */
export async function saveKnownMigrations(
  tx: Db,
  projectId: string,
  databaseId: string,
  applied: ReadonlyArray<string>,
): Promise<void> {
  const database = await getDatabase(tx, projectId, databaseId);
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
  const database = await getDatabase(tx, projectId, databaseId);
  const applied = knownMigrations(database);
  if (database && applied) {
    await saveDatabaseMigrations(tx, database, { applied: [...new Set([...applied, ...names])] });
  }
}

/** Save renames that the database has now. */
export async function saveMigrationRenames(
  tx: Db,
  projectId: string,
  databaseId: string,
  renames: ReadonlyArray<MigrationRename>,
): Promise<void> {
  const database = await getDatabase(tx, projectId, databaseId);
  if (!database) {
    return;
  }
  const { rows } = await tx.execute<{ at: string }>(sql`SELECT now()::timestamp::text AS at`);
  const newNames = new Map(renames.map(({ from, to }) => [from, to]));
  const saved = databaseMigrations(database);
  await saveDatabaseMigrations(tx, database, {
    ...(saved.applied && { applied: saved.applied.map((name) => newNames.get(name) ?? name) }),
    renames: [
      ...(saved.renames ?? []),
      ...renames.map(({ from, to }) => ({ from, to, at: rows[0].at })),
    ],
  });
}

/**
 * Every rename of a database, in the order they happened. `migration_renames` adds those from
 * before the platform kept this list. It has each pair once, so it can't tell the order alone.
 */
export async function getMigrationRenames(
  tx: Db,
  projectId: string,
  databaseId: string,
): Promise<ReadonlyArray<MigrationRename>> {
  const renames = databaseMigrations(await getDatabase(tx, projectId, databaseId)).renames ?? [];
  const older = await tx
    .select({
      from: migrationRenames.from_name,
      to: migrationRenames.to_name,
      at: sql<string>`${migrationRenames.created_at}::text`,
    })
    .from(migrationRenames)
    .where(eq(migrationRenames.project_id, projectId));
  const unlisted = older.filter(
    ({ from, to }) => !renames.some((rename) => rename.from === from && rename.to === to),
  );
  return [...unlisted, ...renames].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/**
 * The renames that a restored database lacks, in order. The database doesn't say when it was
 * saved, but its names do: it has every rename up to the last point where all names that renames
 * had given out until then are in it. Starting there also handles names that changed hands, such
 * as a swap: replaying a rename the database already has would move the wrong migration.
 */
export function missingMigrationRenames(
  restored: Iterable<string>,
  renames: ReadonlyArray<MigrationRename>,
): ReadonlyArray<MigrationRename> {
  const names = new Set(restored);
  const given = new Set<string>();
  let start = 0;
  for (const [index, { from, to }] of renames.entries()) {
    given.delete(from);
    given.add(to);
    if ([...given].every((name) => names.has(name))) {
      start = index + 1;
    }
  }
  return renames.slice(start).filter(({ from, to }) => {
    // The restored database can lack this migration altogether.
    if (!names.has(from) || names.has(to)) {
      return false;
    }
    names.delete(from);
    names.add(to);
    return true;
  });
}
