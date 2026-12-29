import { and, asc, eq, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { apiError, apiErrorSentence } from '../api-error.ts';
import { createDeployment, getActiveDeployment } from '../db.ts';
import type { Db } from '../db.ts';
import { deployments } from '../schema.ts';
import type { Deployment } from '../types.ts';
import { AmbiguousMigrationNamesError } from './database-migrations.ts';
import { reconcileRestoredMigrations, RestoredDatabaseUnreadableError } from './time-travel.ts';
import type { CloudflareCredentials } from './time-travel.ts';

/** Longer than Cloudflare's answer and the corrections after it can take. */
const RESTORE_LEASE_MS = 10 * 60 * 1000;

/**
 * A restore takes minutes, longer than a transaction can hold the project lock. It holds a
 * rollback lease instead, which every deploy, rollback and deletion already waits for. A rollback
 * can't take this one over, because it names no target deployment.
 */
type DatabaseRestoreLease = Readonly<{
  version: 1;
  targetDeploymentId: null;
  /** `unconfirmed` once Cloudflare's answer was lost: the restore may still be running. */
  state: 'restoring' | 'unconfirmed';
  /** The Cloudflare ID of the D1 database. */
  databaseId: string;
  /** In milliseconds. From then on nothing runs, and only the records need correcting. */
  expiresAt: number;
}>;

type HeldDatabaseRestore = Readonly<{ id: string; lease: DatabaseRestoreLease }>;

function readRestoreLease(deployment: Deployment): DatabaseRestoreLease | undefined {
  if (deployment.source !== 'rollback-lease' || !deployment.manifest) {
    return undefined;
  }
  const lease = JSON.parse(deployment.manifest) as DatabaseRestoreLease | { state: string };
  return 'databaseId' in lease ? lease : undefined;
}

async function heldRestore(tx: Db, projectId: string): Promise<HeldDatabaseRestore | undefined> {
  const active = await getActiveDeployment(tx, projectId);
  const lease = active ? readRestoreLease(active) : undefined;
  return active && lease ? { id: active.id, lease } : undefined;
}

function restoreLease(
  state: DatabaseRestoreLease['state'],
  databaseId: string,
  expiresAt: number,
): string {
  const lease: DatabaseRestoreLease = {
    version: 1,
    targetDeploymentId: null,
    state,
    databaseId,
    expiresAt,
  };
  return JSON.stringify(lease);
}

/** The lease a restore holds. */
export type StartedDatabaseRestore = Readonly<{
  id: string;
  databaseId: string;
  /**
   * Set when an earlier restore left the records uncorrected, and may have finished: until when it
   * can still be running.
   */
  earlierExpiresAt?: number;
}>;

/**
 * Keep deploys out of the project, or take over the lease of a restore that stopped or that
 * Cloudflare didn't confirm. Returns undefined while another deploy, rollback or restore runs.
 * Call it under the project lock.
 */
export async function startDatabaseRestore(
  tx: Db,
  projectId: string,
  databaseId: string,
): Promise<StartedDatabaseRestore | undefined> {
  const held = await heldRestore(tx, projectId);
  if (held) {
    if (held.lease.state === 'restoring' && Date.now() < held.lease.expiresAt) {
      return undefined;
    }
    await tx
      .update(deployments)
      .set({
        manifest: restoreLease('restoring', databaseId, Date.now() + RESTORE_LEASE_MS),
        updated_at: sql`now()`,
      })
      .where(eq(deployments.id, held.id));
    return { id: held.id, databaseId, earlierExpiresAt: held.lease.expiresAt };
  }
  if (await getActiveDeployment(tx, projectId)) {
    return undefined;
  }
  const lease = restoreLease('restoring', databaseId, Date.now() + RESTORE_LEASE_MS);
  return {
    id: (await createDeployment(tx, projectId, lease, 'rollback-lease')).id,
    databaseId,
  };
}

/**
 * Leave the lease for `settleDatabaseRestore`, which corrects the records later. Deploys wait
 * until `expiresAt`: by default until an unconfirmed restore can't be running anymore.
 */
export async function leaveDatabaseRestore(
  tx: Db,
  { id, databaseId }: StartedDatabaseRestore,
  expiresAt = Date.now() + RESTORE_LEASE_MS,
): Promise<void> {
  await tx
    .update(deployments)
    .set({
      manifest: restoreLease('unconfirmed', databaseId, expiresAt),
      updated_at: sql`now()`,
    })
    .where(eq(deployments.id, id));
}

/** Put back what `startDatabaseRestore` found, after a restore that changed nothing. */
export async function cancelDatabaseRestore(
  tx: Db,
  restore: StartedDatabaseRestore,
): Promise<void> {
  // The earlier restore may still be running, whatever happened to this one.
  await (restore.earlierExpiresAt === undefined
    ? tx.delete(deployments).where(eq(deployments.id, restore.id))
    : leaveDatabaseRestore(tx, restore, restore.earlierExpiresAt));
}

/**
 * Correct the records after a restore and let deploys go on. Pass `bookmark` only when Cloudflare
 * confirmed that the database went back to it. Returns the applied migrations.
 */
export async function finishDatabaseRestore(
  tx: Db,
  env: CloudflareCredentials,
  projectId: string,
  { id, databaseId }: Pick<StartedDatabaseRestore, 'id' | 'databaseId'>,
  bookmark?: string,
): Promise<ReadonlyArray<string>> {
  const applied = await reconcileRestoredMigrations(tx, env, projectId, databaseId, bookmark);
  await tx.delete(deployments).where(eq(deployments.id, id));
  return applied;
}

/** Whether `deployment` is the lease of a restore. */
export function isDatabaseRestore(deployment: Deployment): boolean {
  return readRestoreLease(deployment) !== undefined;
}

/** Whether `deployment` is the lease of a restore that stopped, so nobody has to wait for it. */
export function isStoppedDatabaseRestore(deployment: Deployment): boolean {
  const lease = readRestoreLease(deployment);
  return lease !== undefined && Date.now() >= lease.expiresAt;
}

/**
 * Why nothing may run after a restore: it still runs, the restored database can't be read, or its
 * migrations could have two names.
 */
export type UnsettledDatabaseRestore =
  | Readonly<{ reason: 'running' }>
  | Readonly<{ reason: 'unreadable' | 'ambiguous'; detail: string }>;

/**
 * Finish what a restore that stopped left behind: correct the platform's records and the renamed
 * migrations, so that nothing runs a migration a second time. Returns what stands in the way, if
 * anything. Call it under the project lock.
 */
export async function settleDatabaseRestore(
  tx: Db,
  env: CloudflareCredentials,
  projectId: string,
): Promise<UnsettledDatabaseRestore | undefined> {
  const held = await heldRestore(tx, projectId);
  if (!held) {
    return undefined;
  }
  if (Date.now() < held.lease.expiresAt) {
    return { reason: 'running' };
  }
  try {
    await finishDatabaseRestore(tx, env, projectId, {
      id: held.id,
      databaseId: held.lease.databaseId,
    });
    return undefined;
  } catch (error) {
    if (error instanceof RestoredDatabaseUnreadableError) {
      return { reason: 'unreadable', detail: error.message };
    }
    if (error instanceof AmbiguousMigrationNamesError) {
      return { reason: 'ambiguous', detail: error.message };
    }
    throw error;
  }
}

/**
 * The answer to a request that has to wait for a restore. It names no `deployment`: the CLI offers
 * to cancel that one, and a restore can't be canceled.
 */
export function databaseRestoreUnsettled(context: Context, unsettled: UnsettledDatabaseRestore) {
  if (unsettled.reason === 'running') {
    return apiError(
      context,
      409,
      'deployment_in_progress',
      "This project's database is being restored. Try again when the restore ends, usually within 10 minutes.",
      { ok: false },
    );
  }
  if (unsettled.reason === 'ambiguous') {
    return apiError(context, 409, 'restored_migrations_ambiguous', unsettled.detail, { ok: false });
  }
  return apiError(
    context,
    502,
    'restored_database_unreadable',
    `After a restore, Void could not read which migrations the database has. Try again. Cloudflare: ${apiErrorSentence(unsettled.detail)}`,
    { ok: false },
  );
}

/** Finish the restores that stopped in projects that nobody deployed since. */
export async function settleStoppedDatabaseRestores(
  db: Db,
  env: CloudflareCredentials,
): Promise<void> {
  const stopped = await db
    .select({ id: deployments.id, projectId: deployments.project_id })
    .from(deployments)
    .where(
      and(
        eq(deployments.source, 'rollback-lease'),
        sql`(${deployments.manifest}::jsonb ->> 'expiresAt')::bigint <= ${Date.now()}`,
      ),
    )
    .orderBy(asc(deployments.updated_at))
    .limit(20);
  for (const { id, projectId } of stopped) {
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const unsettled = await settleDatabaseRestore(tx, env, projectId);
        if (unsettled && unsettled.reason !== 'running') {
          throw new Error(unsettled.detail);
        }
      })
      .catch(async (error: unknown) => {
        console.error(`[scheduled] could not finish the restore of project ${projectId}:`, error);
        // Go to the end of the line, so that databases that can't be read don't hold up the rest.
        await db
          .update(deployments)
          .set({ updated_at: sql`now()` })
          .where(eq(deployments.id, id));
      });
  }
}
