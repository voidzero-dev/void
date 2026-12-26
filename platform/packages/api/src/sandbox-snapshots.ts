import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { SandboxSnapshot } from 'void/_sandbox-container';
import type { Db } from './db/client.ts';
import type { ApiEnv } from './env.ts';
import { CF_API_BASE, cfFetch, CloudflareApiError } from './provisioning/cloudflare-api.ts';
import type { SandboxControllerIdentity } from './provisioning/sandbox-controller.ts';
import type { SandboxControlResult } from './sandbox-concurrency-counter.ts';
import { sandboxSnapshots } from './schema.ts';

/** Who is asking: the identity a controller's binding props carry. */
export type SandboxSnapshotOwner = Pick<
  SandboxControllerIdentity,
  'projectId' | 'deploymentId' | 'userId'
>;
export type SandboxSnapshotReservation =
  | { ok: true; reservation: string }
  | Extract<SandboxControlResult, { ok: false }>;
/** Whether a project may restore a snapshot, and the image it was taken from. */
export type SandboxSnapshotAuthorization =
  | { ok: true; image: string }
  | Extract<SandboxControlResult, { ok: false }>;
type CloudflareCredentials = Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>;

/** Cloudflare expires a snapshot this long after it's taken or last restored. */
const SNAPSHOT_TTL = sql`interval '30 days'`;
/** A reservation whose snapshot never committed is dropped after this. */
const PENDING_TTL = sql`interval '1 hour'`;
/** How long a refused commit's denial stays readable for the controller's retry. */
const DENIAL_TTL = sql`interval '1 hour'`;
const SWEEP_BATCH = 25;

/** Bounds a snapshot a controller reports, whose id comes from Cloudflare. */
export function isSandboxSnapshot(value: unknown): value is SandboxSnapshot {
  const handle = value as Partial<SandboxSnapshot> | null;
  return (
    !!handle &&
    typeof handle.id === 'string' &&
    handle.id.length > 0 &&
    handle.id.length <= 128 &&
    typeof handle.size === 'number' &&
    Number.isSafeInteger(handle.size) &&
    handle.size >= 0 &&
    (handle.name === undefined || (typeof handle.name === 'string' && handle.name.length <= 128))
  );
}

/**
 * Deletes a snapshot through the REST API. Resolves `false` while Cloudflare
 * can't delete it yet (in use, or it has children), so a later sweep retries.
 */
async function deleteCloudflareSnapshot(env: CloudflareCredentials, id: string): Promise<boolean> {
  try {
    await cfFetch(
      `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/containers/snapshots/${encodeURIComponent(id)}`,
      env.CF_API_TOKEN,
      { method: 'DELETE' },
    );
    return true;
  } catch (error) {
    // A 202 may answer with an empty body, which isn't an envelope.
    if (error instanceof CloudflareApiError && (error.status < 300 || error.status === 404)) {
      return true;
    }
    if (error instanceof CloudflareApiError && error.status === 409) {
      return false;
    }
    throw error;
  }
}

/** Serializes a project's reservations and commits so its quotas can't be raced past. */
async function lockProjectSnapshots(tx: Pick<Db, 'execute'>, projectId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${'sandbox-snapshots:' + projectId}))`,
  );
}

/** Leaves out the snapshot a new one replaces, which committing the new one deletes. */
function excludeReplaced(replaces: string | undefined) {
  return replaces === undefined
    ? undefined
    : sql`${sandboxSnapshots.snapshot_id} IS DISTINCT FROM ${replaces}`;
}

/**
 * Reserves a record within the project's quota (0 means unlimited). The
 * snapshot `replaces` names doesn't count: committing the new one deletes it.
 */
export async function reserveSandboxSnapshot(
  db: Db,
  owner: SandboxSnapshotOwner,
  image: string,
  maxSnapshots: number,
  replaces?: string,
): Promise<SandboxSnapshotReservation> {
  return db.transaction(async (tx) => {
    await lockProjectSnapshots(tx, owner.projectId);
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(sandboxSnapshots)
      .where(
        and(
          eq(sandboxSnapshots.project_id, owner.projectId),
          inArray(sandboxSnapshots.state, ['pending', 'ready']),
          excludeReplaced(replaces),
        ),
      );
    if (maxSnapshots !== 0 && count >= maxSnapshots) {
      return { ok: false, reason: 'snapshots' } as const;
    }
    const reservation = crypto.randomUUID();
    await tx.insert(sandboxSnapshots).values({
      id: reservation,
      project_id: owner.projectId,
      deployment_id: owner.deploymentId,
      user_id: owner.userId,
      image,
      state: 'pending',
    });
    return { ok: true, reservation } as const;
  });
}

/**
 * Records a taken snapshot within the project's storage quota, or drops the
 * reservation when `snapshot` is null. A snapshot over the quota is deleted.
 * The snapshot `replaces` names doesn't count toward the quota, and is marked
 * for deletion in the same transaction that records the new one.
 *
 * Committing the same snapshot again returns the first commit's outcome, so
 * a controller whose commit timed out after the platform recorded it can
 * retry and still learn it succeeded.
 */
export async function commitSandboxSnapshot(
  db: Db,
  env: CloudflareCredentials,
  owner: SandboxSnapshotOwner,
  reservation: string,
  snapshot: SandboxSnapshot | null,
  maxBytes: number,
  replaces?: string,
): Promise<SandboxControlResult> {
  const ours = and(
    eq(sandboxSnapshots.id, reservation),
    eq(sandboxSnapshots.project_id, owner.projectId),
    eq(sandboxSnapshots.deployment_id, owner.deploymentId),
  );
  const reserved = and(ours, eq(sandboxSnapshots.state, 'pending'));
  if (snapshot === null) {
    await db.delete(sandboxSnapshots).where(reserved);
    return { ok: true };
  }
  const { row, overQuota } = await db.transaction(async (tx) => {
    await lockProjectSnapshots(tx, owner.projectId);
    const [{ total }] = await tx
      .select({ total: sql<number>`coalesce(sum(${sandboxSnapshots.size}), 0)::bigint` })
      .from(sandboxSnapshots)
      .where(
        and(
          eq(sandboxSnapshots.project_id, owner.projectId),
          eq(sandboxSnapshots.state, 'ready'),
          excludeReplaced(replaces),
        ),
      );
    const overQuota = maxBytes !== 0 && Number(total) + snapshot.size > maxBytes;
    const [row] = await tx
      .update(sandboxSnapshots)
      .set({
        snapshot_id: snapshot.id,
        name: snapshot.name ?? null,
        size: snapshot.size,
        // Over the quota, the row stays to delete the snapshot on a later sweep.
        state: overQuota ? 'deleting' : 'ready',
        expires_at: sql`now() + ${SNAPSHOT_TTL}`,
      })
      .where(reserved)
      .returning({ id: sandboxSnapshots.id });
    if (row && !overQuota && replaces !== undefined && replaces !== snapshot.id) {
      await tx
        .update(sandboxSnapshots)
        .set({ state: 'deleting' })
        .where(
          and(
            eq(sandboxSnapshots.project_id, owner.projectId),
            eq(sandboxSnapshots.snapshot_id, replaces),
            eq(sandboxSnapshots.state, 'ready'),
          ),
        );
    }
    return { row, overQuota };
  });
  if (!row) {
    // A retry of a commit that already landed.
    const [committed] = await db
      .select({ state: sandboxSnapshots.state })
      .from(sandboxSnapshots)
      .where(and(ours, eq(sandboxSnapshots.snapshot_id, snapshot.id)))
      .limit(1);
    if (committed?.state === 'ready') {
      return { ok: true };
    }
    return { ok: false, reason: committed?.state === 'deleting' ? 'snapshots' : 'unavailable' };
  }
  if (!overQuota) {
    return { ok: true };
  }
  // The row stays `deleting`, which counts toward neither limit, so a commit
  // retried after a lost reply still answers `snapshots`. Once Cloudflare
  // confirms the delete, the row only has to outlast that retry: the sweep
  // drops it on expiry without another delete. Otherwise the sweep retries.
  if (await deleteCloudflareSnapshot(env, snapshot.id).catch(() => false)) {
    await db
      .update(sandboxSnapshots)
      .set({ expires_at: sql`now() + ${DENIAL_TTL}` })
      .where(eq(sandboxSnapshots.id, row.id));
  }
  return { ok: false, reason: 'snapshots' };
}

/** Allows restoring this project's ready snapshot, and renews its expiry. */
export async function authorizeSandboxSnapshot(
  db: Db,
  owner: SandboxSnapshotOwner,
  id: string,
): Promise<SandboxSnapshotAuthorization> {
  const [row] = await db
    .update(sandboxSnapshots)
    .set({ expires_at: sql`now() + ${SNAPSHOT_TTL}` })
    .where(
      and(
        eq(sandboxSnapshots.snapshot_id, id),
        eq(sandboxSnapshots.project_id, owner.projectId),
        eq(sandboxSnapshots.state, 'ready'),
        sql`${sandboxSnapshots.expires_at} > now()`,
      ),
    )
    .returning({ image: sandboxSnapshots.image });
  return row ? { ok: true, image: row.image } : { ok: false, reason: 'snapshot_unavailable' };
}

/** Deletes this project's snapshot. A delete Cloudflare can't finish yet is retried by the sweep. */
export async function deleteSandboxSnapshot(
  db: Db,
  env: CloudflareCredentials,
  owner: SandboxSnapshotOwner,
  id: string,
): Promise<SandboxControlResult> {
  const [row] = await db
    .update(sandboxSnapshots)
    .set({ state: 'deleting' })
    .where(
      and(
        eq(sandboxSnapshots.snapshot_id, id),
        eq(sandboxSnapshots.project_id, owner.projectId),
        inArray(sandboxSnapshots.state, ['ready', 'deleting']),
      ),
    )
    .returning({ id: sandboxSnapshots.id });
  if (!row) {
    return { ok: false, reason: 'snapshot_unavailable' };
  }
  // The row is `deleting` and can't be restored. Any delete Cloudflare doesn't
  // finish now is the sweep's to retry; its errors are the platform's, not the app's.
  const deleted = await deleteCloudflareSnapshot(env, id).catch((error: unknown) => {
    console.error('Sandbox snapshot delete failed; the sweep retries it', { id, error });
    return false;
  });
  if (deleted) {
    await db.delete(sandboxSnapshots).where(eq(sandboxSnapshots.id, row.id));
  }
  return { ok: true };
}

/** Project deletion: the sweep deletes every snapshot the project still has. */
export async function deleteProjectSandboxSnapshots(db: Db, projectId: string): Promise<void> {
  await db
    .update(sandboxSnapshots)
    .set({ state: 'deleting' })
    .where(eq(sandboxSnapshots.project_id, projectId));
}

/**
 * Scheduled: drops reservations that never committed and records of expired
 * snapshots, and retries deletes. Anything this misses expires within 30 days
 * of its last restore.
 */
export async function sweepSandboxSnapshots(db: Db, env: CloudflareCredentials): Promise<void> {
  await db.delete(sandboxSnapshots).where(
    sql`(${sandboxSnapshots.state} = 'pending' AND ${sandboxSnapshots.created_at} < now() - ${PENDING_TTL})
        OR (${sandboxSnapshots.state} = 'ready' AND ${sandboxSnapshots.expires_at} < now())`,
  );
  const deleting = await db
    .select({ id: sandboxSnapshots.id, snapshotId: sandboxSnapshots.snapshot_id })
    .from(sandboxSnapshots)
    // A row that expires within the denial window needs no delete: either
    // Cloudflare confirmed it, or it expires there too. A reservation that
    // project deletion marked has no expiry and no snapshot yet.
    .where(
      and(
        eq(sandboxSnapshots.state, 'deleting'),
        sql`(${sandboxSnapshots.expires_at} IS NULL OR ${sandboxSnapshots.expires_at} > now() + ${DENIAL_TTL})`,
      ),
    )
    .orderBy(asc(sandboxSnapshots.created_at))
    .limit(SWEEP_BATCH);
  for (const row of deleting) {
    try {
      if (!row.snapshotId || (await deleteCloudflareSnapshot(env, row.snapshotId))) {
        await db.delete(sandboxSnapshots).where(eq(sandboxSnapshots.id, row.id));
      }
    } catch (error) {
      console.error('Sandbox snapshot delete failed', { id: row.id, error });
    }
  }
  // Expired records whose delete never finished can go: Cloudflare has removed them.
  await db
    .delete(sandboxSnapshots)
    .where(
      and(eq(sandboxSnapshots.state, 'deleting'), lt(sandboxSnapshots.expires_at, sql`now()`)),
    );
}
