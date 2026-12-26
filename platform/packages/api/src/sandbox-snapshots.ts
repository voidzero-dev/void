import { DEFAULT_SANDBOX_INSTANCE_TYPE, sandboxSize } from '@void/deploy-core';
import type { SandboxInstanceType } from '@void/deploy-core';
import { and, asc, desc, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { SandboxSnapshot } from 'void/_sandbox-container';
import type { Db } from './db/client.ts';
import type { ApiEnv } from './env.ts';
import { CF_API_BASE, cfFetch, CloudflareApiError } from './provisioning/cloudflare-api.ts';
import type { SandboxControllerIdentity } from './provisioning/sandbox-controller.ts';
import type { SandboxControlResult } from './sandbox-concurrency-counter.ts';
import { deployments, projects, sandboxSnapshots } from './schema.ts';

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
/** Cloudflare's API, and the counters that know which sandboxes run. */
type SandboxSnapshotEnv = Pick<
  ApiEnv['Bindings'],
  'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'SANDBOX_CONCURRENCY_COUNTER'
>;

/** Cloudflare expires a snapshot this long after it's taken or last restored. */
const SNAPSHOT_TTL = sql`interval '30 days'`;
/** A reservation whose snapshot never committed is dropped after this. */
const PENDING_TTL = sql`interval '1 hour'`;
/** How long a refused commit's denial stays readable for the controller's retry. */
const DENIAL_TTL = sql`interval '1 hour'`;
/** How long a restored snapshot is kept for its container to come up. */
const START_GRACE = sql`interval '10 minutes'`;
/** How long a delete that couldn't finish waits, a little less than the time between two sweeps. */
const DELETE_RETRY = sql`interval '50 minutes'`;
/** The most API calls a sweep makes for deletes, and for parents. */
const SWEEP_BATCH = 25;
const MB = 1_000_000;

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

const cloudflareSnapshotUrl = (env: SandboxSnapshotEnv, id: string) =>
  `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/containers/snapshots/${encodeURIComponent(id)}`;

/**
 * Deletes a snapshot through the REST API. Resolves `false` while Cloudflare
 * can't delete it yet (in use, or it has children), so a later sweep retries.
 */
async function deleteCloudflareSnapshot(env: SandboxSnapshotEnv, id: string): Promise<boolean> {
  try {
    await cfFetch(cloudflareSnapshotUrl(env, id), env.CF_API_TOKEN, { method: 'DELETE' });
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

/** What a snapshot is built on, and the disk it's taken on. */
export type SandboxSnapshotOrigin = {
  /** The snapshot its container started from, or null for an image. Unknown for older runs. */
  parent?: string | null | undefined;
  diskMb?: number | undefined;
};

/** Another snapshot is built on this one, so Cloudflare can't delete it yet. */
const hasChild = sql`EXISTS (
  SELECT 1 FROM sandbox_snapshots child
  WHERE child.parent_snapshot_id = ${sandboxSnapshots.snapshot_id}
)`;

type CountedSandboxSnapshot = Pick<
  typeof sandboxSnapshots.$inferSelect,
  'snapshot_id' | 'parent_snapshot_id' | 'size' | 'disk_mb' | 'state' | 'replaced'
>;

/**
 * What a project's copies count toward its storage limit. Cloudflare stores
 * and reports only what changed since the copy before, so each copy in use
 * counts with everything it's built on, and what several share counts once. It
 * never counts for more than the disk it was taken on, because its files can't
 * be larger: the rest is history that the app can't change.
 *
 * Takes the project's rows, oldest first.
 */
export function countedSandboxSnapshotBytes(rows: ReadonlyArray<CountedSandboxSnapshot>): number {
  const byId = new Map(rows.map((row) => [row.snapshot_id, row]));
  const counted = new Set<CountedSandboxSnapshot>();
  let total = 0;
  for (const copy of rows) {
    if (copy.state !== 'ready' || copy.replaced) {
      continue;
    }
    let bytes = 0;
    let layer: CountedSandboxSnapshot | undefined = copy;
    while (layer && !counted.has(layer)) {
      counted.add(layer);
      bytes += layer.size ?? 0;
      layer = layer.parent_snapshot_id === null ? undefined : byId.get(layer.parent_snapshot_id);
    }
    total += copy.disk_mb === null ? bytes : Math.min(bytes, copy.disk_mb * MB);
  }
  return total;
}

async function projectSandboxSnapshots(
  db: Pick<Db, 'select'>,
  projectId: string,
): Promise<Array<CountedSandboxSnapshot>> {
  return db
    .select({
      snapshot_id: sandboxSnapshots.snapshot_id,
      parent_snapshot_id: sandboxSnapshots.parent_snapshot_id,
      size: sandboxSnapshots.size,
      disk_mb: sandboxSnapshots.disk_mb,
      state: sandboxSnapshots.state,
      replaced: sandboxSnapshots.replaced,
    })
    .from(sandboxSnapshots)
    .where(and(eq(sandboxSnapshots.project_id, projectId), isNotNull(sandboxSnapshots.snapshot_id)))
    .orderBy(asc(sandboxSnapshots.created_at), asc(sandboxSnapshots.id));
}

const overLimit = (limit: string) =>
  ({
    ok: false,
    reason: 'snapshots',
    message: `This project ${limit}. To free space, delete snapshots with deleteSandboxSnapshot(), or destroy() Sandboxes whose saved files you don't need.`,
  }) as const;
const gigabytes = (bytes: number) => Number((bytes / 1_000_000_000).toFixed(2));
const overStorage = (used: number, max: number) =>
  overLimit(
    `uses ${gigabytes(used)} GB of the ${gigabytes(max)} GB its plan allows for Sandbox snapshots, and this one doesn't fit`,
  );

/**
 * Reserves a record within the project's quota (0 means unlimited). The
 * snapshot `replaces` names doesn't count: recording the new one replaces it.
 * From here on, Cloudflare's copy that this one is built on isn't deleted.
 */
export async function reserveSandboxSnapshot(
  db: Db,
  owner: SandboxSnapshotOwner,
  image: string,
  maxSnapshots: number,
  replaces?: string,
  { parent, diskMb }: SandboxSnapshotOrigin = {},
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
          eq(sandboxSnapshots.replaced, false),
          replaces === undefined
            ? undefined
            : sql`${sandboxSnapshots.snapshot_id} IS DISTINCT FROM ${replaces}`,
        ),
      );
    if (maxSnapshots !== 0 && count >= maxSnapshots) {
      return overLimit(`has ${count} of the ${maxSnapshots} Sandbox snapshots its plan allows`);
    }
    const reservation = crypto.randomUUID();
    await tx.insert(sandboxSnapshots).values({
      id: reservation,
      project_id: owner.projectId,
      deployment_id: owner.deploymentId,
      user_id: owner.userId,
      image,
      parent_snapshot_id: parent ?? null,
      parent_known: parent !== undefined,
      disk_mb: diskMb ?? null,
      state: 'pending',
    });
    return { ok: true, reservation } as const;
  });
}

/**
 * Records a taken snapshot within the project's storage quota, or drops the
 * reservation when `snapshot` is null. A snapshot over the quota is deleted.
 * The snapshot `replaces` names stops counting with it, but can still be
 * restored. The controller deletes it once it has saved the new one's id, so a
 * lost answer never leaves the sandbox without a copy.
 *
 * Committing the same snapshot again returns the first commit's outcome, so
 * a controller whose commit timed out after the platform recorded it can
 * retry and still learn it succeeded.
 */
export async function commitSandboxSnapshot(
  db: Db,
  env: SandboxSnapshotEnv,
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
  const replaced =
    replaces === undefined || replaces === snapshot.id
      ? undefined
      : and(
          eq(sandboxSnapshots.project_id, owner.projectId),
          eq(sandboxSnapshots.snapshot_id, replaces),
          eq(sandboxSnapshots.state, 'ready'),
        );
  const recorded = await db.transaction(async (tx) => {
    await lockProjectSnapshots(tx, owner.projectId);
    const [row] = await tx
      .select({
        parent_snapshot_id: sandboxSnapshots.parent_snapshot_id,
        disk_mb: sandboxSnapshots.disk_mb,
      })
      .from(sandboxSnapshots)
      .where(reserved)
      .limit(1);
    if (!row) {
      return null;
    }
    const others = (await projectSandboxSnapshots(tx, owner.projectId)).map((other) =>
      other.snapshot_id === replaces ? { ...other, replaced: true } : other,
    );
    const used = countedSandboxSnapshotBytes(others);
    const total = countedSandboxSnapshotBytes([
      ...others,
      { ...row, snapshot_id: snapshot.id, size: snapshot.size, state: 'ready', replaced: false },
    ]);
    const refusal = maxBytes !== 0 && total > maxBytes ? overStorage(used, maxBytes) : null;
    await tx
      .update(sandboxSnapshots)
      .set({
        snapshot_id: snapshot.id,
        name: snapshot.name ?? null,
        size: snapshot.size,
        // Over the quota, the row stays to delete the snapshot on a later sweep.
        state: refusal ? 'deleting' : 'ready',
        expires_at: sql`now() + ${SNAPSHOT_TTL}`,
      })
      .where(reserved);
    if (!refusal && replaced) {
      await tx.update(sandboxSnapshots).set({ replaced: true }).where(replaced);
    }
    return { refusal };
  });
  if (!recorded) {
    // A retry of a commit that already landed.
    const [committed] = await db
      .select({ state: sandboxSnapshots.state })
      .from(sandboxSnapshots)
      .where(and(ours, eq(sandboxSnapshots.snapshot_id, snapshot.id)))
      .limit(1);
    if (committed?.state === 'deleting') {
      // The limit it was refused by can have changed since, so this names no numbers.
      return overLimit("didn't have enough storage left in its plan for this Sandbox snapshot");
    }
    return committed ? { ok: true } : { ok: false, reason: 'unavailable' };
  }
  if (!recorded.refusal) {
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
      .where(eq(sandboxSnapshots.id, reservation));
  }
  return recorded.refusal;
}

/**
 * Allows restoring this project's snapshot, only of `image` if given, says which
 * image it has, and renews its expiry with that of everything it's built on.
 * Cloudflare doesn't document whether a restore renews those too, but it can't
 * drop them while this one is kept. The run that starts from it reports that only once it's up, so until
 * then nothing deletes the snapshot.
 */
export async function authorizeSandboxSnapshot(
  db: Db,
  owner: SandboxSnapshotOwner,
  id: string,
  image?: string,
): Promise<SandboxSnapshotAuthorization> {
  const [row] = await db
    .update(sandboxSnapshots)
    .set({
      replaced: false,
      expires_at: sql`now() + ${SNAPSHOT_TTL}`,
      delete_after: sql`now() + ${START_GRACE}`,
    })
    .where(
      and(
        eq(sandboxSnapshots.snapshot_id, id),
        eq(sandboxSnapshots.project_id, owner.projectId),
        eq(sandboxSnapshots.state, 'ready'),
        image === undefined ? undefined : eq(sandboxSnapshots.image, image),
        sql`${sandboxSnapshots.expires_at} > now()`,
      ),
    )
    .returning({ image: sandboxSnapshots.image, parent: sandboxSnapshots.parent_snapshot_id });
  if (!row) {
    return { ok: false, reason: 'snapshot_unavailable' };
  }
  if (row.parent !== null) {
    await db.execute(sql`
      WITH RECURSIVE chain AS (
        SELECT snapshot_id, parent_snapshot_id FROM sandbox_snapshots
        WHERE snapshot_id = ${row.parent} AND project_id = ${owner.projectId}
        UNION
        SELECT parent.snapshot_id, parent.parent_snapshot_id FROM sandbox_snapshots parent
        JOIN chain ON parent.snapshot_id = chain.parent_snapshot_id
        WHERE parent.project_id = ${owner.projectId}
      )
      UPDATE sandbox_snapshots SET expires_at = now() + ${SNAPSHOT_TTL}
      FROM chain WHERE sandbox_snapshots.snapshot_id = chain.snapshot_id`);
  }
  return { ok: true, image: row.image };
}

/**
 * Deletes this project's snapshot. It can't be restored from here on. One that
 * another is built on, or that a running sandbox started from, stays at
 * Cloudflare until the sweep can delete it: without it, that sandbox couldn't
 * be saved anymore.
 */
export async function deleteSandboxSnapshot(
  db: Db,
  env: SandboxSnapshotEnv,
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
  const [deletable] = await deletableSandboxSnapshots(db, 1, eq(sandboxSnapshots.id, row.id));
  if (deletable) {
    await finishSandboxSnapshotDelete(db, env, deletable, sandboxSnapshotsInUse(env));
  }
  return { ok: true };
}

type DeletableSandboxSnapshot = {
  id: string;
  snapshotId: string | null;
  /** Whose runs can use it. Null once its project is gone, along with its runs. */
  userId: string | null;
};

/**
 * Snapshots Cloudflare may be asked to delete now, newest first, so a chain goes
 * from its end. Ones that had to wait before come after those never tried, so
 * they can't keep the others from their turn.
 */
async function deletableSandboxSnapshots(
  db: Db,
  limit: number,
  only?: SQL,
): Promise<Array<DeletableSandboxSnapshot>> {
  return (
    db
      .select({
        id: sandboxSnapshots.id,
        snapshotId: sandboxSnapshots.snapshot_id,
        userId: projects.user_id,
      })
      .from(sandboxSnapshots)
      .leftJoin(projects, eq(projects.id, sandboxSnapshots.project_id))
      // A row that expires within the denial window needs no delete: either
      // Cloudflare confirmed it, or it expires there too. A reservation that
      // project deletion marked has no expiry and no snapshot yet.
      .where(
        and(
          eq(sandboxSnapshots.state, 'deleting'),
          sql`(${sandboxSnapshots.expires_at} IS NULL OR ${sandboxSnapshots.expires_at} > now() + ${DENIAL_TTL})`,
          sql`(${sandboxSnapshots.delete_after} IS NULL OR ${sandboxSnapshots.delete_after} <= now())`,
          sql`NOT ${hasChild}`,
          only,
        ),
      )
      .orderBy(
        sql`${sandboxSnapshots.delete_after} ASC NULLS FIRST`,
        desc(sandboxSnapshots.created_at),
      )
      .limit(limit)
  );
}

/** Asks each account's run counter once which snapshots its running sandboxes started from. */
function sandboxSnapshotsInUse(env: SandboxSnapshotEnv): (userId: string) => Promise<Set<string>> {
  const accounts = new Map<string, Promise<Set<string>>>();
  return async (userId) => {
    const known = accounts.get(userId);
    if (known) {
      return known;
    }
    const counters = env.SANDBOX_CONCURRENCY_COUNTER;
    const used = counters
      .get(counters.idFromName(`account:${userId}`))
      .snapshotsInUse()
      .then((ids) => new Set(ids));
    accounts.set(userId, used);
    return used;
  };
}

/**
 * Deletes one at Cloudflare and drops its row. Whatever keeps it from that is
 * the sweep's to retry, and the platform's problem, not the app's.
 */
async function finishSandboxSnapshotDelete(
  db: Db,
  env: SandboxSnapshotEnv,
  { id, snapshotId, userId }: DeletableSandboxSnapshot,
  inUse: (userId: string) => Promise<Set<string>>,
): Promise<void> {
  let deleted = false;
  try {
    deleted =
      snapshotId === null ||
      (!(userId !== null && (await inUse(userId)).has(snapshotId)) &&
        (await deleteCloudflareSnapshot(env, snapshotId)));
  } catch (error) {
    console.error('Sandbox snapshot delete failed; the sweep retries it', { snapshotId, error });
  }
  await (deleted
    ? db.delete(sandboxSnapshots).where(eq(sandboxSnapshots.id, id))
    : db
        .update(sandboxSnapshots)
        .set({ delete_after: sql`now() + ${DELETE_RETRY}` })
        .where(eq(sandboxSnapshots.id, id)));
}

/** Project deletion: the sweep deletes every snapshot the project still has. */
export async function deleteProjectSandboxSnapshots(db: Db, projectId: string): Promise<void> {
  await db
    .update(sandboxSnapshots)
    .set({ state: 'deleting' })
    .where(eq(sandboxSnapshots.project_id, projectId));
}

/** The disk a deployment's Sandboxes have unless the code picks a size. Null without one. */
function liveSandboxDiskMb(manifest: string | null): number | null {
  const { sandbox } = JSON.parse(manifest ?? '{}') as {
    sandbox?: { instanceType?: SandboxInstanceType };
  };
  return sandbox ? sandboxSize(sandbox.instanceType ?? DEFAULT_SANDBOX_INSTANCE_TYPE).diskMb : null;
}

/**
 * Learns what the snapshots from before parents were stored are built on, and
 * gives them the disk size of their app's live deployment. Those Cloudflare
 * doesn't know anymore aren't built on anything.
 */
async function learnSandboxSnapshotParents(db: Db, env: SandboxSnapshotEnv): Promise<void> {
  const unknown = await db
    .select({
      id: sandboxSnapshots.id,
      // Never null: the condition below leaves out reservations.
      snapshotId: sql<string>`${sandboxSnapshots.snapshot_id}`,
      diskMb: sandboxSnapshots.disk_mb,
      manifest: deployments.manifest,
    })
    .from(sandboxSnapshots)
    .leftJoin(projects, eq(projects.id, sandboxSnapshots.project_id))
    .leftJoin(deployments, eq(deployments.id, projects.active_deployment_id))
    .where(
      and(
        eq(sandboxSnapshots.parent_known, false),
        isNotNull(sandboxSnapshots.snapshot_id),
        // A new snapshot can take a minute to appear.
        sql`${sandboxSnapshots.created_at} < now() - ${PENDING_TTL}`,
      ),
    )
    // At random, so ones Cloudflare keeps failing on can't take every turn.
    .orderBy(sql`random()`)
    .limit(SWEEP_BATCH);
  for (const { id, snapshotId, diskMb, manifest } of unknown) {
    let parent: string | null = null;
    try {
      const snapshot = await cfFetch<{ parent_snapshot_id: string | null }>(
        cloudflareSnapshotUrl(env, snapshotId),
        env.CF_API_TOKEN,
      );
      parent = snapshot.parent_snapshot_id;
    } catch (error) {
      if (!(error instanceof CloudflareApiError && error.status === 404)) {
        console.error('Sandbox snapshot parent lookup failed; a later sweep retries it', {
          snapshotId,
          error,
        });
        continue;
      }
    }
    await db
      .update(sandboxSnapshots)
      .set({
        parent_snapshot_id: parent,
        parent_known: true,
        disk_mb: diskMb ?? liveSandboxDiskMb(manifest),
      })
      .where(eq(sandboxSnapshots.id, id));
  }
}

/**
 * Scheduled: drops reservations that never committed and records of expired
 * snapshots, and retries deletes. A record stays while another snapshot is
 * built on it, whatever its own state and age. Anything this misses expires
 * within 30 days of its last restore.
 */
export async function sweepSandboxSnapshots(db: Db, env: SandboxSnapshotEnv): Promise<void> {
  await db.delete(sandboxSnapshots).where(
    sql`(${sandboxSnapshots.state} = 'pending' AND ${sandboxSnapshots.created_at} < now() - ${PENDING_TTL})
        OR (${sandboxSnapshots.state} = 'ready' AND ${sandboxSnapshots.expires_at} < now() AND NOT ${hasChild})`,
  );
  // One that others are built on is kept for them, but no longer counts or restores by itself.
  await db
    .update(sandboxSnapshots)
    .set({ state: 'deleting' })
    .where(and(eq(sandboxSnapshots.state, 'ready'), lt(sandboxSnapshots.expires_at, sql`now()`)));
  await learnSandboxSnapshotParents(db, env);
  const inUse = sandboxSnapshotsInUse(env);
  for (let tried = 0; tried < SWEEP_BATCH;) {
    // Read again each time: deleting the last one built on a snapshot frees that one.
    const deletable = await deletableSandboxSnapshots(db, SWEEP_BATCH - tried);
    if (!deletable.length) {
      break;
    }
    for (const snapshot of deletable) {
      await finishSandboxSnapshotDelete(db, env, snapshot, inUse);
    }
    tried += deletable.length;
  }
  // Expired records whose delete never finished can go: Cloudflare has removed them.
  await db
    .delete(sandboxSnapshots)
    .where(
      and(
        eq(sandboxSnapshots.state, 'deleting'),
        lt(sandboxSnapshots.expires_at, sql`now()`),
        sql`NOT ${hasChild}`,
      ),
    );
}
