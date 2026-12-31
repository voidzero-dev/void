import { deadline, within } from '@void/deploy-core/async';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { SandboxSnapshot } from 'void/_sandbox-container';
import type { Db } from './db/client.ts';
import type { ApiEnv } from './env.ts';
import { CF_API_BASE, cfFetch, CloudflareApiError } from './provisioning/cloudflare-api.ts';
import type { SandboxControllerIdentity } from './provisioning/sandbox-controller.ts';
import type { SandboxControlResult } from './sandbox-concurrency-counter.ts';
import { projects, sandboxSnapshots } from './schema.ts';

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
/**
 * The most deletes an hourly sweep asks for. Cloudflare allows an account's token 1,200 calls in
 * five minutes, and deploys need theirs at the same time.
 */
const SWEEP_BATCH = 200;
/** When a sweep stops. The hourly job has 15 minutes for this and all its other work. */
const SWEEP_MS = 120_000;
/** How long a delete waits for one account's run counter, so it can't hold up the others. */
const COUNTER_MS = 5000;
/** How long a delete that an app asked for may take. Its controller waits five seconds. */
const APP_DELETE_MS = 4000;
/** From when a delete is due: now, or once the start that's under way has had its time. */
const DELETE_ASKED = sql`CASE WHEN ${sandboxSnapshots.state} = 'deleting' THEN ${sandboxSnapshots.delete_after}
  ELSE GREATEST(${sandboxSnapshots.delete_after}, now()) END`;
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
async function deleteCloudflareSnapshot(
  env: SandboxSnapshotEnv,
  id: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await cfFetch(cloudflareSnapshotUrl(env, id), env.CF_API_TOKEN, { method: 'DELETE', signal });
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
  /** The snapshot its container started from, or null for an image. Controllers from 1.21 don't say. */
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
  | 'id'
  | 'snapshot_id'
  | 'parent_snapshot_id'
  | 'replaces_snapshot_id'
  | 'size'
  | 'disk_mb'
  | 'state'
>;

/**
 * The idle saves of one sandbox replace each other, so they share one slot, which has the ID of the
 * first. They keep it after that one is deleted. Any other snapshot has a slot for itself.
 */
const snapshotSlot = ({ id, snapshot_id, replaces_snapshot_id }: CountedSandboxSnapshot): string =>
  replaces_snapshot_id ?? snapshot_id ?? id;

/** The slot of a save that replaces the snapshot `replaces`. */
function replacedSlot(
  rows: ReadonlyArray<CountedSandboxSnapshot>,
  replaces: string | undefined,
): string | null {
  const replaced = rows.find(({ snapshot_id }) => snapshot_id === replaces);
  return replaced ? snapshotSlot(replaced) : (replaces ?? null);
}

/** One snapshot of a chain: what it wrote, and all the files on it. */
type SandboxSnapshotLayer = {
  size: number;
  files: number;
  below: SandboxSnapshotLayer | undefined;
};

/**
 * What a project's copies count toward its storage limit.
 *
 * Cloudflare stores and reports only what a copy wrote since the one it's built on, so it holds its
 * own size and files of the layers below. All of that never exceeds the disk it was taken on. The
 * platform doesn't know which older files a copy replaced, so it assumes the oldest: a copy fills
 * its files from its own layer down. Each layer then counts for the most that any one copy holds of
 * it. So what copies share counts once, and deleting one can't raise the count. When two copies
 * replaced different files, it counts too little.
 *
 * An example with 10 GB disks: a template wrote 8 GB, and A and B, built on it, 6 GB each. A holds
 * its own 6 and 4 of the template, and so does B. That counts 6 + 6 + 4 = 16 GB. With the template
 * itself still there, all 8 of it count, which makes 20.
 *
 * Copies in the same slot replace each other, and only their sandbox knows which one it keeps. So
 * the slot counts for the one that adds the most, until the sandbox has deleted the others.
 *
 * Takes the project's rows, oldest first, so what a copy is built on comes before it.
 */
export function countedSandboxSnapshotBytes(rows: ReadonlyArray<CountedSandboxSnapshot>): number {
  const layers = new Map<string | null, SandboxSnapshotLayer>();
  // For each copy in a slot, how much it holds of each layer.
  const slots = new Map<string, Array<Map<SandboxSnapshotLayer, number>>>();
  for (const row of rows) {
    // A reservation has no size yet.
    if (row.snapshot_id === null) {
      continue;
    }
    const below = layers.get(row.parent_snapshot_id);
    const size = row.size ?? 0;
    const disk = row.disk_mb === null ? Infinity : row.disk_mb * MB;
    const own = { size, files: Math.min((below?.files ?? 0) + size, disk), below };
    layers.set(row.snapshot_id, own);
    if (row.state === 'deleting') {
      continue;
    }
    const held = new Map<SandboxSnapshotLayer, number>();
    let left = own.files;
    for (
      let layer: SandboxSnapshotLayer | undefined = own;
      layer && left > 0;
      layer = layer.below
    ) {
      const part = Math.min(left, layer.size);
      held.set(layer, part);
      left -= part;
    }
    const slot = snapshotSlot(row);
    slots.set(slot, [...(slots.get(slot) ?? []), held]);
  }
  // What stays whichever copies are kept.
  const certain = new Map<SandboxSnapshotLayer, number>();
  for (const [first, ...others] of slots.values()) {
    for (const [layer, part] of first) {
      const least = Math.min(part, ...others.map((copy) => copy.get(layer) ?? 0));
      certain.set(layer, Math.max(certain.get(layer) ?? 0, least));
    }
  }
  // Any set of layers charged once up front gives an upper bound: each slot then
  // contributes at most the largest remainder of any of its copies.
  function count(prepaid: Map<SandboxSnapshotLayer, number>) {
    let total = 0;
    for (const part of prepaid.values()) {
      total += part;
    }
    for (const copies of slots.values()) {
      let most = 0;
      for (const copy of copies) {
        let added = 0;
        for (const [layer, part] of copy) {
          added += Math.max(0, part - (prepaid.get(layer) ?? 0));
        }
        most = Math.max(most, added);
      }
      total += most;
    }
    return total;
  }
  const total = count(certain);
  const replacing = [...slots.values()].filter((copies) => copies.length > 1);
  if (replacing.length < 2) {
    return total;
  }

  // Two slots can both keep the same template or both switch to independent saves.
  // Charge the overlapping bytes once, leaving any excess with the one slot that
  // holds it. Keep the smaller bound in case the independent saves are larger.
  const largest = new Map<SandboxSnapshotLayer, number>();
  const shared = new Map(certain);
  for (const copies of replacing) {
    const held = new Map<SandboxSnapshotLayer, number>();
    for (const copy of copies) {
      for (const [layer, part] of copy) {
        held.set(layer, Math.max(held.get(layer) ?? 0, part));
      }
    }
    for (const [layer, part] of held) {
      const previous = largest.get(layer) ?? 0;
      largest.set(layer, Math.max(previous, part));
      shared.set(layer, Math.max(shared.get(layer) ?? 0, Math.min(previous, part)));
    }
  }
  return Math.min(total, count(shared));
}

async function projectSandboxSnapshots(
  db: Pick<Db, 'select'>,
  projectId: string,
): Promise<Array<CountedSandboxSnapshot>> {
  return db
    .select({
      id: sandboxSnapshots.id,
      snapshot_id: sandboxSnapshots.snapshot_id,
      parent_snapshot_id: sandboxSnapshots.parent_snapshot_id,
      replaces_snapshot_id: sandboxSnapshots.replaces_snapshot_id,
      size: sandboxSnapshots.size,
      disk_mb: sandboxSnapshots.disk_mb,
      state: sandboxSnapshots.state,
    })
    .from(sandboxSnapshots)
    .where(eq(sandboxSnapshots.project_id, projectId))
    .orderBy(asc(sandboxSnapshots.created_at), asc(sandboxSnapshots.id));
}

const overLimit = (limit: string) =>
  ({
    ok: false,
    reason: 'snapshots',
    message: `This project ${limit}. To free space, delete snapshots with deleteSandboxSnapshot(), or destroy() Sandboxes whose saved files you don't need.`,
  }) as const;
const overStorage = (total: number, max: number) =>
  overLimit(
    // Rounded apart, so one byte over doesn't read as exactly at the limit.
    `would use ${Math.ceil(total / 10_000_000) / 100} GB of the ${Math.floor(max / 10_000_000) / 100} GB its plan allows for Sandbox snapshots with this one`,
  );

/**
 * Reserves a record within the project's quota (0 means unlimited). It shares the
 * slot of the snapshot `replaces` names, which counts once.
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
    const rows = await projectSandboxSnapshots(tx, owner.projectId);
    const replaces_snapshot_id = replacedSlot(rows, replaces);
    const others = new Set<string>();
    for (const row of rows) {
      if (row.state !== 'deleting' && snapshotSlot(row) !== replaces_snapshot_id) {
        others.add(snapshotSlot(row));
      }
    }
    const count = others.size;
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
      replaces_snapshot_id,
      disk_mb: diskMb ?? null,
      state: 'pending',
    });
    return { ok: true, reservation } as const;
  });
}

/**
 * Records a taken snapshot within the project's storage quota, or drops the
 * reservation when `snapshot` is null. A snapshot over the quota is deleted.
 * The snapshot `replaces` names can still be restored. The controller deletes it
 * once it has saved the new one's id, or the new one if it never got an answer.
 * So a lost answer never leaves the sandbox without a copy. Until that delete
 * arrives, the larger of the two counts.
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
  const recorded = await db.transaction(async (tx) => {
    await lockProjectSnapshots(tx, owner.projectId);
    const rows = await projectSandboxSnapshots(tx, owner.projectId);
    const row = rows.find(({ id }) => id === reservation);
    if (!row) {
      return null;
    }
    // Not from the reservation: a platform from before this reserved without it.
    const replaces_snapshot_id = replacedSlot(rows, replaces);
    // The sandbox keeps only one of them, so this one has to fit without the ones it replaces.
    const total = countedSandboxSnapshotBytes([
      ...rows.map((other) =>
        snapshotSlot(other) === replaces_snapshot_id
          ? { ...other, state: 'deleting' as const }
          : other,
      ),
      {
        ...row,
        replaces_snapshot_id,
        snapshot_id: snapshot.id,
        size: snapshot.size,
        state: 'ready',
      },
    ]);
    const refusal = maxBytes !== 0 && total > maxBytes ? overStorage(total, maxBytes) : null;
    const [updated] = await tx
      .update(sandboxSnapshots)
      .set({
        snapshot_id: snapshot.id,
        name: snapshot.name ?? null,
        size: snapshot.size,
        replaces_snapshot_id,
        // Over the quota, the row stays to delete the snapshot on a later sweep.
        state: refusal ? 'deleting' : 'ready',
        delete_after: refusal ? sql`now()` : null,
        expires_at: sql`now() + ${SNAPSHOT_TTL}`,
      })
      .where(reserved)
      .returning({ id: sandboxSnapshots.id });
    return updated ? { refusal } : null;
  });
  if (!recorded) {
    // A retry of a commit that already landed, or the reservation is gone.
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
 * drop them while this one is kept. One that had expired itself is kept only for
 * this one: it can't be restored anymore. The run that starts from it reports
 * that only once it's up, so until then nothing deletes the snapshot.
 *
 * Only restoring does that. Looking up a 1.21 idle copy's seed image (`inspect`)
 * changes nothing.
 */
export async function authorizeSandboxSnapshot(
  db: Db,
  owner: SandboxSnapshotOwner,
  id: string,
  image?: string,
  mode?: 'inspect',
): Promise<SandboxSnapshotAuthorization> {
  const available = and(
    eq(sandboxSnapshots.snapshot_id, id),
    eq(sandboxSnapshots.project_id, owner.projectId),
    eq(sandboxSnapshots.state, 'ready'),
    image === undefined ? undefined : eq(sandboxSnapshots.image, image),
    sql`${sandboxSnapshots.expires_at} > now()`,
  );
  if (mode === 'inspect') {
    const [seed] = await db
      .select({ image: sandboxSnapshots.image })
      .from(sandboxSnapshots)
      .where(available);
    return seed ? { ok: true, image: seed.image } : { ok: false, reason: 'snapshot_unavailable' };
  }
  const [row] = await db
    .update(sandboxSnapshots)
    .set({
      expires_at: sql`now() + ${SNAPSHOT_TTL}`,
      delete_after: sql`now() + ${START_GRACE}`,
    })
    .where(available)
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
      UPDATE sandbox_snapshots SET expires_at = now() + ${SNAPSHOT_TTL},
        state = CASE WHEN expires_at > now() THEN state ELSE 'deleting' END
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
    .set({ state: 'deleting', delete_after: DELETE_ASKED })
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
  const deletable = await nextDeletableSandboxSnapshot(db, eq(sandboxSnapshots.id, row.id));
  if (deletable) {
    using timeLimit = deadline(APP_DELETE_MS);
    await finishSandboxSnapshotDelete(db, env, deletable, timeLimit);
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
 * The snapshot whose delete has waited longest, of those Cloudflare may be asked
 * for now. A delete that couldn't finish is due again later, behind those that
 * wait already, so none keeps the others from their turn. One that others are
 * built on keeps its place, and has its turn right after the last of them.
 */
async function nextDeletableSandboxSnapshot(
  db: Db,
  only?: SQL,
): Promise<DeletableSandboxSnapshot | undefined> {
  const [next] = await db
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
    // A platform that was rolled back doesn't say when it was asked for a delete.
    .orderBy(sql`COALESCE(${sandboxSnapshots.delete_after}, ${sandboxSnapshots.created_at})`)
    .limit(1);
  return next;
}

/** Whether a running sandbox of this account runs from the snapshot. */
async function isSandboxSnapshotInUse(
  { SANDBOX_CONCURRENCY_COUNTER: counters }: SandboxSnapshotEnv,
  userId: string,
  snapshotId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const counter = counters.get(counters.idFromName(`account:${userId}`));
  const used = await within(
    {
      ms: COUNTER_MS,
      parent: signal,
      reason: () => new Error('The Sandbox run counter did not answer within 5 seconds.'),
    },
    async () => counter.snapshotsInUse(),
  );
  return used.includes(snapshotId);
}

/** Whether every other delete would fail like this one: a rate limit, an outage or a timeout. */
const isCloudflareUnavailable = (error: unknown) =>
  !(error instanceof CloudflareApiError) || error.status === 429 || error.status >= 500;

/**
 * Deletes one at Cloudflare and drops its row. Whatever keeps it from that,
 * such as `signal` aborting, is the sweep's to retry, and the platform's
 * problem, not the app's. Says whether it asked Cloudflare, and whether
 * Cloudflare couldn't answer.
 */
async function finishSandboxSnapshotDelete(
  db: Db,
  env: SandboxSnapshotEnv,
  { id, snapshotId, userId }: DeletableSandboxSnapshot,
  signal: AbortSignal,
): Promise<'not-asked' | 'asked' | 'unavailable'> {
  const row = eq(sandboxSnapshots.id, id);
  const retryLater = (rows: SQL) =>
    db
      .update(sandboxSnapshots)
      .set({
        delete_after: sql`GREATEST(${sandboxSnapshots.delete_after}, now() + ${DELETE_RETRY})`,
      })
      .where(and(eq(sandboxSnapshots.state, 'deleting'), rows));
  if (snapshotId !== null && userId !== null) {
    try {
      if (await isSandboxSnapshotInUse(env, userId, snapshotId, signal)) {
        await retryLater(row);
        return 'not-asked';
      }
    } catch (error) {
      console.error('Sandbox run counter failed; the sweep retries its deletes', { userId, error });
      // The account's other deletes would wait for its counter too, while other accounts wait for
      // their turn.
      const owned = db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.user_id, userId));
      await retryLater(inArray(sandboxSnapshots.project_id, owned));
      return 'not-asked';
    }
  }
  let deleted = snapshotId === null;
  let outcome: 'not-asked' | 'asked' | 'unavailable' = 'not-asked';
  if (snapshotId !== null) {
    outcome = 'asked';
    try {
      deleted = await deleteCloudflareSnapshot(env, snapshotId, signal);
    } catch (error) {
      console.error('Sandbox snapshot delete failed; the sweep retries it', { snapshotId, error });
      outcome = isCloudflareUnavailable(error) ? 'unavailable' : outcome;
    }
  }
  await (deleted ? db.delete(sandboxSnapshots).where(row) : retryLater(row));
  return outcome;
}

/** Project deletion: the sweep deletes every snapshot the project still has. */
export async function deleteProjectSandboxSnapshots(db: Db, projectId: string): Promise<void> {
  await db
    .update(sandboxSnapshots)
    .set({ state: 'deleting', delete_after: DELETE_ASKED })
    .where(eq(sandboxSnapshots.project_id, projectId));
}

/**
 * Scheduled: drops reservations that never committed and records of expired
 * snapshots, and retries deletes. A record stays while a snapshot that hasn't
 * expired is built on it, whatever its own state and age. Anything this misses
 * expires within 30 days of its last restore.
 *
 * The CLI's `FEATURE_LEFTOVERS` (platform-installer-database.ts) counts every record as a snapshot that
 * is left, so change both if a record can outlive its snapshot for good.
 */
export async function sweepSandboxSnapshots(
  db: Db,
  env: SandboxSnapshotEnv,
  maxDeletes: number = SWEEP_BATCH,
): Promise<void> {
  await db
    .delete(sandboxSnapshots)
    .where(
      sql`${sandboxSnapshots.state} = 'pending' AND ${sandboxSnapshots.created_at} < now() - ${PENDING_TTL}`,
    );
  // An expired one no longer counts or restores by itself, also while others are built on it.
  await db
    .update(sandboxSnapshots)
    .set({ state: 'deleting' })
    .where(and(eq(sandboxSnapshots.state, 'ready'), lt(sandboxSnapshots.expires_at, sql`now()`)));
  using timeLimit = deadline(SWEEP_MS);
  for (let asked = 0; asked < maxDeletes && !timeLimit.aborted;) {
    // One at a time: a delete frees the one below, and sandboxes start and stop meanwhile.
    const next = await nextDeletableSandboxSnapshot(db);
    const outcome = next && (await finishSandboxSnapshotDelete(db, env, next, timeLimit));
    if (!outcome || outcome === 'unavailable') {
      break;
    }
    asked += outcome === 'asked' ? 1 : 0;
  }
  // Cloudflare has removed the expired ones, unless a copy that hasn't expired needs them.
  await db.execute(sql`
    WITH RECURSIVE needed AS (
      SELECT parent_snapshot_id AS id FROM sandbox_snapshots
      WHERE parent_snapshot_id IS NOT NULL
        AND (state <> 'deleting' OR expires_at IS NULL OR expires_at >= now())
      UNION
      SELECT parent.parent_snapshot_id FROM sandbox_snapshots parent
      JOIN needed ON parent.snapshot_id = needed.id
      WHERE parent.parent_snapshot_id IS NOT NULL
    )
    DELETE FROM sandbox_snapshots
    WHERE state = 'deleting' AND expires_at < now()
      AND NOT EXISTS (SELECT 1 FROM needed WHERE needed.id = sandbox_snapshots.snapshot_id)`);
}
