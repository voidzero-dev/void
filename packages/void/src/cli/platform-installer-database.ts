import { randomUUID } from 'node:crypto';
import {
  parsePlatformInstallationManifest,
  PLATFORM_FEATURES,
  PLATFORM_SWITCH_FEATURES,
  platformFeatureSlug,
  recordInstallationStep,
  parsePlatformAccessProtection,
} from '@void/platform';
import type {
  PlatformCapabilityName,
  PlatformInstallationManifest,
  PlatformLoginKind,
} from '@void/platform';
import type {
  PlatformRuntimeDatabaseManifest,
  PlatformRuntimeManifest,
  PlatformRuntimeProtocol,
} from '@void/platform/installer';
import { platformDatabaseSchemaDigest } from '@void/platform/installer';
import { missingPlanLimitDefaults, planLimitsIntroducedBy } from '@void/platform/plans';
import type { PlanLimits } from '@void/platform/plans';
import type { Pool, PoolConfig } from 'pg';
import { projectPlatformAiLoggingConnection } from './platform-ai-logging-projection.ts';
import { verifyPlatformDatabaseArtifacts } from './platform-installer-runtime.ts';
import type {
  PlatformAdministratorSetupState,
  PlatformInstallerDependencies,
  PlatformDatabaseLifecycleLock,
  InstallationCheckpointWriter,
  PlatformDatabaseState,
  PlatformDatabaseMigrationResult,
  PlatformOpenDeployment,
  PlatformSandboxDrainPreparation,
} from './platform-installer-types.ts';
import type { PlatformInstallPlan } from './platform-plan.ts';
import { writeInstallationManifest } from './platform-registry.ts';
import type { PendingProjectCleanup } from './platform-teardown.ts';
import {
  fencePlatformProjectZeroTrustConnection,
  liftPlatformProjectZeroTrustFenceConnection,
  lockPlatformProjectZeroTrustConnection,
  readPlatformProjectZeroTrustStateConnection,
} from './platform-zero-trust-uninstall.ts';
import type {
  PlatformProjectZeroTrustState,
  QueryConnection,
} from './platform-zero-trust-uninstall.ts';
import { compareVersions, parseVersion } from './runtime-support.ts';
import type { Version } from './runtime-support.ts';

/** How long a pool waits for the server. Pools that run migrations or hold a lock have no limit. */
type PlatformDatabaseTimeouts = Pick<PoolConfig, 'connectionTimeoutMillis' | 'query_timeout'>;

/** A server can also stop responding after the sign-in, so the query has a limit too. */
export const PLAN_DATABASE_TIMEOUTS: PlatformDatabaseTimeouts = {
  connectionTimeoutMillis: 10_000,
  query_timeout: 10_000,
};

/** No answer from the database. An error that the server sends is not one of these. */
export class PlatformDatabaseUnreachableError extends Error {}

function platformDatabaseSchemaStep(database: PlatformRuntimeDatabaseManifest): string {
  return `database-schema:${database.schemaDigest}`;
}

// onManifestChange keeps migration checkpoints visible to the outer failure handler.
export async function preparePlatformDatabaseSchema(
  manifest: PlatformInstallationManifest,
  runtime: PlatformRuntimeManifest,
  runtimeDirectory: string,
  sourcePlatformVersion: string | null,
  hadPriorWorkers: boolean,
  plan: PlatformInstallPlan,
  dependencies: PlatformInstallerDependencies,
  releaseDatabaseLock: PlatformDatabaseLifecycleLock,
  now: () => string,
  writeRemoteInstallationCheckpoint: InstallationCheckpointWriter,
  onManifestChange: (manifest: PlatformInstallationManifest) => void,
): Promise<PlatformInstallationManifest> {
  dependencies.onProgress?.('Checking the platform database schema');
  const rollbackDatabase = dependencies.databaseRollbackSource;
  const migrationStep = platformDatabaseSchemaStep(runtime.database);
  if (rollbackDatabase) {
    const verifyDatabase = releaseDatabaseLock.verifyDatabase;
    if (!verifyDatabase) {
      throw new Error(
        'platform: The PostgreSQL lifecycle lock cannot verify the forward-only rollback schema.',
      );
    }
    await verifyDatabase(rollbackDatabase.directory, rollbackDatabase.manifest.database);
    manifest = {
      ...manifest,
      databaseSchemaDigest: rollbackDatabase.manifest.database.schemaDigest,
      updatedAt: now(),
    };
    onManifestChange(manifest);
    writeInstallationManifest(manifest);
    await writeRemoteInstallationCheckpoint(dependencies.client, plan, manifest);
  } else if (!manifest.steps.some((step) => step.key === migrationStep)) {
    dependencies.onProgress?.('Applying platform database migrations');
    const prepareDatabase = dependencies.prepareDatabase ?? releaseDatabaseLock.prepareDatabase;
    if (!prepareDatabase) {
      throw new Error(
        'platform: The PostgreSQL lifecycle lock cannot verify or migrate this database.',
      );
    }
    await prepareDatabase(
      runtimeDirectory,
      runtime.database,
      sourcePlatformVersion,
      hadPriorWorkers,
    );
    manifest = recordInstallationStep(
      manifest,
      {
        completedAt: now(),
        key: migrationStep,
        resultHash: runtime.database.schemaDigest,
      },
      now(),
    );
    manifest = {
      ...manifest,
      databaseSchemaDigest: runtime.database.schemaDigest,
      updatedAt: now(),
    };
    onManifestChange(manifest);
    writeInstallationManifest(manifest);
    await writeRemoteInstallationCheckpoint(dependencies.client, plan, manifest);
  } else if (releaseDatabaseLock.verifyDatabase) {
    await releaseDatabaseLock.verifyDatabase(runtimeDirectory, runtime.database);
    if (manifest.databaseSchemaDigest !== runtime.database.schemaDigest) {
      manifest = {
        ...manifest,
        databaseSchemaDigest: runtime.database.schemaDigest,
        updatedAt: now(),
      };
      onManifestChange(manifest);
      writeInstallationManifest(manifest);
      await writeRemoteInstallationCheckpoint(dependencies.client, plan, manifest);
    }
  }

  return manifest;
}

function databaseInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }
  return null;
}

/**
 * A Hyperdrive that Void creates validates the server against public certificate authorities
 * only, so it cannot honor a private CA that the local database client would trust.
 */
export function assertVoidCreatedHyperdriveTrustsDatabase(databaseUrl: string): void {
  // Same last-value-wins rule as the local client; pg ignores an empty value.
  const sslrootcert = new URL(databaseUrl).searchParams.getAll('sslrootcert').at(-1);
  if (sslrootcert && sslrootcert !== 'system') {
    throw new Error(
      'platform: A Hyperdrive created by Void trusts only public certificate authorities, so it cannot use the certificate authority in DATABASE_URL sslrootcert. If the database certificate comes from a public certificate authority, use sslrootcert=system. Otherwise create a separately managed Hyperdrive that trusts it, then select it with "Use an existing Hyperdrive" when you start a new installation, or set VOID_PLATFORM_HYPERDRIVE_ID, VOID_PLATFORM_HYPERDRIVE_ORIGIN_HOST, and VOID_PLATFORM_HYPERDRIVE_ORIGIN_USER.',
    );
  }
}

/** Make pg's current strict TLS behavior explicit without rewriting saved connection details. */
export function platformDatabaseClientUrl(databaseUrl: string, queryTimeout?: number): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return databaseUrl;
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return databaseUrl;
  }
  // pg gives URL options precedence over pool defaults. A zero timeout disables the limit.
  if (queryTimeout && url.searchParams.has('query_timeout')) {
    const timeout = Number(url.searchParams.getAll('query_timeout').at(-1));
    if (!(timeout > 0 && timeout <= queryTimeout)) {
      url.searchParams.delete('query_timeout');
      databaseUrl = url.toString();
    }
  }
  // Match pg's last-value-wins query parsing. libpq reads `sslrootcert=system` as the system
  // trust store and requires verify-full with it, while pg would open it as a file path. Node's
  // default CAs with hostname verification give pg the same policy.
  if (url.searchParams.getAll('sslrootcert').at(-1) === 'system') {
    url.searchParams.delete('sslrootcert');
    url.searchParams.set('sslmode', 'verify-full');
    return url.toString();
  }
  // Respect explicit libpq compatibility.
  if (
    url.searchParams.getAll('sslmode').at(-1) !== 'require' ||
    url.searchParams.getAll('uselibpqcompat').at(-1) === 'true'
  ) {
    return databaseUrl;
  }
  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}

/**
 * pg reports a dropped connection as an 'error' event on the pool for an idle
 * client and on the client itself while checked out. Node exits on an
 * unhandled 'error', so every pool listens on both. The query in flight
 * already rejects with the error, and a later query on the dead client fails,
 * so the step that used the connection still reports it.
 */
export async function createPlatformDatabasePool(
  databaseUrl: string,
  timeouts: PlatformDatabaseTimeouts = {},
): Promise<Pool> {
  const { Pool } = await import('pg');
  const pool = new Pool({
    connectionString: platformDatabaseClientUrl(databaseUrl, timeouts.query_timeout),
    max: 1,
    ...timeouts,
  });
  pool.on('error', () => {});
  pool.on('connect', (client) => {
    client.on('error', () => {});
  });
  return pool;
}

async function withPlatformDatabasePool<T>(
  databaseUrl: string,
  run: (pool: Pool) => Promise<T>,
  timeouts?: PlatformDatabaseTimeouts,
): Promise<T> {
  const pool = await createPlatformDatabasePool(databaseUrl, timeouts);
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

export function claimPlatformDatabase(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
): Promise<void> {
  return withPlatformDatabasePool(databaseUrl, async (pool) => {
    const client = await pool.connect();
    try {
      await claimPlatformDatabaseConnection(client, installationId, ownershipNonce);
    } finally {
      client.release();
    }
  });
}

/** The error a lifecycle-lock operation fails with once pg reported the held client closed. */
function lostLockConnectionError(cause: Error): Error {
  return new Error(
    `platform: The PostgreSQL connection that holds the lifecycle lock was closed (${cause.message}). Rerun the command to continue.`,
    { cause },
  );
}

export async function acquirePlatformDatabaseLifecycleLock(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
): Promise<PlatformDatabaseLifecycleLock> {
  const pool = await createPlatformDatabasePool(databaseUrl);
  const client = await pool.connect();
  // The lock holds this client for the whole lifecycle command, which can stay
  // idle for minutes while Workers deploy. Keep the first error and fail the
  // next lock operation with it.
  let lost: Error | undefined;
  client.on('error', (error) => {
    lost ??= error;
  });
  const connection: QueryConnection = {
    query: async <Row extends Record<string, unknown>>(
      sql: string,
      values?: ReadonlyArray<unknown>,
    ) => {
      if (lost) {
        throw lostLockConnectionError(lost);
      }
      try {
        return await client.query<Row>(sql, values ? [...values] : undefined);
      } catch (error) {
        throw lost ? lostLockConnectionError(lost) : error;
      }
    },
  };
  try {
    const releaseConnectionLock = await acquirePlatformDatabaseLifecycleLockConnection(
      connection,
      installationId,
      ownershipNonce,
    );
    const release: PlatformDatabaseLifecycleLock = async () => {
      try {
        // The server ends a session advisory lock with its connection, so a
        // lost connection has nothing left to unlock.
        if (!lost) {
          await releaseConnectionLock();
        }
      } finally {
        // Passing the error destroys the broken client instead of pooling it.
        client.release(lost);
        await pool.end();
      }
    };
    // Keep the complete session-lock contract when adding pool cleanup. Safety
    // and verification hooks must not disappear at this wrapper boundary.
    return Object.assign(release, releaseConnectionLock);
  } catch (error) {
    client.release(lost);
    await pool.end();
    throw error;
  }
}

export async function readPlatformDatabaseLifecycleManifest(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
  timeouts?: PlatformDatabaseTimeouts,
): Promise<PlatformInstallationManifest | null> {
  if (!databaseUrl) {
    // pg would connect to localhost.
    throw new PlatformDatabaseUnreachableError(
      'platform: The installation database URL is not recorded on this computer.',
    );
  }
  const { DatabaseError } = await import('pg');
  return withPlatformDatabasePool(
    databaseUrl,
    async (pool) => {
      const connection: QueryConnection = {
        query: async <Row extends Record<string, unknown>>(
          sql: string,
          values?: ReadonlyArray<unknown>,
        ) => {
          try {
            return await pool.query<Row>(sql, values ? [...values] : undefined);
          } catch (error) {
            throw error instanceof DatabaseError
              ? error
              : new PlatformDatabaseUnreachableError(checkpointReadFailure(error), {
                  cause: error,
                });
          }
        },
      };
      try {
        return await readPlatformDatabaseLifecycleManifestConnection(
          connection,
          installationId,
          ownershipNonce,
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('platform:')) {
          throw error;
        }
        throw new Error(checkpointReadFailure(error), { cause: error });
      }
    },
    timeouts,
  );
}

function checkpointReadFailure(error: unknown): string {
  // For a host with several addresses, Node's error has a code and no message.
  const reason =
    error instanceof Error
      ? error.message || ('code' in error ? String(error.code) : error.name)
      : String(error);
  return `platform: Could not read the PostgreSQL lifecycle checkpoint: ${reason}`;
}

/** Plans hold no lifecycle lock, so verify the installation claim before reading. */
async function readClaimedPlatformDatabase<T>(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
  read: (pool: Pool) => Promise<T>,
): Promise<T> {
  if (!databaseUrl) {
    throw new Error('the installation database URL is not recorded on this machine');
  }
  return withPlatformDatabasePool(databaseUrl, async (pool) => {
    await readPlatformDatabaseLifecycleManifestConnection(pool, installationId, ownershipNonce);
    return read(pool);
  });
}

/** Read project Zero Trust state for a plan. */
export function readPlatformProjectZeroTrustState(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
): Promise<PlatformProjectZeroTrustState> {
  return readClaimedPlatformDatabase(
    databaseUrl,
    installationId,
    ownershipNonce,
    readPlatformProjectZeroTrustStateConnection,
  );
}

/** Read project slugs for a --purge-resources plan. */
export function readPlatformProjectSlugs(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
): Promise<ReadonlyArray<string>> {
  return readClaimedPlatformDatabase(
    databaseUrl,
    installationId,
    ownershipNonce,
    readPlatformProjectSlugsConnection,
  );
}

/** Read pending project cleanup jobs for a --purge-resources plan. */
export function readPendingProjectCleanup(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
): Promise<ReadonlyArray<PendingProjectCleanup>> {
  return readClaimedPlatformDatabase(
    databaseUrl,
    installationId,
    ownershipNonce,
    readPendingProjectCleanupConnection,
  );
}

/** Read the first administrator setup row and whether any user exists. */
export async function readPlatformAdministratorSetupConnection(
  client: QueryConnection,
): Promise<PlatformAdministratorSetupState> {
  const tables = await client.query<{ setup: boolean; users: boolean }>(
    `SELECT to_regclass('public.platform_auth_bootstrap') IS NOT NULL AS "setup",
            to_regclass('public.users') IS NOT NULL AS "users"`,
  );
  const present = tables.rows[0];
  const setup = present?.setup
    ? (
        await client.query<{ request_hash: string; consumed_at: unknown }>(
          'SELECT "request_hash", "consumed_at" FROM "platform_auth_bootstrap" WHERE "singleton" = true',
        )
      ).rows[0]
    : undefined;
  const usersExist = present?.users
    ? (
        await client.query<{ present: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM "users") AS "present"',
        )
      ).rows[0]?.present === true
    : false;
  return {
    pending: !!setup && setup.consumed_at === null,
    usersExist,
    requestHash: setup?.request_hash ?? null,
  };
}

/** Slugs of every project row, including projects whose deletion stopped partway. */
export async function readPlatformProjectSlugsConnection(
  client: QueryConnection,
): Promise<ReadonlyArray<string>> {
  const table = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.projects') IS NOT NULL AS "present"`,
  );
  if (table.rows[0]?.present !== true) {
    return [];
  }
  const rows = await client.query<{ slug: string }>(
    'SELECT "slug" FROM "projects" ORDER BY "slug"',
  );
  return rows.rows.map((row) => row.slug);
}

/**
 * Cleanup jobs that deleted projects left for the running platform, by kind.
 * Only the platform Worker runs them, so --purge-resources waits for them.
 */
export async function readPendingProjectCleanupConnection(
  client: QueryConnection,
): Promise<ReadonlyArray<PendingProjectCleanup>> {
  const table = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.project_cleanup_jobs') IS NOT NULL AS "present"`,
  );
  if (table.rows[0]?.present !== true) {
    return [];
  }
  const rows = await client.query<{ kind: string; jobs: number; last_error: string | null }>(
    'SELECT "kind", count(*)::int AS "jobs", max("last_error") AS "last_error" FROM "project_cleanup_jobs" GROUP BY "kind" ORDER BY "kind"',
  );
  return rows.rows.map((row) => ({ kind: row.kind, jobs: row.jobs, lastError: row.last_error }));
}

type PlatformDatabaseMigrationRow = Readonly<{
  created_at: unknown;
  hash: unknown;
  id: unknown;
}>;

/**
 * Connections the server accepts from roles without SUPERUSER. PostgreSQL 16 added
 * reserved_connections; older servers report it as missing, which counts as zero.
 */
async function readPlatformDatabaseConnectionSlotsConnection(
  client: QueryConnection,
): Promise<number> {
  const result = await client.query<{ max: number; superuser: number; reserved: number }>(
    `SELECT current_setting('max_connections')::int AS "max",
            current_setting('superuser_reserved_connections')::int AS "superuser",
            COALESCE(current_setting('reserved_connections', true), '0')::int AS "reserved"`,
  );
  const row = result.rows[0];
  if (!row || ![row.max, row.superuser, row.reserved].every(Number.isInteger)) {
    throw new Error('platform: Could not read the PostgreSQL connection limit.');
  }
  return Math.max(0, row.max - row.superuser - row.reserved);
}

export async function inspectPlatformDatabaseStateConnection(
  client: QueryConnection,
  database: PlatformRuntimeDatabaseManifest,
): Promise<PlatformDatabaseState> {
  const relation = await client.query<{ relation: string | null }>(
    `SELECT to_regclass('"drizzle"."__drizzle_migrations"')::text AS "relation"`,
  );
  if (relation.rows.length === 0 || relation.rows[0]?.relation === null) {
    return {
      pendingMigrations: database.migrations,
      schemaDigest: platformDatabaseSchemaDigest(database.lineage, []),
    };
  }
  const result = await client.query<PlatformDatabaseMigrationRow>(
    `SELECT "id", "hash", "created_at"
     FROM "drizzle"."__drizzle_migrations"
     ORDER BY "created_at", "id"`,
  );
  if (result.rows.length > database.migrations.length) {
    throw new Error(
      'platform: PostgreSQL contains migrations newer than this Void Platform package.',
    );
  }
  let previousTimestamp = -1;
  for (const [position, row] of result.rows.entries()) {
    const timestampMillis = databaseInteger(row.created_at);
    if (timestampMillis === null || timestampMillis <= previousTimestamp) {
      throw new Error(
        'platform: PostgreSQL migration history is duplicated or not strictly ordered.',
      );
    }
    const expected = database.migrations[position];
    if (!expected || timestampMillis !== expected.timestampMillis || row.hash !== expected.sha256) {
      throw new Error(
        'platform: PostgreSQL migration history is not an exact prefix of this Void Platform package. Refusing to apply edited, forked, or out-of-order migrations.',
      );
    }
    previousTimestamp = timestampMillis;
  }
  const applied = database.migrations.slice(0, result.rows.length);
  return {
    pendingMigrations: database.migrations.slice(result.rows.length),
    schemaDigest: platformDatabaseSchemaDigest(database.lineage, applied),
  };
}

async function inspectPlatformDatabaseUpgrade(
  client: QueryConnection,
  database: PlatformRuntimeDatabaseManifest,
  sourcePlatformVersion: string | null,
  hasPriorWorkers: boolean,
): Promise<PlatformDatabaseState> {
  const before = await inspectPlatformDatabaseStateConnection(client, database);
  if (before.pendingMigrations.length === 0) {
    if (before.schemaDigest !== database.schemaDigest) {
      throw new Error('platform: PostgreSQL schema digest does not match the packaged runtime.');
    }
  } else if (
    hasPriorWorkers &&
    !database.rollbackSafeFrom.some(
      (entry) =>
        entry.platformVersion === sourcePlatformVersion &&
        entry.schemaDigest === before.schemaDigest,
    )
  ) {
    throw new Error(
      `platform: Void Platform ${sourcePlatformVersion ?? 'unknown'} cannot safely roll back after migrating database schema ${before.schemaDigest} to this release. Upgrade through a supported intermediate version or install into a fresh database.`,
    );
  }

  return before;
}

export async function preparePlatformDatabaseConnection(
  client: QueryConnection,
  runtimeDirectory: string,
  database: PlatformRuntimeDatabaseManifest,
  sourcePlatformVersion: string | null,
  hasPriorWorkers: boolean,
): Promise<PlatformDatabaseMigrationResult> {
  const verified = verifyPlatformDatabaseArtifacts(runtimeDirectory, database);
  const before = await inspectPlatformDatabaseUpgrade(
    client,
    database,
    sourcePlatformVersion,
    hasPriorWorkers,
  );
  if (before.pendingMigrations.length === 0) {
    return {
      appliedMigrations: 0,
      previousSchemaDigest: before.schemaDigest,
      schemaDigest: before.schemaDigest,
    };
  }

  await client.query('BEGIN');
  try {
    await client.query('CREATE SCHEMA IF NOT EXISTS "drizzle"');
    await client.query(`
      CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
        "id" serial PRIMARY KEY,
        "hash" text NOT NULL,
        "created_at" bigint
      )
    `);
    const rechecked = await inspectPlatformDatabaseStateConnection(client, database);
    if (rechecked.schemaDigest !== before.schemaDigest) {
      throw new Error(
        'platform: PostgreSQL migration history changed while preparing this upgrade.',
      );
    }
    // Pending migrations are always the unapplied suffix of the packaged list.
    const pending = verified.slice(verified.length - rechecked.pendingMigrations.length);
    // Send each migration as one multi-statement query instead of one round trip
    // per statement. The open transaction keeps every migration atomic.
    for (const { sql } of pending) {
      const statements = sql.split('--> statement-breakpoint').map((statement) => statement.trim());
      await client.query(statements.join(';\n'));
    }
    await client.query(
      `INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at")
       VALUES ${pending.map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`).join(', ')}`,
      pending.flatMap(({ migration }) => [migration.sha256, migration.timestampMillis]),
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => ({ rows: [] }));
    throw error;
  }
  const after = await inspectPlatformDatabaseStateConnection(client, database);
  if (after.pendingMigrations.length !== 0 || after.schemaDigest !== database.schemaDigest) {
    throw new Error(
      'platform: PostgreSQL migration transaction completed without reaching the packaged schema.',
    );
  }
  return {
    appliedMigrations: before.pendingMigrations.length,
    previousSchemaDigest: before.schemaDigest,
    schemaDigest: after.schemaDigest,
  };
}

export async function readPlatformDatabaseLifecycleManifestConnection(
  client: QueryConnection,
  installationId: string,
  ownershipNonce: string,
): Promise<PlatformInstallationManifest | null> {
  const relation = await client.query<{ relation: string | null }>(
    `SELECT to_regclass('"__void_platform_installation"')::text AS "relation"`,
  );
  if (relation.rows[0]?.relation === null || relation.rows.length === 0) {
    return null;
  }
  const result = await client.query<{
    installation_id: string;
    lifecycle_manifest: unknown;
    ownership_nonce: string;
  }>(
    `SELECT "installation_id", "ownership_nonce", "lifecycle_manifest"
     FROM "__void_platform_installation"
     WHERE "singleton" = true`,
  );
  const row = result.rows[0];
  if (
    result.rows.length !== 1 ||
    row?.installation_id !== installationId ||
    row.ownership_nonce !== ownershipNonce
  ) {
    throw new Error(
      'platform: The PostgreSQL database ownership claim does not match this installation.',
    );
  }
  if (row.lifecycle_manifest === null || row.lifecycle_manifest === undefined) {
    return null;
  }
  const manifest = parsePlatformInstallationManifest(row.lifecycle_manifest);
  if (manifest.id !== installationId || manifest.ownershipNonce !== ownershipNonce) {
    throw new Error(
      'platform: The PostgreSQL lifecycle checkpoint does not match this installation.',
    );
  }
  return manifest;
}

export async function acquirePlatformDatabaseLifecycleLockConnection(
  client: QueryConnection,
  installationId: string,
  ownershipNonce: string,
): Promise<PlatformDatabaseLifecycleLock> {
  await client.query(
    `ALTER TABLE "__void_platform_installation"
     ADD COLUMN IF NOT EXISTS "lifecycle_manifest" jsonb`,
  );
  const claim = await client.query<{ installation_id: string; ownership_nonce: string }>(
    `SELECT "installation_id", "ownership_nonce"
     FROM "__void_platform_installation"
     WHERE "singleton" = true`,
  );
  const owner = claim.rows[0];
  if (
    !owner ||
    owner.installation_id !== installationId ||
    owner.ownership_nonce !== ownershipNonce
  ) {
    throw new Error(
      'platform: The PostgreSQL database ownership claim does not match this installation.',
    );
  }
  const lockIdentity = `void-platform-lifecycle-v1:${installationId}:${ownershipNonce}`;
  const result = await client.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS "acquired"',
    [lockIdentity],
  );
  if (result.rows[0]?.acquired !== true) {
    throw new Error(
      `platform: Another lifecycle operation is active for installation ${installationId} on another host.`,
    );
  }
  let authoritativeManifest: PlatformInstallationManifest | null = null;
  try {
    const checkpoint = await client.query<{ lifecycle_manifest: unknown }>(
      `SELECT "lifecycle_manifest"
       FROM "__void_platform_installation"
       WHERE "singleton" = true
         AND "installation_id" = $1
         AND "ownership_nonce" = $2`,
      [installationId, ownershipNonce],
    );
    const value = checkpoint.rows[0]?.lifecycle_manifest;
    if (checkpoint.rows.length !== 1) {
      throw new Error('platform: The PostgreSQL database ownership claim changed unexpectedly.');
    }
    if (value !== null && value !== undefined) {
      authoritativeManifest = parsePlatformInstallationManifest(value);
      if (
        authoritativeManifest.id !== installationId ||
        authoritativeManifest.ownershipNonce !== ownershipNonce
      ) {
        throw new Error(
          'platform: The PostgreSQL lifecycle checkpoint does not match this installation.',
        );
      }
    }
  } catch (error) {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockIdentity]);
    if (error instanceof Error && error.message.startsWith('platform:')) {
      throw error;
    }
    throw new Error(
      `platform: The PostgreSQL lifecycle checkpoint is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let released = false;
  const release: PlatformDatabaseLifecycleLock = async () => {
    if (released) {
      return;
    }
    released = true;
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockIdentity]);
  };
  release.authoritativeManifest = authoritativeManifest;
  release.readAuthenticationState = async () => {
    const table = await client.query<{ present: boolean }>(
      "SELECT to_regclass('public.platform_auth_settings') IS NOT NULL AS present",
    );
    if (!table.rows[0]?.present) {
      return null;
    }
    const [result, enabledProviders] = await Promise.all([
      client.query<{ sessions_required: boolean; protection: unknown }>(
        'SELECT sessions_required, protection FROM platform_auth_settings WHERE singleton = true',
      ),
      client.query<{ kind: PlatformLoginKind }>(
        'SELECT DISTINCT kind FROM platform_login_connections WHERE enabled = true ORDER BY kind',
      ),
    ]);
    const settings = result.rows[0];
    return settings
      ? {
          enabledProviders: enabledProviders.rows.map((row) => row.kind),
          sessionsRequired: settings.sessions_required,
          protectedByAccess: settings.protection !== null,
          protection: parsePlatformAccessProtection(settings.protection),
        }
      : null;
  };
  release.readAdministratorSetup = () => readPlatformAdministratorSetupConnection(client);
  release.readProjectZeroTrust = () => readPlatformProjectZeroTrustStateConnection(client);
  release.readProjects = () => readPlatformProjectSlugsConnection(client);
  release.readPendingCleanup = () => readPendingProjectCleanupConnection(client);
  release.readConnectionSlots = () => readPlatformDatabaseConnectionSlotsConnection(client);
  release.publishAiLogging = (kv, onProgress) =>
    projectPlatformAiLoggingConnection(client, kv, { onProgress });
  release.lockProjectZeroTrust = () => lockPlatformProjectZeroTrustConnection(client);
  release.fenceProjectZeroTrust = () => fencePlatformProjectZeroTrustConnection(client);
  release.liftProjectZeroTrustFence = () => liftPlatformProjectZeroTrustFenceConnection(client);
  release.requiredSafetyProtocols = await readRequiredPlatformSafetyProtocols(client);
  release.checkpoint = async (manifest) => {
    if (released) {
      throw new Error('platform: Cannot checkpoint lifecycle state after releasing its lock.');
    }
    if (manifest.id !== installationId || manifest.ownershipNonce !== ownershipNonce) {
      throw new Error('platform: Refusing to checkpoint lifecycle state for another installation.');
    }
    const updated = await client.query<{ singleton: boolean }>(
      `UPDATE "__void_platform_installation"
       SET "lifecycle_manifest" = $1::jsonb
       WHERE "singleton" = true
         AND "installation_id" = $2
         AND "ownership_nonce" = $3
       RETURNING "singleton"`,
      [JSON.stringify(manifest), installationId, ownershipNonce],
    );
    if (updated.rows.length !== 1) {
      throw new Error('platform: The PostgreSQL database ownership claim changed unexpectedly.');
    }
    release.authoritativeManifest = manifest;
  };
  release.preflightDatabaseUpgrade = async (
    runtimeDirectory,
    database,
    manifest,
    hasPriorWorkers,
  ) => {
    const schemaStep = platformDatabaseSchemaStep(database);
    if (manifest.steps.some((step) => step.key === schemaStep)) {
      await verifyPlatformDatabaseConnection(client, runtimeDirectory, database);
    } else {
      await inspectPlatformDatabaseUpgrade(
        client,
        database,
        manifest.platformVersion,
        hasPriorWorkers,
      );
    }
  };
  release.prepareDatabase = (runtimeDirectory, database, sourcePlatformVersion, hasPriorWorkers) =>
    preparePlatformDatabaseConnection(
      client,
      runtimeDirectory,
      database,
      sourcePlatformVersion,
      hasPriorWorkers,
    );
  release.prepareSandboxDrain = (requiredAdmissionProtocol) =>
    preparePlatformSandboxDrainConnection(client, requiredAdmissionProtocol);
  release.readOpenDeployments = async () => {
    // Cleaning up after a lost deployment takes a lease too, so the lease alone doesn't say that one
    // is running.
    const { rows } = await client.query<PlatformOpenDeployment>(
      `SELECT projects.slug, CASE
         WHEN operation.status = 'queued' THEN 'queued'
         WHEN operation.status = 'running' AND operation.lease_expires_at > now() THEN 'running'
         ELSE 'abandoned' END AS state
       FROM deployment_operations operation JOIN projects ON projects.id = operation.project_id
       WHERE operation.status <> 'terminal' ORDER BY projects.slug`,
    );
    return rows;
  };
  release.assertRollbackSafe = (target, protocols) => assertRollbackSafe(client, target, protocols);
  release.verifyDatabase = (runtimeDirectory, database) =>
    verifyPlatformDatabaseConnection(client, runtimeDirectory, database);
  return release;
}

type SandboxDrainCheckpointRow = {
  admission_protocol: number;
  completed_at: string | null;
  cursor: unknown;
  generation: string;
  phase: string;
  started_at: string;
  state: string;
  updated_at: string;
};

/** Null when the sandbox-drain checkpoint table does not exist. */
async function readSandboxDrainTable(
  client: QueryConnection,
): Promise<{ hasAdmissionColumn: boolean } | null> {
  const relation = await client.query<{ relation: string | null }>(
    `SELECT to_regclass('"sandbox_drain_checkpoints"')::text AS "relation"`,
  );
  if (!relation.rows[0]?.relation) {
    return null;
  }
  const admissionColumn = await client.query<{ present: boolean }>(
    `SELECT EXISTS(
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'sandbox_drain_checkpoints'
         AND column_name = 'admission_protocol'
     ) AS "present"`,
  );
  return { hasAdmissionColumn: admissionColumn.rows[0]?.present === true };
}

const classify = (
  row: SandboxDrainCheckpointRow | undefined,
): PlatformSandboxDrainPreparation | null => {
  if (!row) {
    return null;
  }
  const cursor = row.cursor as Record<string, unknown> | null;
  if (
    !row.generation ||
    (row.admission_protocol !== 0 &&
      row.admission_protocol !== 2 &&
      row.admission_protocol !== 3) ||
    !row.started_at ||
    !row.updated_at ||
    (row.state !== 'draining' && row.state !== 'complete') ||
    (row.phase !== 'deployments' && row.phase !== 'resources') ||
    !cursor ||
    (cursor.pass !== '1' && cursor.pass !== '2') ||
    (row.state === 'complete' &&
      (!row.completed_at || row.phase !== 'resources' || cursor.pass !== '2')) ||
    (row.state === 'draining' && row.completed_at !== null)
  ) {
    throw new Error(
      'platform: The authoritative sandbox-drain database checkpoint is invalid. Traffic remains disabled.',
    );
  }
  return {
    admissionProtocol: row.admission_protocol,
    generation: row.generation,
    state: row.state === 'complete' ? 'complete' : 'pending',
  };
};

export async function preparePlatformSandboxDrainConnection(
  client: QueryConnection,
  requiredAdmissionProtocol: 0 | 2 | 3 = 0,
): Promise<PlatformSandboxDrainPreparation> {
  const table = await readSandboxDrainTable(client);
  if (!table) {
    throw new Error(
      'platform: Runtime declares sandbox-drain safety but its database checkpoint table is missing.',
    );
  }
  const { hasAdmissionColumn } = table;
  if (requiredAdmissionProtocol >= 2 && !hasAdmissionColumn) {
    throw new Error(
      'platform: The runtime database does not include the sandbox deployment admission barrier.',
    );
  }
  const readCheckpoint = () =>
    client.query<SandboxDrainCheckpointRow>(
      `SELECT ${hasAdmissionColumn ? '"admission_protocol"' : '0 AS "admission_protocol"'}, "generation", "state", "phase", "cursor", "started_at", "updated_at", "completed_at"
       FROM "sandbox_drain_checkpoints"
       WHERE "singleton" = true`,
    );
  const existing = await readCheckpoint();
  const existingState = classify(existing.rows[0]);
  if (
    existingState &&
    (requiredAdmissionProtocol === 0 ||
      existingState.admissionProtocol >= requiredAdmissionProtocol)
  ) {
    return existingState;
  }
  if (requiredAdmissionProtocol >= 2) {
    // Protocol 2 already drained tenant-owned containers. Advancing authority
    // must not restart that drain against the new platform-owned controllers.
    if (existingState && existingState.admissionProtocol >= 2) {
      await client.query('BEGIN');
      try {
        await client.query('LOCK TABLE "deployments" IN SHARE MODE');
        await client.query(
          `UPDATE "sandbox_drain_checkpoints"
           SET "admission_protocol" = GREATEST("admission_protocol", $1), "updated_at" = now()
           WHERE "singleton" = true`,
          [requiredAdmissionProtocol],
        );
        const advanced = classify((await readCheckpoint()).rows[0]);
        if (!advanced || advanced.admissionProtocol < requiredAdmissionProtocol) {
          throw new Error('platform: The Sandbox controller admission barrier could not be armed.');
        }
        await client.query('COMMIT');
        return advanced;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
    const generation = randomUUID();
    await client.query('BEGIN');
    try {
      await client.query('LOCK TABLE "deployments" IN SHARE MODE');
      await client.query(
        `INSERT INTO "sandbox_drain_checkpoints" (
           "singleton", "admission_protocol", "generation", "state", "phase", "cursor"
         ) VALUES (true, 2, $1, 'draining', 'deployments', '{"pass":"1"}'::jsonb)
         ON CONFLICT ("singleton") DO UPDATE
         SET "admission_protocol" = 2,
             "generation" = EXCLUDED."generation",
             "state" = 'draining',
             "phase" = 'deployments',
             "cursor" = '{"pass":"1"}'::jsonb,
             "lease_owner" = NULL,
             "lease_expires_at" = NULL,
             "started_at" = now(),
             "updated_at" = now(),
             "completed_at" = NULL`,
        [generation],
      );
      const inventory = await client.query<{ empty: boolean }>(
        `SELECT
           NOT EXISTS(SELECT 1 FROM "deployments" LIMIT 1)
           AND NOT EXISTS(SELECT 1 FROM "resources" WHERE "type" = 'container' LIMIT 1)
           AS "empty"`,
      );
      if (inventory.rows[0]?.empty === true) {
        await client.query(
          `UPDATE "sandbox_drain_checkpoints"
           SET "state" = 'complete',
               "phase" = 'resources',
               "cursor" = '{"pass":"2"}'::jsonb,
               "lease_owner" = NULL,
               "lease_expires_at" = NULL,
               "updated_at" = now(),
               "completed_at" = now()
           WHERE "singleton" = true
             AND "admission_protocol" = 2
             AND "generation" = $1`,
          [generation],
        );
      }
      if (requiredAdmissionProtocol >= 3) {
        await client.query(
          `UPDATE "sandbox_drain_checkpoints" SET "admission_protocol" = $1
           WHERE "singleton" = true`,
          [requiredAdmissionProtocol],
        );
      }
      const armed = classify((await readCheckpoint()).rows[0]);
      if (!armed || armed.admissionProtocol < requiredAdmissionProtocol) {
        throw new Error('platform: The sandbox deployment admission barrier could not be armed.');
      }
      await client.query('COMMIT');
      return armed;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }
  const inventory = await client.query<{ empty: boolean }>(
    `SELECT
       NOT EXISTS(SELECT 1 FROM "deployments" LIMIT 1)
       AND NOT EXISTS(SELECT 1 FROM "resources" WHERE "type" = 'container' LIMIT 1)
       AS "empty"`,
  );
  const empty = inventory.rows[0]?.empty === true;
  const generation = randomUUID();
  const state = empty ? 'complete' : 'draining';
  const phase = empty ? 'resources' : 'deployments';
  const cursor = JSON.stringify({ pass: empty ? '2' : '1' });
  await client.query(
    `INSERT INTO "sandbox_drain_checkpoints" (
       "singleton", "generation", "state", "phase", "cursor", "completed_at"
     ) VALUES (true, $1, $2, $3, $4::jsonb, CASE WHEN $2 = 'complete' THEN now() ELSE NULL END)
     ON CONFLICT ("singleton") DO NOTHING`,
    [generation, state, phase, cursor],
  );
  const checkpoint = await readCheckpoint();
  const preparedState = classify(checkpoint.rows[0]);
  if (!preparedState) {
    throw new Error('platform: The sandbox-drain database checkpoint could not be established.');
  }
  return preparedState;
}

async function verifyPlatformDatabaseConnection(
  client: QueryConnection,
  runtimeDirectory: string,
  database: PlatformRuntimeDatabaseManifest,
): Promise<void> {
  verifyPlatformDatabaseArtifacts(runtimeDirectory, database);
  const state = await inspectPlatformDatabaseStateConnection(client, database);
  if (state.pendingMigrations.length !== 0 || state.schemaDigest !== database.schemaDigest) {
    throw new Error(
      'platform: PostgreSQL is not at the exact forward-only schema recorded by the installed runtime.',
    );
  }
}

async function readRequiredPlatformSafetyProtocols(
  client: QueryConnection,
): Promise<Readonly<{ sandboxDrain: 0 | 1 | 2 | 3 }>> {
  const table = await readSandboxDrainTable(client);
  if (!table) {
    return { sandboxDrain: 0 };
  }
  if (table.hasAdmissionColumn) {
    const admission = await client.query<{ required: boolean; protocol: number | null }>(
      `SELECT EXISTS(
         SELECT 1
         FROM "sandbox_drain_checkpoints"
         WHERE "singleton" = true
           AND "admission_protocol" >= 2
       ) AS "required", (SELECT "admission_protocol" FROM "sandbox_drain_checkpoints"
                         WHERE "singleton" = true) AS "protocol"`,
    );
    if (admission.rows[0]?.required === true) {
      if (
        admission.rows[0].protocol !== null &&
        admission.rows[0].protocol !== undefined &&
        admission.rows[0].protocol > 3
      ) {
        throw new Error('platform: The database requires a newer Sandbox controller protocol.');
      }
      return { sandboxDrain: admission.rows[0].protocol === 3 ? 3 : 2 };
    }
  }
  const checkpoint = await client.query<{ required: boolean }>(
    `SELECT EXISTS(
       SELECT 1
       FROM "sandbox_drain_checkpoints"
       WHERE "singleton" = true
     ) AS "required"`,
  );
  return { sandboxDrain: checkpoint.rows[0]?.required === true ? 1 : 0 };
}

export function assertPlatformRuntimeSafety(
  runtime: Pick<PlatformRuntimeManifest, 'platformVersion' | 'safetyProtocols'>,
  installed: PlatformRuntimeManifest['safetyProtocols'],
  database: Readonly<{ sandboxDrain: 0 | 1 | 2 | 3 }> = { sandboxDrain: 0 },
): void {
  const requiredSandboxDrain = Math.max(installed.sandboxDrain, database.sandboxDrain);
  if ((runtime.safetyProtocols?.sandboxDrain ?? 0) < requiredSandboxDrain) {
    throw new Error(
      `platform: Void Platform ${runtime.platformVersion} predates the required sandbox-drain safety protocol. Refusing to upload or activate a runtime that could reopen sandbox creation after drain.`,
    );
  }
  if ((runtime.safetyProtocols?.headerStrip ?? 0) < installed.headerStrip) {
    throw new Error(
      `platform: Void Platform ${runtime.platformVersion} predates dispatch stripping forged Void- headers, which deployed projects now rely on. Refusing to upload or activate it; roll forward instead.`,
    );
  }
}

async function claimPlatformDatabaseConnection(
  client: QueryConnection,
  installationId: string,
  ownershipNonce: string,
): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('void-platform-installation-ownership-v1'))`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS "__void_platform_installation" (
        "singleton" boolean PRIMARY KEY DEFAULT true CHECK ("singleton"),
        "installation_id" text NOT NULL,
        "ownership_nonce" text NOT NULL,
        "claimed_at" timestamptz NOT NULL DEFAULT now(),
        "lifecycle_manifest" jsonb
      )
    `);
    await client.query(
      `ALTER TABLE "__void_platform_installation"
       ADD COLUMN IF NOT EXISTS "lifecycle_manifest" jsonb`,
    );
    const result = await client.query<{
      installation_id: string;
      ownership_nonce: string;
    }>(
      `SELECT "installation_id", "ownership_nonce"
       FROM "__void_platform_installation"
       WHERE "singleton" = true
       FOR UPDATE`,
    );
    const claim = result.rows[0];
    if (!claim) {
      // Migration history lives outside search_path. Leftover history would be
      // read as already-applied migrations only after the claim, so check it
      // here. Other provider-owned schemas stay out of scope.
      const contents = await client.query<{ schemaname: string; tablename: string }>(
        `SELECT "schemaname", "tablename"
         FROM "pg_catalog"."pg_tables"
         WHERE ("schemaname" = ANY (current_schemas(false)) OR "schemaname" = 'drizzle')
           AND "tablename" <> '__void_platform_installation'
         ORDER BY "schemaname", "tablename"
         LIMIT 1`,
      );
      if (contents.rows.length > 0) {
        const table = contents.rows[0];
        throw new Error(
          `platform: Refusing to claim a non-empty PostgreSQL database (found ${table.schemaname}.${table.tablename}). Use a dedicated empty database for each installation.`,
        );
      }
      await client.query(
        `INSERT INTO "__void_platform_installation"
           ("singleton", "installation_id", "ownership_nonce")
         VALUES (true, $1, $2)`,
        [installationId, ownershipNonce],
      );
    } else if (
      claim.installation_id !== installationId ||
      claim.ownership_nonce !== ownershipNonce
    ) {
      throw new Error(
        `platform: This PostgreSQL database is already claimed by Void platform installation ${claim.installation_id}. Uninstall keeps the database and its data, so use a dedicated empty database for each installation.`,
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => ({ rows: [] }));
    throw error;
  }
}

/** Runtime protocols whose removal the platform database must allow before a rollback. */
export type PlatformRollbackGuardedProtocol = Extract<
  PlatformRuntimeProtocol,
  | 'featureSettings'
  | 'flagship'
  | 'managedWorkflows'
  | 'projectLimits'
  | 'sandboxSnapshotLimits'
  | 'sandboxSizeLimit'
  | 'images'
  | 'cloudflareArtifacts'
  | 'aiSearch'
  | 'vectorize'
  | 'pipelines'
>;

/**
 * What a runtime without the protocol cannot handle: rows an `inUse` query finds, plan limits a
 * saved catalog sets, the `resource` that projects have of a feature, which only a runtime with
 * the protocol can delete, or what `findStateOfFeaturesThatAreOff` finds. Older runtimes require
 * exactly their own plan limit keys.
 *
 * `always` checks the database whenever the runtime lacks the protocol. Otherwise it's only checked
 * when the installation record or the installed runtime has the protocol.
 */
type PlatformRollbackGuard =
  | Readonly<{ inUse: string; refusal: string; always?: true }>
  | Readonly<{ planLimits: ReadonlyArray<keyof PlanLimits>; always?: undefined }>
  | Readonly<{ featuresThatAreOff: true; always: true }>
  | Readonly<{
      feature: PlatformCapabilityName;
      /** The `type` in the `resources` table, and in the `cf-resource` jobs that delete it. */
      resource: string;
      /** What the resources are, such as `Vectorize indexes`. */
      title: string;
      /** The other kinds of cleanup job that only a runtime with the protocol runs. */
      jobs?: ReadonlyArray<string>;
      always: true;
    }>;

const PLATFORM_ROLLBACK_GUARDS: Readonly<
  Record<PlatformRollbackGuardedProtocol, PlatformRollbackGuard>
> = {
  // An older CLI can drop the marker when it saves the installation record.
  featureSettings: { always: true, featuresThatAreOff: true },
  flagship: { feature: 'flagship', resource: 'flagship', title: 'feature flags', always: true },
  cloudflareArtifacts: {
    feature: 'artifacts',
    resource: 'artifacts',
    title: 'Artifacts repositories',
    jobs: ['artifacts-namespace', 'artifacts-tokens'],
    always: true,
  },
  aiSearch: {
    feature: 'aiSearch',
    resource: 'ai-search',
    title: 'AI Search indexes',
    jobs: ['ai-search-namespace'],
    always: true,
  },
  vectorize: {
    feature: 'vectorize',
    resource: 'vectorize',
    title: 'Vectorize indexes',
    always: true,
  },
  pipelines: { feature: 'pipelines', resource: 'pipeline', title: 'Basin Pipelines', always: true },
  // Older runtimes cannot run an existing Workflow, clean up its owner, or parse a catalog
  // saved with Workflow limits.
  managedWorkflows: {
    inUse: `SELECT
    EXISTS (SELECT 1 FROM resources WHERE type='workflow')
    OR EXISTS (SELECT 1 FROM project_cleanup_jobs WHERE kind='cf-resource' AND payload->>'type'='workflow')
    OR EXISTS (SELECT 1 FROM platform_settings, LATERAL jsonb_array_elements(value->'plans') plan
      WHERE key='plans:catalog' AND (plan->'limits') ?| ARRAY['workflowsPerProject','workflowSchedulesPerProject','workflowMaxConcurrentInstances'])
    AS in_use`,
    refusal:
      'This installation has Workflow resources or saved Workflow plan limits. Choose a rollback runtime that supports managed Workflows.',
  },
  projectLimits: { planLimits: planLimitsIntroducedBy(['projectLimits']) },
  sandboxSnapshotLimits: { planLimits: planLimitsIntroducedBy(['sandboxSnapshotLimits']) },
  images: { planLimits: planLimitsIntroducedBy(['images']) },
  // Older runtimes read a catalog with a Sandbox size limit, but don't apply it. An older CLI can
  // drop the marker when it saves the installation record.
  sandboxSizeLimit: {
    always: true,
    inUse: `SELECT EXISTS (SELECT 1 FROM platform_settings, LATERAL jsonb_array_elements(value->'plans') plan
      WHERE key='plans:catalog' AND coalesce(plan->>'sandboxMaxInstanceType', 'standard-4') <> 'standard-4')
    AS in_use`,
    refusal:
      'A plan on this installation limits the Sandbox size, and the rollback runtime would ignore the limit. Choose a rollback runtime that supports it, or first set `sandboxMaxInstanceType` back to `standard-4` on every plan with `void platform config plans set <plan-id> --file <file>`.',
  },
};

/**
 * The guarded protocols that `target` lacks and an existing platform can rely on, because
 * `installed` has them or because nothing records that it does.
 */
export function removedRollbackProtocols(
  target: Readonly<Partial<Record<PlatformRollbackGuardedProtocol, 0 | 1>>>,
  installed: ReadonlyArray<
    Readonly<Partial<Record<PlatformRollbackGuardedProtocol, 0 | 1>>> | undefined
  >,
): ReadonlyArray<PlatformRollbackGuardedProtocol> {
  const guarded = Object.keys(PLATFORM_ROLLBACK_GUARDS) as Array<PlatformRollbackGuardedProtocol>;
  return guarded.filter(
    (protocol) =>
      target[protocol] !== 1 &&
      (PLATFORM_ROLLBACK_GUARDS[protocol].always ||
        installed.some((record) => record?.[protocol] === 1)),
  );
}

/** The protocols of the runtime to roll back to. */
export type PlatformRollbackTarget = Readonly<Partial<Record<PlatformRuntimeProtocol, unknown>>>;

/** Check a rollback plan, which holds no lifecycle lock. */
export function assertPlatformRollbackSafe(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
  target: PlatformRollbackTarget,
  protocols: ReadonlyArray<PlatformRollbackGuardedProtocol>,
): Promise<void> {
  return readClaimedPlatformDatabase(databaseUrl, installationId, ownershipNonce, (pool) =>
    assertRollbackSafe(pool, target, protocols),
  );
}

/**
 * Refuses a rollback to `target`, which lacks `protocols`, while the platform database still
 * needs them. One error has every reason, so that nobody finds them one at a time.
 */
export async function assertRollbackSafe(
  client: QueryConnection,
  target: PlatformRollbackTarget,
  protocols: ReadonlyArray<PlatformRollbackGuardedProtocol>,
): Promise<void> {
  const reasons: Array<string> = [];
  const planLimits: Array<keyof PlanLimits> = [];
  for (const protocol of protocols) {
    const guard = PLATFORM_ROLLBACK_GUARDS[protocol];
    if ('planLimits' in guard) {
      planLimits.push(...guard.planLimits);
      continue;
    }
    if ('featuresThatAreOff' in guard) {
      reasons.push(...(await findStateOfFeaturesThatAreOff(client, target)));
      continue;
    }
    if ('resource' in guard) {
      reasons.push(...(await findProjectResources(client, guard)));
      continue;
    }
    const result = await client.query<{ in_use: boolean }>(guard.inUse);
    if (result.rows[0]?.in_use !== false) {
      reasons.push(guard.refusal);
    }
  }
  if (planLimits.length > 0) {
    reasons.push(...(await findSavedPlanLimits(client, planLimits)));
  }
  if (reasons.length === 1) {
    throw new Error(`platform: ${reasons[0]}`);
  }
  if (reasons.length > 1) {
    throw new Error(
      [
        `platform: ${reasons.length} things prevent this rollback:`,
        ...reasons.map((reason, index) => `${index + 1}. ${reason}`),
      ].join('\n\n'),
    );
  }
}

const LISTED_PROJECTS = 20;

/** The lines that name `slugs` in an error. */
export function listedProjects(slugs: ReadonlyArray<string>): Array<string> {
  const lines = slugs.slice(0, LISTED_PROJECTS).map((slug) => `  ${slug}`);
  return slugs.length > LISTED_PROJECTS
    ? [...lines, `  …and ${slugs.length - LISTED_PROJECTS} more`]
    : lines;
}

const LAST_VERSION_WITHOUT_FEATURE_SETTINGS: Version = [1, 22, 0];

/** What a runtime without feature settings leaves alone while the feature is off. */
type PlatformFeatureLeftover = Readonly<{
  /** Follows "these projects have". */
  what: string;
  /** What the older runtime doesn't do. */
  problem: string;
  /** What to do instead of turning the feature on. */
  otherwise: string;
}>;

const DELETE_PROJECTS = 'delete each of these projects with `void project delete <name>`';

const VERSIONS_LEFT: PlatformFeatureLeftover = {
  what: 'a deployed version that uses it',
  problem: 'lets a project roll back to such a version although the feature is off',
  otherwise: DELETE_PROJECTS,
};

const FEATURE_LEFTOVERS: Readonly<
  Partial<Record<PlatformCapabilityName, PlatformFeatureLeftover & { projects: string }>>
> = {
  customDomains: {
    what: 'some',
    problem: "can't list, check or delete them while the feature is off",
    otherwise: 'delete the domains with `void domain delete <domain>`',
    projects: 'SELECT project_id FROM domains',
  },
  // The platform keeps the output of a scan for 30 days, and deletes it within a day after that.
  securityAudits: {
    what: "scans that haven't ended, or files of earlier ones",
    problem: "doesn't end or delete them while the feature is off",
    otherwise:
      'wait: the platform ends queued scans after 24 hours and deletes the files after 30 days',
    projects: `SELECT project_id FROM security_scans
      WHERE status IN ('pending_input', 'queued', 'running') OR input_r2_key IS NOT NULL
        OR (status <> 'skipped' AND finished_at > now() - interval '31 days')`,
  },
  // The same deployments as the platform's hourly cleanup of Sandbox controllers.
  sandbox: {
    what: 'sandbox containers or snapshots',
    problem: "doesn't delete them while the feature is off",
    otherwise: DELETE_PROJECTS,
    projects: `SELECT project_id FROM sandbox_snapshots
      UNION SELECT project_id FROM deployments
      WHERE status IN ('live', 'failed', 'canceled')
        AND manifest::jsonb #>> '{sandbox,runtime,protocol}' IN ('1', '2')
        AND coalesce(manifest::jsonb #>> '{sandbox,runtime,cleanupComplete}', 'false') <> 'true'`,
  },
};

/**
 * A runtime with feature settings still manages what a feature left when it was turned off, and
 * doesn't let a project go back to a version that uses it. An older one does neither.
 */
async function findStateOfFeaturesThatAreOff(
  client: QueryConnection,
  target: PlatformRollbackTarget,
): Promise<Array<string>> {
  const { rows } = await client.query<{ lifecycle_manifest: unknown }>(
    'SELECT lifecycle_manifest FROM __void_platform_installation',
  );
  const record = parsePlatformInstallationManifest(rows[0].lifecycle_manifest);
  // A platform that never had feature settings doesn't lose them, and can lack the tables below.
  const installedVersion = parseVersion(record.platformVersion);
  if (
    record.featureSettings !== 1 &&
    installedVersion &&
    compareVersions(installedVersion, LAST_VERSION_WITHOUT_FEATURE_SETTINGS) <= 0
  ) {
    return [];
  }
  const { capabilities } = record.deployment;
  // A disabled platform cleans up nothing, and its API rejects the commands below.
  const enableFirst =
    record.desiredState === 'disabled'
      ? `The platform is disabled, so run \`void platform enable ${record.id}\` first. `
      : '';
  const reasons: Array<string> = [];
  for (const name of PLATFORM_SWITCH_FEATURES) {
    const { title, plural, runtime, whenOff, deployBinding } = PLATFORM_FEATURES[name];
    // A runtime that doesn't know the feature can't have it on. `findProjectResources` checks what
    // such a runtime can't delete.
    if (capabilities[name] || (runtime && !target[runtime.protocol])) {
      continue;
    }
    let left: PlatformFeatureLeftover;
    let projects: string;
    if (whenOff?.applies === 'next-deploy') {
      left = VERSIONS_LEFT;
      projects = `SELECT project_id FROM deployments
        WHERE retained AND manifest::jsonb -> 'bindings' ? '${deployBinding}'`;
    } else if (FEATURE_LEFTOVERS[name]) {
      ({ projects, ...left } = FEATURE_LEFTOVERS[name]);
    } else {
      continue;
    }
    const found = await client.query<{ slug: string }>(
      `SELECT slug FROM projects WHERE id IN (${projects}) ORDER BY slug`,
    );
    if (found.rows.length > 0) {
      reasons.push(
        [
          `${title} ${plural ? 'are' : 'is'} off, and these projects have ${left.what}:`,
          ...listedProjects(found.rows.map(({ slug }) => slug)),
          `The chosen runtime ${left.problem}. ${enableFirst}Turn ${title} on with \`void platform feature ${platformFeatureSlug(name)} on --connection ${record.id}\`, or ${left.otherwise}. Then try again.`,
        ].join('\n'),
      );
    }
  }
  return reasons;
}

/**
 * Turning a feature off keeps what projects have of it. A runtime without the feature can't delete
 * that with a project, or finish a deletion that already started, so it would stay in the account.
 */
async function findProjectResources(
  client: QueryConnection,
  { feature, resource, title, jobs = [] }: Extract<PlatformRollbackGuard, { resource: string }>,
): Promise<Array<string>> {
  const projects = await client.query<{ slug: string }>(
    `SELECT slug FROM projects WHERE id IN (SELECT project_id FROM resources WHERE type = $1)
     ORDER BY slug`,
    [resource],
  );
  if (projects.rows.length > 0) {
    return [
      [
        `The chosen runtime can't delete ${title}, and these projects have some:`,
        ...listedProjects(projects.rows.map(({ slug }) => slug)),
        `They would stay in the Cloudflare account. Choose a runtime that supports ${PLATFORM_FEATURES[feature].title}, or delete each of these projects first with \`void project delete <name>\`, then try again.`,
      ].join('\n'),
    ];
  }
  // An upgrade can start from a platform that is older than the table.
  const table = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.project_cleanup_jobs') IS NOT NULL AS "present"`,
  );
  if (table.rows[0]?.present !== true) {
    return [];
  }
  const pending = await client.query<{ jobs: number; last_error: string | null }>(
    `SELECT count(*)::int AS jobs, max(last_error) AS last_error FROM project_cleanup_jobs
     WHERE kind = ANY($2::text[]) OR (kind = 'cf-resource' AND payload->>'type' = $1)`,
    [resource, [...jobs]],
  );
  const [{ jobs: count, last_error: lastError }] = pending.rows;
  return count > 0
    ? [
        `The platform is still deleting ${title} that projects no longer use, and the chosen runtime can't finish that. The platform usually does it within minutes. Try again then, with \`--plan\` to only check. If the platform is disabled, run \`void platform enable\` first.${lastError ? ` Last error: ${lastError}` : ''}`,
      ]
    : [];
}

/**
 * A catalog that saves one of `blocking` makes every plan read fail on an older runtime.
 * The catalog omits a limit at its plan's default, so only limits an operator changed
 * block the rollback, and the error names each one with the default that clears it.
 */
async function findSavedPlanLimits(
  client: QueryConnection,
  blocking: ReadonlyArray<keyof PlanLimits>,
): Promise<Array<string>> {
  const result = await client.query<{
    id: string;
    builtin: boolean;
    limits: Record<string, unknown>;
  }>(
    `SELECT plan->>'id' AS id, coalesce(plan->'builtin' = 'true'::jsonb, false) AS builtin,
       plan->'limits' AS limits
     FROM platform_settings, LATERAL jsonb_array_elements(value->'plans') plan
     WHERE key='plans:catalog' AND (plan->'limits') ?| $1::text[]
     ORDER BY plan->>'id'`,
    [blocking],
  );
  if (result.rows.length === 0) {
    return [];
  }
  const plans = result.rows.map((plan) => {
    const defaults = missingPlanLimitDefaults({
      id: plan.id,
      ...(plan.builtin && { builtin: true }),
    });
    const limits = blocking.flatMap((key) =>
      Object.hasOwn(plan.limits, key)
        ? [`${key} is ${String(plan.limits[key])}, default ${defaults[key]}`]
        : [],
    );
    return `${plan.id} (${limits.join('; ')})`;
  });
  return [
    `The rollback runtime cannot read the project, resource, Sandbox snapshot or Images limits saved on these plans: ${plans.join(', ')}. Choose a rollback runtime that supports them, or first set each limit back to its default with \`void platform config plans set <plan-id> --file <file>\`, or reset a built-in plan with \`void platform config plans reset <plan-id>\`.`,
  ];
}
