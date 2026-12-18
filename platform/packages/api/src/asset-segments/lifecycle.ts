/**
 * The asset segment steps of a deploy (design doc 0107): registering legacy
 * objects once per project, admitting a deployment's assets, and collecting
 * segments no protected deployment reads.
 */
import { errorMessage } from '@void/deploy-core';
import { mapPool } from '@void/deploy-core/async';
import { eq, sql } from 'drizzle-orm';
import { persistedR2AssetSizes, findR2Assets } from '../asset-inventory.ts';
import { R2_DELETE_BATCH } from '../assets.ts';
import { R2_CALLS_AWAITING_HEADERS } from '../concurrency.ts';
import type { Db } from '../db/client.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { projects } from '../schema.ts';
import type { AssetLocation } from './reader.ts';
import {
  admitSegments,
  declaredAssetSizes,
  findPendingSegments,
  legacyAssetKey,
  lockProject,
  registerPendingSegments,
  registeredSegments,
  revokeUnreferencedSegments,
  takeRevokedSegments,
  revokeSegments,
  segmentAssetLocations,
} from './store.ts';
import type { AssetSegmentDeclaration, SegmentAdmission } from './store.ts';

/** Where 0099 marked a project asset a deploy found damaged and removed. */
const revokedAssetsPrefix = (projectId: string) => `revoked-assets/${projectId}/`;

/**
 * Register, once per project, the per-asset objects its protected deployments
 * list in `asset_hashes` as single-asset segments those deployments read.
 * Nothing is copied: each object is registered and admitted for every
 * protected deployment listing it, since that listing proves an admission saw
 * the object. Hashes 0099 marked revoked are left out, so preflight asks for
 * them again. Until this has run, GC leaves the project alone.
 */
export async function ensureAssetLocationsBackfilled(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
): Promise<void> {
  const [row] = await db
    .select({ done: projects.asset_locations_backfilled_at })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!row || row.done !== null) {
    return;
  }
  // Read outside the lock: the markers only ever grow, and a marker written
  // after this read belongs to a deploy that also removed the object.
  const revoked = new Set<string>();
  const prefix = revokedAssetsPrefix(projectId);
  let cursor: string | undefined;
  do {
    const listed = await env.STATIC_ASSETS_R2.list({ prefix, cursor });
    for (const object of listed.objects) {
      revoked.add(object.key.slice(prefix.length));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);

  await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const locked = await tx.execute<{ done: string | null }>(
      sql`SELECT asset_locations_backfilled_at AS done FROM projects WHERE id = ${projectId}`,
    );
    if (locked.rows[0]?.done !== null) {
      return;
    }
    const protectedRows = await tx.execute<{ id: string; asset_hashes: string }>(sql`
      SELECT d.id, d.asset_hashes FROM deployments d JOIN projects p ON p.id = d.project_id
      WHERE d.project_id = ${projectId} AND d.asset_hashes IS NOT NULL
        AND (d.retained OR d.bundle_stored OR d.id = p.active_deployment_id
          OR d.status NOT IN ('live', 'failed', 'canceled'))
    `);
    const sizes = new Map<string, number>();
    const hashesByDeployment = new Map<string, Set<string>>();
    for (const deployment of protectedRows.rows) {
      const hashes = new Set<string>();
      for (const [hash, size] of persistedR2AssetSizes(deployment.asset_hashes)) {
        if (!revoked.has(hash)) {
          sizes.set(hash, size);
          hashes.add(hash);
        }
      }
      hashesByDeployment.set(deployment.id, hashes);
    }
    const objects: Array<AssetSegmentDeclaration> = [];
    for (const [hash, size] of sizes) {
      objects.push({ key: legacyAssetKey(projectId, hash), size, assets: [{ hash, size }] });
    }
    await registerPendingSegments(tx, projectId, objects);
    const rows = await registeredSegments(
      tx,
      projectId,
      objects.map((object) => object.key),
    );
    const verified = [...rows.values()].map((row) => row.id);
    const prefix = legacyAssetKey(projectId, '');
    for (const [deploymentId, hashes] of hashesByDeployment) {
      // Each hash at the size of the row registered for it above, which an
      // older CLI's earlier row keeps. Every row is stored with its location
      // in this transaction, so admission finds each hash and binds them all.
      const deploymentSizes = new Map<string, number>();
      for (const [key, row] of rows) {
        if (hashes.has(key.slice(prefix.length))) {
          deploymentSizes.set(key.slice(prefix.length), row.size);
        }
      }
      await admitSegments(tx, projectId, deploymentId, {
        verified,
        sizes: deploymentSizes,
        perAsset: true,
      });
    }
    await tx
      .update(projects)
      .set({ asset_locations_backfilled_at: sql`now()` })
      .where(eq(projects.id, projectId));
  });
}

/** What admission found: where every declared hash is, or the hashes that are not stored. */
export type AssetAdmission =
  | (SegmentAdmission & Readonly<{ differs?: undefined }>)
  | Readonly<{ differs: ReadonlyArray<string>; locations?: undefined; missing?: undefined }>;

/**
 * Reads the uploaded segments admission found, by key and then hash, and
 * returns the keys of those whose bytes differ from what they declared.
 */
export type SegmentContentCheck = (
  segments: ReadonlyMap<string, ReadonlyMap<string, AssetLocation>>,
) => Promise<ReadonlySet<string>>;

/** A publish approval's deploy: its id, and how to read the uploads it declared. */
export type ApprovalAdmission = Readonly<{ id: string; check: SegmentContentCheck }>;

/**
 * Check that every declared asset is stored, and bind the segments holding
 * them to the deployment. Pending uploads of its hashes, including repacks of
 * hashes already stored elsewhere, are checked in R2 once, outside the project
 * lock: one HEAD per segment, or, for an older CLI's per-asset objects past
 * one wave of HEADs, a listing of the legacy prefix as before. `admitSegments`
 * then stores and binds them under the project lock GC also takes, so a
 * collected segment is never bound and a bound one is never collected. A HEAD
 * outside the lock is enough because admission names the rows it checked by
 * id: GC deletes an object in the transaction that deletes its row, so a row
 * that survives still has its object, while a key may since name a new row
 * whose object was never uploaded.
 *
 * An approval's deploy admits only the uploads under its own prefix, and only
 * after `check` has read every asset in them; any that differ are discarded.
 * Other deploys never admit an approval's uploads, so nothing an approval
 * declared is stored unread, and no approval touches anyone else's uploads.
 */
export async function admitDeploymentAssets(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
  deploymentId: string,
  manifest: Readonly<Record<string, Readonly<{ hash: string; size: number }>>>,
  approval?: ApprovalAdmission,
): Promise<AssetAdmission> {
  await ensureAssetLocationsBackfilled(env, db, projectId);
  const sizes = declaredAssetSizes(manifest);
  const pending = await findPendingSegments(db, projectId, sizes.keys(), approval?.id);
  const verified: Array<string> = [];
  // Per-asset objects, from an older CLI or an approval's `upload-urls`.
  const legacyPrefix = legacyAssetKey(projectId, '', approval?.id);
  const legacy = new Map<string, Readonly<{ id: string; size: number }>>();
  const segments: Array<[string, Readonly<{ id: string; size: number }>]> = [];
  for (const entry of pending) {
    if (entry[0].startsWith(legacyPrefix)) {
      legacy.set(entry[0].slice(legacyPrefix.length), entry[1]);
    } else {
      segments.push(entry);
    }
  }
  const legacyFound = await findR2Assets(
    env.STATIC_ASSETS_R2,
    legacyPrefix,
    new Set(legacy.keys()),
  );
  for (const [hash, segment] of legacy) {
    if (legacyFound.get(hash)?.size === segment.size) {
      verified.push(segment.id);
    }
  }
  await mapPool(
    segments,
    async ([key, segment]) => {
      const object = await env.STATIC_ASSETS_R2.head(key);
      if (object?.size === segment.size) {
        verified.push(segment.id);
      }
    },
    { concurrency: R2_CALLS_AWAITING_HEADERS },
  );
  if (approval && verified.length > 0) {
    const differs = await approval.check(await segmentAssetLocations(db, verified));
    if (differs.size > 0) {
      await discardSegments(env, db, projectId, [...differs]);
      return { differs: [...differs] };
    }
  }
  return await db.transaction((tx) =>
    admitSegments(tx, projectId, deploymentId, { verified, sizes }),
  );
}

/**
 * Delete every segment of the project no protected deployment reads.
 *
 * Invariant: GC deletes an object from R2 only under the project lock, in the
 * transaction that deletes its row while that row is still revoked, so no
 * segment a deploy can find, register or bind ever loses its object.
 *
 * The first transaction revokes the segments, removing their locations so no
 * preflight skips their assets and no admission binds them. Then, one R2
 * delete batch per transaction, it takes the lock again, keeps only the
 * segments still revoked (a deploy may have registered the same key in
 * between), deletes their rows and then their objects. Registration and
 * admission wait on the lock, so nothing revives a row mid-delete. A failed
 * delete rolls back its own batch only: those rows stay revoked and the next
 * run finishes them.
 */
export async function collectAssetSegments(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
): Promise<number> {
  const revoked = await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const [project] = await tx
      .select({ status: projects.status, backfilled: projects.asset_locations_backfilled_at })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project || project.status === 'deleting' || project.backfilled === null) {
      return [];
    }
    return await revokeUnreferencedSegments(tx, projectId);
  });
  if (revoked.length === 0) {
    return 0;
  }
  return await deleteRevokedSegments(
    env,
    db,
    projectId,
    revoked.map((segment) => segment.id),
  );
}

/**
 * Delete the objects and rows of the given segments that are still revoked,
 * so no segment a deploy registered again in between loses its object. Each
 * R2 delete batch is its own short transaction under the project lock, so a
 * deploy waits for one batch at most, and a failed delete keeps the batches
 * already done: the rest stay revoked for the next run. Returns how many it
 * deleted.
 */
async function deleteRevokedSegments(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
  ids: ReadonlyArray<string>,
): Promise<number> {
  let deleted = 0;
  for (let index = 0; index < ids.length; index += R2_DELETE_BATCH) {
    deleted += await db.transaction(async (tx) => {
      await lockProject(tx, projectId);
      const keys = await takeRevokedSegments(tx, ids.slice(index, index + R2_DELETE_BATCH));
      if (keys.length > 0) {
        await env.STATIC_ASSETS_R2.delete(keys);
      }
      return keys.length;
    });
  }
  return deleted;
}

/**
 * Take segments whose bytes differ from what they declared out of use and
 * delete their objects. Keys are content addressed and uploads conditional,
 * so the object must go before the right bytes can be uploaded again. The
 * revoke commits first; a failed delete leaves revoked rows for GC.
 */
export async function discardSegments(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
  keys: ReadonlyArray<string>,
): Promise<void> {
  const ids = await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    return await revokeSegments(tx, projectId, keys);
  });
  await deleteRevokedSegments(env, db, projectId, ids);
}

/** `collectAssetSegments` after a deploy: logged, never thrown, since the deploy is done. */
export async function collectProjectAssetSegments(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
  logger: DeployLogger,
): Promise<void> {
  try {
    const collected = await collectAssetSegments(env, db, projectId);
    if (collected > 0) {
      logger.info('retention_cleanup', 'asset_segments_collected', { count: collected });
    }
  } catch (e) {
    logger.warn('retention_cleanup', 'asset_segment_collection_failed', {
      err: errorMessage(e),
    });
  }
}
