import { apiPath, CloudflareApiError, isD1Bookmark } from '@void/deploy-cloudflare/api';
import type { CloudflareApiResult } from '@void/deploy-cloudflare/api';
import { retry } from '@void/deploy-core/async';
import { retryWithBackoff } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import {
  getMigrationRenames,
  getProject,
  replaceProjectMigrations,
  setAppliedMigrations,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { ensureTrackingTable, queryD1 } from './remote-runner.ts';

export type CloudflareCredentials = Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>;

export type RestoreTarget = Readonly<{ bookmark: string }> | Readonly<{ timestamp: string }>;

const BOOKMARK_TIMEOUT_MS = 30_000;
/** Cloudflare answers once the database is back, so a large one can take a while. */
const RESTORE_TIMEOUT_MS = 300_000;

/** The database's current Time Travel bookmark. */
export async function readD1Bookmark(
  env: CloudflareCredentials,
  databaseId: string,
): Promise<string> {
  const api = platformCloudflareApi(env.CF_API_TOKEN, { deadlineMs: BOOKMARK_TIMEOUT_MS });
  // Without a bookmark the deploy fails, so one bad answer shouldn't be the last word.
  const { bookmark } = await retry(
    () =>
      api.request<CloudflareApiResult<'d1-time-travel-get-bookmark'>>(
        'GET',
        apiPath`/accounts/${env.CF_ACCOUNT_ID}/d1/database/${databaseId}/time_travel/bookmark`,
      ),
    {
      delays: [500, 1000, 2000],
      retryOn: (error) =>
        error instanceof TypeError || (error instanceof CloudflareApiError && error.status >= 500),
    },
  );
  if (!isD1Bookmark(bookmark)) {
    throw new Error('Cloudflare returned no valid D1 bookmark.');
  }
  return bookmark;
}

/** Restore the database. Returns the bookmark that undoes it, when Cloudflare names one. */
export async function restoreD1Database(
  env: CloudflareCredentials,
  databaseId: string,
  target: RestoreTarget,
): Promise<string | undefined> {
  const restored = await platformCloudflareApi(env.CF_API_TOKEN, {
    deadlineMs: RESTORE_TIMEOUT_MS,
  }).request<CloudflareApiResult<'d1-time-travel-restore'> | null>(
    'POST',
    apiPath`/accounts/${env.CF_ACCOUNT_ID}/d1/database/${databaseId}/time_travel/restore`,
    { query: target },
  );
  const previous = restored?.previous_bookmark;
  return isD1Bookmark(previous) ? previous : undefined;
}

/**
 * Whether the database has every migration of a build. The manifest only says how many files the
 * build has, but the Worker records their names with the list's hash each time it runs them. A
 * list it never ran, or an answer that can't be read, counts as not applied.
 */
export async function isMigrationListApplied(
  env: CloudflareCredentials,
  databaseId: string,
  migrationListHash: string | undefined,
): Promise<boolean> {
  if (!migrationListHash) {
    return false;
  }
  try {
    const { results } = await queryD1(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, databaseId, {
      sql: `SELECT COUNT(*) AS planned, COUNT(applied.name) AS applied
        FROM json_each((SELECT planned_names_json FROM _void_migration_attempts
          WHERE migration_list_hash = ? LIMIT 1)) AS file
        LEFT JOIN _void_migrations AS applied ON applied.name = file.value`,
      params: [migrationListHash],
    });
    const planned = Number(results[0]?.planned ?? 0);
    return planned > 0 && results[0]?.applied === planned;
  } catch {
    return false;
  }
}

/** Cloudflare refused or failed a query to a restored database. The records are unchanged. */
export class RestoredDatabaseUnreadableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'RestoredDatabaseUnreadableError';
  }
}

/**
 * Make the platform's records match a restored database, which also has the migration table of
 * that time. Call it under the project lock. Returns the names of the applied migrations.
 */
export async function reconcileRestoredMigrations(
  tx: Db,
  env: CloudflareCredentials,
  projectId: string,
  databaseId: string,
): Promise<Array<string>> {
  const query = (sql: string, params?: ReadonlyArray<unknown>) =>
    queryD1(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, databaseId, { sql, params }).catch(
      (cause: unknown) => {
        throw new RestoredDatabaseUnreadableError(cause);
      },
    );
  // Cloudflare cancels queries while it restores, so the first read can fail.
  let failure: unknown;
  const applied = await retryWithBackoff(
    async () => {
      try {
        return await ensureTrackingTable(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, databaseId);
      } catch (error) {
        failure = error;
        return undefined;
      }
    },
    { maxRetries: 3, delayMs: 500, errorMessage: 'The restored database could not be read.' },
  ).catch((error: unknown) => {
    throw new RestoredDatabaseUnreadableError(failure ?? error);
  });

  // A migration renamed after the restored point has its old name again. The files and every
  // deployment have the new one, so the next deploy would run it a second time.
  for (const { from, to } of await getMigrationRenames(tx, projectId)) {
    if (applied.has(from) && !applied.has(to)) {
      await query('UPDATE _void_migrations SET name = ? WHERE name = ?', [to, from]);
      applied.delete(from);
      applied.add(to);
    }
  }
  // A time during a migration has that run's lock, which nobody is left to release.
  const { results: locks } = await query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_void_migration_lock'",
  );
  if (locks.length > 0) {
    await query('DELETE FROM _void_migration_lock');
  }

  const names = [...applied].sort();
  await replaceProjectMigrations(tx, projectId, names);
  const activeDeploymentId = (await getProject(tx, projectId))?.active_deployment_id;
  if (activeDeploymentId) {
    // The CLI and older projects read the database's migrations from the live deployment. This
    // loses what that deployment needs, so a later rollback to it can't be checked.
    await setAppliedMigrations(tx, activeDeploymentId, names);
  }
  return names;
}
