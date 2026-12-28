import type { DeployManifest } from '@void/deploy-core';
import { sql } from 'drizzle-orm';
import { getProjectResources } from '../db.ts';
import type { Db } from '../db.ts';
import type { Deployment } from '../types.ts';
import { knownMigrations, saveKnownMigrations } from './database-migrations.ts';
import { ensureTrackingTable } from './remote-runner.ts';
import type { CloudflareCredentials } from './time-travel.ts';

type RollbackTarget = Pick<Deployment, 'applied_migrations' | 'manifest'>;

type MissingRollbackMigrations = Readonly<{
  names: ReadonlyArray<string>;
  /**
   * Whether the deployment can't work without them. Without the build's own list this only knows
   * what was applied while the deployment was live, and one that skipped its migrations was live
   * without them.
   */
  required: boolean;
}>;

/**
 * The migrations that a deployment needs and its D1 database lacks. Only a restore takes
 * migrations away, so a database that no restore ever read lacks none.
 */
export async function findMissingRollbackMigrations(
  db: Db,
  env: CloudflareCredentials,
  projectId: string,
  target: RollbackTarget,
): Promise<MissingRollbackMigrations> {
  const { bindings, migrations, migrationMode } = JSON.parse(
    target.manifest ?? '{}',
  ) as Partial<DeployManifest>;
  const required = migrations?.names !== undefined && migrationMode !== 'skip';
  // Every CLI sends `migrations` when the build has migration files.
  const needed = migrations
    ? (migrations.names ?? (JSON.parse(target.applied_migrations ?? '[]') as Array<string>))
    : [];
  const database = (await getProjectResources(db, projectId)).find(
    ({ type, binding_name }) => type === 'd1' && bindings?.d1?.includes(binding_name),
  );
  const known = knownMigrations(database);
  const names = known ? needed.filter((name) => !known.includes(name)) : [];
  if (!database || names.length === 0) {
    return { names: [], required };
  }
  // An older platform applies migrations without saving them here, so ask the database.
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const applied = await ensureTrackingTable(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      database.cf_id,
    ).catch(() => undefined);
    if (!applied) {
      return { names, required };
    }
    await saveKnownMigrations(tx, projectId, database.cf_id, [...applied].sort());
    return { names: needed.filter((name) => !applied.has(name)), required };
  });
}
