import type { LoggedMigrationRename } from './database-migrations.ts';
import { isMissingTableError, queryD1, sqlString } from './remote-runner.ts';
import type { CloudflareCredentials } from './time-travel.ts';

/** Run it before the first rename of a database. Only a rename needs the table. */
export const CREATE_RENAME_LOG_SQL = `CREATE TABLE IF NOT EXISTS _void_migration_renames (
      id TEXT PRIMARY KEY,
      from_name TEXT NOT NULL,
      to_name TEXT NOT NULL
    );`;

/**
 * Every D1 database logs its own renames, in the transaction that makes them. A restore takes the
 * log back too, so it tells which renames the database has, whatever point it went back to and
 * wherever a request stopped. Migration names can't tell: another migration can have an old name.
 *
 * It only reads, because a database at its size limit must still be restorable.
 */
export async function readRenameLog(
  env: CloudflareCredentials,
  databaseId: string,
  timeoutMs?: number,
): Promise<ReadonlyArray<LoggedMigrationRename>> {
  try {
    const { results } = await queryD1(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      databaseId,
      { sql: 'SELECT id, from_name, to_name FROM _void_migration_renames ORDER BY rowid' },
      timeoutMs,
    );
    return results.map((row) => ({
      id: String(row.id),
      from: String(row.from_name),
      to: String(row.to_name),
    }));
  } catch (error) {
    if (isMissingTableError(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Rename a migration and log it. D1 runs both statements or neither. The first one logs nothing if
 * the database doesn't have the migration, so its `changes` says whether it was renamed.
 */
export function renameSql({ id, from, to }: LoggedMigrationRename): string {
  return `INSERT INTO _void_migration_renames (id, from_name, to_name)
      SELECT ${sqlString(id)}, name, ${sqlString(to)} FROM _void_migrations WHERE name = ${sqlString(from)};
    UPDATE _void_migrations SET name = ${sqlString(to)} WHERE name = ${sqlString(from)};`;
}

/**
 * Repeat a rename in a restored database, which can lack the migration, or have the rename already
 * if an older platform made it. It's logged either way: the database has caught up with it.
 */
export function repeatRenameSql({ id, from, to }: LoggedMigrationRename): string {
  return `INSERT INTO _void_migration_renames (id, from_name, to_name)
      VALUES (${sqlString(id)}, ${sqlString(from)}, ${sqlString(to)});
    UPDATE OR IGNORE _void_migrations SET name = ${sqlString(to)} WHERE name = ${sqlString(from)};`;
}
