import { isRecord } from '@void/deploy-core';
import {
  isWaitingForDeployments,
  parsePlatformInstallationManifest,
  readPlatformCapabilities,
  serializePlatformCapabilities,
} from '@void/platform';
import type {
  PlatformCapabilities,
  PlatformCapabilityName,
  PlatformInstallationManifest,
} from '@void/platform';
import { sql } from 'drizzle-orm';
import { tryInstallationLifecycleLock } from './auth/configuration.ts';
import { getPlatformCapabilities } from './capabilities.ts';
import { createDb } from './db.ts';
import type { DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { capabilitiesWithSettings } from './feature-settings.ts';
import { OperatorError } from './operator/common.ts';

export type InstallationRecord = Readonly<{
  /** As saved: a newer CLI can have added fields that this version doesn't know. */
  saved: Record<string, unknown>;
  manifest: PlatformInstallationManifest;
}>;

/**
 * The installation record in PostgreSQL, which has the settings that the Workers get a copy of. A
 * newer CLI can save one that this version can't parse, during an upgrade or before a rollback.
 */
export async function readInstallationRecord(
  db: DbOrTx,
  installationId: string,
): Promise<InstallationRecord | null> {
  const rows = await db.execute<{ lifecycle_manifest: unknown }>(sql`
    SELECT lifecycle_manifest FROM public.__void_platform_installation
    WHERE singleton = true AND installation_id = ${installationId}
  `);
  const saved = rows.rows[0]?.lifecycle_manifest;
  if (!isRecord(saved)) {
    return null;
  }
  try {
    return { saved, manifest: parsePlatformInstallationManifest(saved) };
  } catch (error) {
    throw new OperatorError(
      409,
      `Features can't change here, because this platform's version can't read its installation record: ${(error as Error).message} A newer Void CLI probably saved it. If an upgrade is running, try again when it finishes. Otherwise, run \`void platform upgrade\` with the latest CLI.`,
      'invalid_installation',
    );
  }
}

/**
 * Whether a rollback waits for deployments to end now, or was killed while it did. Both leave the same
 * record, but a running command holds the lifecycle lock, which ends with its connection.
 */
export async function readRollbackWait(
  db: DbOrTx,
  installationId: string,
): Promise<'running' | 'stopped' | null> {
  const isWaiting = async (tx: DbOrTx) => {
    const { rows } = await tx.execute<{
      lifecycle_manifest: Pick<PlatformInstallationManifest, 'operation' | 'status'>;
    }>(sql`
      SELECT lifecycle_manifest FROM public.__void_platform_installation
      WHERE singleton = true AND installation_id = ${installationId}
    `);
    return rows[0] !== undefined && isWaitingForDeployments(rows[0].lifecycle_manifest);
  };
  if (!(await isWaiting(db))) {
    return null;
  }
  return db.transaction(async (tx) => {
    if (!(await tryInstallationLifecycleLock(tx))) {
      return 'running';
    }
    // The command can have ended since the first read.
    return (await isWaiting(tx)) ? 'stopped' : null;
  });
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

/** `env` with the settings in the record, for requests that must not use a copy from a minute ago. */
export async function withFeatureSettingsInRecord<T extends InstallationRecordEnv>(
  db: DbOrTx,
  env: T,
): Promise<T> {
  if (!env.PLATFORM_INSTALLATION_ID) {
    return env;
  }
  const saved = await readCapabilitiesInRecord(db, env);
  return { ...env, PLATFORM_CAPABILITIES: serializePlatformCapabilities(saved) };
}

/**
 * `env`, with the settings in the record when its copy has `name` off. Work that ends for good when a
 * feature is off, or that nothing tries again, asks this first: right after a feature is turned on,
 * the copy still has it off for a minute.
 */
export async function confirmFeatureSettings<
  T extends InstallationRecordEnv & Pick<ApiEnv['Bindings'], 'HYPERDRIVE'>,
>(env: T, name: PlatformCapabilityName): Promise<T> {
  return !env.PLATFORM_INSTALLATION_ID || getPlatformCapabilities(env)[name]
    ? env
    : withFeatureSettingsInRecord(createDb(env.HYPERDRIVE.connectionString), env);
}

export async function isFeatureOnInRecord(
  db: DbOrTx,
  env: InstallationRecordEnv,
  name: PlatformCapabilityName,
): Promise<boolean> {
  return (await readCapabilitiesInRecord(db, env))[name] === true;
}
