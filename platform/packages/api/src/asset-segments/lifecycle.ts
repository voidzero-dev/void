/**
 * The asset segment steps of a deploy (design doc 0107): registering legacy
 * objects once per project, admitting a deployment's assets, and collecting
 * segments no protected deployment reads.
 */
import { mapPool } from '@void/deploy-core/async';
import { eq, sql } from 'drizzle-orm';
import { persistedR2AssetSizes, findR2Assets } from '../asset-inventory.ts';
import { R2_DELETE_BATCH } from '../assets.ts';
import { R2_CALLS_AWAITING_HEADERS } from '../concurrency.ts';
import type { Db, DbOrTx } from '../db/client.ts';
import { generateId } from '../id.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { projects } from '../schema.ts';
import type { AssetLocation } from './reader.ts';
import {
  bindDeploymentSegments,
  declaredAssetSizes,
  findAssetLocations,
  legacyAssetKey,
  markSegmentsStored,
  takeUnreferencedSegments,
} from './store.ts';

/** Where 0099 marked a project asset a deploy found damaged and removed. */
const revokedAssetsPrefix = (projectId: string) => `revoked-assets/${projectId}/`;

async function lockProject(tx: DbOrTx, projectId: string): Promise<void> {
  await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
}

/**
 * Register, once per project, the per-asset objects its protected deployments
 * list in `asset_hashes` as single-asset segments those deployments read.
 * Nothing is copied. Hashes 0099 marked revoked are left out, so preflight
 * asks for them again. Until this has run, GC leaves the project alone.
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
    const hashesByDeployment = new Map<string, Array<string>>();
    for (const deployment of protectedRows.rows) {
      const hashes: Array<string> = [];
      for (const [hash, size] of persistedR2AssetSizes(deployment.asset_hashes)) {
        if (!revoked.has(hash)) {
          sizes.set(hash, size);
          hashes.push(hash);
        }
      }
      hashesByDeployment.set(deployment.id, hashes);
    }
    if (sizes.size > 0) {
      const ids: Array<string> = [];
      const keys: Array<string> = [];
      const hashes: Array<string> = [];
      const lengths: Array<number> = [];
      for (const [hash, size] of sizes) {
        ids.push(generateId('seg'));
        keys.push(legacyAssetKey(projectId, hash));
        hashes.push(hash);
        lengths.push(size);
      }
      // A protected deployment listing the object proves admission saw it,
      // so an older CLI's pending row for the same key is stored too.
      await tx.execute(sql`
        INSERT INTO asset_segments (id, project_id, key, size, state, stored_at)
        SELECT id, ${projectId}, key, size::bigint, 'stored', now()
        FROM unnest(
          string_to_array(${ids.join(',')}, ','),
          string_to_array(${keys.join(',')}, ','),
          string_to_array(${lengths.join(',')}, ',')
        ) AS declared(id, key, size)
        ON CONFLICT (project_id, key) DO UPDATE SET
          state = 'stored', stored_at = COALESCE(asset_segments.stored_at, now()), expires_at = NULL
      `);
      await tx.execute(sql`
        INSERT INTO asset_locations (segment_id, project_id, hash, "offset", size)
        SELECT s.id, ${projectId}, declared.hash, 0, declared.size::bigint
        FROM unnest(
          string_to_array(${hashes.join(',')}, ','),
          string_to_array(${lengths.join(',')}, ',')
        ) AS declared(hash, size)
        JOIN asset_segments s ON s.project_id = ${projectId}
          AND s.key = ${legacyAssetKey(projectId, '')} || declared.hash
        ON CONFLICT (segment_id, hash) DO NOTHING
      `);
      for (const [deploymentId, deploymentHashes] of hashesByDeployment) {
        if (deploymentHashes.length === 0) {
          continue;
        }
        await tx.execute(sql`
          INSERT INTO deployment_segments (deployment_id, segment_id)
          SELECT ${deploymentId}, s.id FROM asset_segments s
          WHERE s.project_id = ${projectId}
            AND s.key = ANY(string_to_array(${deploymentHashes
              .map((hash) => legacyAssetKey(projectId, hash))
              .join(',')}, ','))
          ON CONFLICT DO NOTHING
        `);
      }
    }
    await tx
      .update(projects)
      .set({ asset_locations_backfilled_at: sql`now()` })
      .where(eq(projects.id, projectId));
  });
}

/** What admission found: where every declared hash is, or the hashes that are not stored. */
export type AssetAdmission =
  | Readonly<{ locations: ReadonlyMap<string, AssetLocation>; missing?: undefined }>
  | Readonly<{ missing: ReadonlyArray<string>; locations?: undefined }>;

/**
 * Check that every declared asset is stored, and bind the segments holding
 * them to the deployment. Segments presigned for this deploy are checked in R2
 * once, outside the project lock: one HEAD per segment, or, for an older CLI's
 * per-asset objects past one wave of HEADs, a listing of the legacy prefix as
 * before. The binding is made under the project lock that GC also takes, so a
 * collected segment is never bound and a bound one is never collected.
 */
export async function admitDeploymentAssets(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
  deploymentId: string,
  manifest: Readonly<Record<string, Readonly<{ hash: string; size: number }>>>,
): Promise<AssetAdmission> {
  await ensureAssetLocationsBackfilled(env, db, projectId);
  const sizes = declaredAssetSizes(manifest);
  const candidates = await findAssetLocations(db, projectId, sizes.keys());
  const pending = new Map<string, { id: string; size: number }>();
  for (const [hash, location] of candidates) {
    if (!location.stored && location.size === sizes.get(hash)) {
      pending.set(location.key, { id: location.segmentId, size: location.segmentSize });
    }
  }
  const verified: Array<string> = [];
  const legacyPrefix = legacyAssetKey(projectId, '');
  const legacy = new Map<string, { id: string; size: number }>();
  const segments: Array<[string, { id: string; size: number }]> = [];
  for (const entry of pending) {
    if (entry[0].startsWith(legacyPrefix)) {
      legacy.set(entry[0].slice(legacyPrefix.length), entry[1]);
    } else {
      segments.push(entry);
    }
  }
  const legacyFound = await findR2Assets(env.STATIC_ASSETS_R2, projectId, new Set(legacy.keys()));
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

  return await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    await markSegmentsStored(tx, verified);
    const locations = await findAssetLocations(tx, projectId, sizes.keys());
    const missing: Array<string> = [];
    const segmentIds: Array<string> = [];
    for (const [hash, size] of sizes) {
      const location = locations.get(hash);
      if (size === null || !location?.stored || location.size !== size) {
        missing.push(hash);
      } else {
        segmentIds.push(location.segmentId);
      }
    }
    if (missing.length > 0) {
      return { missing };
    }
    await bindDeploymentSegments(tx, deploymentId, segmentIds);
    return { locations };
  });
}

/**
 * Delete every segment of the project no protected deployment reads, from R2
 * and then from PostgreSQL. The rows are deleted in the same transaction that
 * holds the project lock through the R2 deletes, so a failed delete leaves
 * the rows for the next run and an object is never forgotten while it exists.
 */
export async function collectAssetSegments(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket }>,
  db: Db,
  projectId: string,
): Promise<number> {
  return await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const [project] = await tx
      .select({ status: projects.status, backfilled: projects.asset_locations_backfilled_at })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project || project.status === 'deleting' || project.backfilled === null) {
      return 0;
    }
    const keys = await takeUnreferencedSegments(tx, projectId);
    for (let index = 0; index < keys.length; index += R2_DELETE_BATCH) {
      await env.STATIC_ASSETS_R2.delete(keys.slice(index, index + R2_DELETE_BATCH));
    }
    return keys.length;
  });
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
      err: e instanceof Error ? e.message : String(e),
    });
  }
}
