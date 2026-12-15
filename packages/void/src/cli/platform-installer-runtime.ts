import { readFileSync } from 'node:fs';
import type { PlatformDeploymentManifest } from '@void/platform';
import type {
  PlatformRuntime,
  PlatformRuntimeDatabaseManifest,
  PlatformRuntimeManifest,
} from '@void/platform/installer';
import { resolvePlatformRuntime } from '@void/platform/installer';
import { join } from 'pathslash';
import { getErrorMessage } from './output.ts';
import { hash } from './platform-installer-resources.ts';

export function loadPlatformRuntime(customRuntimeDirectory: string): PlatformRuntime {
  const runtime = resolvePlatformRuntime(customRuntimeDirectory || undefined);
  verifyRuntimeArtifacts(runtime.directory, runtime.manifest);
  return runtime;
}

export function assertPlatformFlagsSupported(
  deployment: PlatformDeploymentManifest,
  runtime: PlatformRuntimeManifest,
): void {
  if (deployment.capabilities.flagship && runtime.flagship !== 1) {
    throw new Error('platform: Feature flags are enabled. Choose a runtime that supports them.');
  }
  if (deployment.capabilities.images && runtime.images !== 1) {
    throw new Error('platform: Cloudflare Images is enabled. Choose a runtime that supports it.');
  }
  if (deployment.capabilities.artifacts && runtime.cloudflareArtifacts !== 1) {
    throw new Error(
      'platform: Cloudflare Artifacts is enabled. Choose a runtime that supports it.',
    );
  }
  if (deployment.capabilities.workloadIdentity && runtime.workloadIdentity !== 1) {
    throw new Error(
      'platform: Project workload identity is enabled. Choose a runtime that supports it.',
    );
  }
  if (deployment.network && runtime.outboundPolicy !== 1) {
    throw new Error(
      'platform: The outbound network policy is on. Choose a runtime that supports it.',
    );
  }
}

export function verifyRuntimeArtifacts(
  runtimeDirectory: string,
  manifest: PlatformRuntimeManifest,
): void {
  for (const artifact of [
    ...Object.values(manifest.artifacts),
    ...(manifest.assets
      ? [
          manifest.assets.adminClient,
          ...(manifest.assets.adminStyle ? [manifest.assets.adminStyle] : []),
        ]
      : []),
  ]) {
    const path = join(runtimeDirectory, artifact.path);
    let contents: Buffer;
    try {
      contents = readFileSync(path);
    } catch (error) {
      throw new Error(`platform: Runtime artifact is missing: ${getErrorMessage(error)}`, {
        cause: error,
      });
    }
    if (contents.byteLength !== artifact.size || hash(contents) !== artifact.sha256) {
      throw new Error(`platform: Runtime artifact failed integrity verification: ${path}.`);
    }
  }
  verifyPlatformDatabaseArtifacts(runtimeDirectory, manifest.database);
}

type VerifiedMigration = Readonly<{
  migration: PlatformRuntimeDatabaseManifest['migrations'][number];
  sql: string;
}>;

/** Returns each migration with the SQL that was verified, so callers run exactly what was checked. */
export function verifyPlatformDatabaseArtifacts(
  runtimeDirectory: string,
  database: PlatformRuntimeDatabaseManifest,
): ReadonlyArray<VerifiedMigration> {
  const journalPath = join(runtimeDirectory, 'drizzle', 'meta', '_journal.json');
  let journal: Buffer;
  try {
    journal = readFileSync(journalPath);
  } catch (error) {
    throw new Error(
      `platform: Runtime database migration journal is missing: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
  if (hash(journal) !== database.journalSha256) {
    throw new Error(
      `platform: Runtime database migration journal failed integrity verification: ${journalPath}.`,
    );
  }
  const migrations: Array<VerifiedMigration> = [];
  for (const migration of database.migrations) {
    const path = join(runtimeDirectory, 'drizzle', `${migration.tag}.sql`);
    let contents: Buffer;
    try {
      contents = readFileSync(path);
    } catch (error) {
      throw new Error(
        `platform: Runtime database migration is missing: ${getErrorMessage(error)}`,
        { cause: error },
      );
    }
    if (hash(contents) !== migration.sha256) {
      throw new Error(
        `platform: Runtime database migration failed integrity verification: ${path}.`,
      );
    }
    migrations.push({ migration, sql: contents.toString('utf8') });
  }
  return migrations;
}
