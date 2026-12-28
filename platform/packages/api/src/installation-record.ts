import { isRecord } from '@void/deploy-core';
import { parsePlatformInstallationManifest, readPlatformCapabilities } from '@void/platform';
import type {
  PlatformCapabilities,
  PlatformCapabilityName,
  PlatformInstallationManifest,
} from '@void/platform';
import { sql } from 'drizzle-orm';
import { getPlatformCapabilities } from './capabilities.ts';
import type { DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { capabilitiesWithSettings } from './feature-settings.ts';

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

type InstallationRecordEnv = Pick<
  ApiEnv['Bindings'],
  'PLATFORM_CAPABILITIES' | 'PLATFORM_INSTALLATION_ID'
>;

/**
 * The capabilities with the feature settings in the record. The `env` of a request can be a minute
 * old, so a change that depends on a setting reads it here, in its transaction. Void Cloud has no
 * record.
 *
 * It reads only the capabilities, as `withFeatureSettings` does. During an upgrade and after a
 * rollback, the record can be one that a newer CLI saved and that this version can't parse.
 */
export async function readCapabilitiesInRecord(
  db: DbOrTx,
  env: InstallationRecordEnv,
): Promise<PlatformCapabilities> {
  const deployed = getPlatformCapabilities(env);
  if (!env.PLATFORM_INSTALLATION_ID) {
    return deployed;
  }
  const rows = await db.execute<{ capabilities: unknown }>(sql`
    SELECT lifecycle_manifest #> '{deployment,capabilities}' AS capabilities
    FROM public.__void_platform_installation
    WHERE singleton = true AND installation_id = ${env.PLATFORM_INSTALLATION_ID}
  `);
  const saved = rows.rows[0]?.capabilities;
  return isRecord(saved)
    ? capabilitiesWithSettings(deployed, readPlatformCapabilities(saved, 'capabilities'))
    : deployed;
}

export async function isFeatureOnInRecord(
  db: DbOrTx,
  env: InstallationRecordEnv,
  name: PlatformCapabilityName,
): Promise<boolean> {
  return (await readCapabilitiesInRecord(db, env))[name] === true;
}
