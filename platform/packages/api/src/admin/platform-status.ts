import { parsePlatformInstallationManifest, stoppedRollbackMessage } from '@void/platform';
import type {
  InstallationStatus,
  PlatformInstallationManifest,
  PlatformLifecycleOperation,
} from '@void/platform';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ApiEnv } from '../env.ts';
import { readRollbackWait } from '../installation-record.ts';

export type PlatformStatusSnapshot = Readonly<{
  checkedAt: string;
  /** What `runningPlatformVersion` says. The page loads its version data again when it changes. */
  platformVersion: string | null;
  traffic: 'paused' | 'enabled';
  checkpoint: Readonly<{
    status: InstallationStatus;
    platformVersion: string;
    updatedAt: string;
    operation: PlatformLifecycleOperation | null;
    /** A rollback that hasn't saved an operation yet. */
    rollbackWait: 'running' | 'stopped' | null;
  }> | null;
  /** What to do when a rollback was killed while it waited for deployments. */
  repairMessage: string | null;
}>;

/**
 * The version that this Worker runs, or `null` outside an installation. A paused platform is in the
 * middle of a change and offers no other one, so it also has `null`.
 */
export function runningPlatformVersion(
  context: Pick<Context<ApiEnv>, 'env' | 'get'>,
): string | null {
  const { PLATFORM_INSTALLATION_ID, PLATFORM_VERSION } = context.env;
  return PLATFORM_INSTALLATION_ID && PLATFORM_VERSION && !context.get('platformTrafficPaused')
    ? PLATFORM_VERSION
    : null;
}

/** The installer's authoritative record of this installation. */
export async function readPlatformInstallation(
  context: Pick<Context<ApiEnv>, 'env' | 'get'>,
): Promise<PlatformInstallationManifest> {
  const rows = await context.get('db').execute<{ lifecycle_manifest: unknown }>(sql`
    SELECT lifecycle_manifest FROM public.__void_platform_installation
    WHERE singleton = true AND installation_id = ${context.env.PLATFORM_INSTALLATION_ID}
  `);
  if (!rows.rows[0]) {
    throw new Error('Installation checkpoint unavailable.');
  }
  const manifest = parsePlatformInstallationManifest(rows.rows[0].lifecycle_manifest);
  if (manifest.id !== context.env.PLATFORM_INSTALLATION_ID) {
    throw new Error('Installation checkpoint identity mismatch.');
  }
  return manifest;
}

/** Project only display fields from the installer-owned authoritative checkpoint. */
export async function readPlatformStatus(
  context: Context<ApiEnv>,
): Promise<PlatformStatusSnapshot> {
  let checkpoint: PlatformStatusSnapshot['checkpoint'] = null;
  if (context.env.PLATFORM_INSTALLATION_ID) {
    const manifest = await readPlatformInstallation(context);
    checkpoint = {
      status: manifest.status,
      platformVersion: manifest.platformVersion,
      updatedAt: manifest.updatedAt,
      operation: manifest.operation ?? null,
      rollbackWait: await readRollbackWait(context.get('db'), manifest.id),
    };
  }
  return {
    checkedAt: new Date().toISOString(),
    platformVersion: runningPlatformVersion(context),
    traffic: context.get('platformTrafficPaused') ? 'paused' : 'enabled',
    checkpoint,
    repairMessage: checkpoint?.rollbackWait === 'stopped' ? stoppedRollbackMessage() : null,
  };
}
