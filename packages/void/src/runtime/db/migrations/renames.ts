import type { MigrationEntry } from './d1-handler.ts';

/**
 * Migrations a database still records under their drizzle-kit 0.x name, as [old, new] pairs.
 * Such a migration is applied, but would look pending under its new name.
 */
export function findUnrenamedEntries(
  migrations: Array<MigrationEntry>,
  applied: Set<string>,
): Array<[string, string]> {
  return migrations.flatMap((migration) =>
    migration.previousName !== undefined &&
    applied.has(migration.previousName) &&
    !applied.has(migration.name)
      ? [[migration.previousName, migration.name] as [string, string]]
      : [],
  );
}

/** The error a deploy gives for a database that records drizzle-kit 0.x names. */
export function unrenamedEntriesError(unrenamed: Array<[string, string]>): string {
  return `The database records ${unrenamed.length === 1 ? 'a migration' : 'migrations'} under the drizzle-kit 0.x name: ${unrenamed.map(([from, to]) => `${from} (now ${to})`).join(', ')}. Run \`void db upgrade\` to rename the records, then deploy again.`;
}
