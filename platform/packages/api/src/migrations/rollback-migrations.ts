import type { DeployManifest } from '@void/deploy-core';
import { sql } from 'drizzle-orm';
import { getProjectResources } from '../db.ts';
import type { Db } from '../db.ts';
import type { Deployment } from '../types.ts';
import { knownMigrations, saveKnownMigrations } from './database-migrations.ts';
import { ensureTrackingTable } from './remote-runner.ts';
import type { CloudflareCredentials } from './time-travel.ts';

/**
 * The migrations that a rollback target may need and its D1 database doesn't list. Only a restore
 * takes migrations away, so a database that no restore ever read lacks none.
 */
export async function findMissingRollbackMigrations(
  db: Db,
  env: CloudflareCredentials,
  projectId: string,
  target: Pick<Deployment, 'applied_migrations' | 'manifest'>,
): Promise<ReadonlyArray<string>> {
  const { bindings, migrations } = JSON.parse(target.manifest ?? '{}') as Partial<DeployManifest>;
  // Every CLI sends `migrations` when the build has migration files. An older one doesn't name
  // them, so take what was applied while the deployment was live.
  const needed = migrations
    ? (migrations.names ?? (JSON.parse(target.applied_migrations ?? '[]') as Array<string>))
    : [];
  const database = (await getProjectResources(db, projectId)).find(
    ({ type, binding_name }) => type === 'd1' && bindings?.d1?.includes(binding_name),
  );
  const known = knownMigrations(database);
  const missing = known ? needed.filter((name) => !known.includes(name)) : [];
  if (!database || missing.length === 0) {
    return [];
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
      return missing;
    }
    await saveKnownMigrations(tx, projectId, database.cf_id, [...applied].sort());
    return needed.filter((name) => !applied.has(name));
  });
}
