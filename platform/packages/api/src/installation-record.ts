import { isRecord } from '@void/deploy-core';
import { parsePlatformInstallationManifest } from '@void/platform';
import type { PlatformCapabilityName, PlatformInstallationManifest } from '@void/platform';
import { sql } from 'drizzle-orm';
import { getPlatformCapabilities } from './capabilities.ts';
import type { DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';

export type InstallationRecord = Readonly<{
  /** As saved: a newer CLI can have added fields that this version doesn't know. */
  saved: Record<string, unknown>;
  manifest: PlatformInstallationManifest;
}>;

/** The installation record in PostgreSQL, which has the settings that the Workers get a copy of. */
export async function readInstallationRecord(
  db: DbOrTx,
  installationId: string,
): Promise<InstallationRecord | null> {
  const rows = await db.execute<{ lifecycle_manifest: unknown }>(sql`
    SELECT lifecycle_manifest FROM public.__void_platform_installation
    WHERE singleton = true AND installation_id = ${installationId}
  `);
  const saved = rows.rows[0]?.lifecycle_manifest;
  return isRecord(saved) ? { saved, manifest: parsePlatformInstallationManifest(saved) } : null;
}

/**
 * Whether a feature is on in the record. The `env` of a request can be a minute old, so a change
 * that depends on the switch reads it here, in its transaction. Void Cloud has no record.
 */
export async function isFeatureOnInRecord(
  db: DbOrTx,
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES' | 'PLATFORM_INSTALLATION_ID'>,
  name: PlatformCapabilityName,
): Promise<boolean> {
  const record = env.PLATFORM_INSTALLATION_ID
    ? await readInstallationRecord(db, env.PLATFORM_INSTALLATION_ID)
    : null;
  return (record?.manifest.deployment.capabilities ?? getPlatformCapabilities(env))[name] === true;
}
