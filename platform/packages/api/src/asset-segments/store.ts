/**
 * Where a project's asset bytes live (design doc 0107).
 *
 * `asset_segments` has one row per R2 object of asset bytes, `asset_locations`
 * says where each asset hash sits inside one, and `deployment_segments` lists
 * the segments a deployment reads until it publishes its index. Preflight and
 * admission are queries over these tables; none lists the bucket or parses a
 * manifest. GC also reads protected deployments' index objects (lifecycle.ts).
 */
import { ASSET_SEGMENT_MAX_ASSETS, sha256Hex } from '@void/deploy-core';
import { sql } from 'drizzle-orm';
import { PENDING_UPLOAD_PROTECTION_SECONDS } from '../assets.ts';
import type { Db, DbOrTx } from '../db/client.ts';
import { generateId } from '../id.ts';
import type { AssetLocation } from './reader.ts';

/** How many segments a deployment should read at most; preflight re-bundles past it. */
export const DEPLOYMENT_SEGMENT_LIMIT = 256;

/**
 * How long a presigned segment stays protected before it is stored: twice the
 * upload URL lifetime, so a slow upload can still be finalized.
 */
export const PENDING_SEGMENT_SECONDS = PENDING_UPLOAD_PROTECTION_SECONDS;

/**
 * Where a segment is uploaded: `{sha256}.{layout}`. The first part is the
 * SHA-256 R2 checks its bytes against; the second is the SHA-256 of its
 * declared assets, `[hash, offset, size]` ordered by offset and then hash. So
 * equal keys hold equal bytes read as equal assets, and the same bytes
 * declared as other assets are another segment. A publish approval uploads
 * under its own prefix (see `approvalUploadPrefix`).
 */
export async function assetSegmentKey(
  projectId: string,
  segment: Readonly<{ sha256: string; assets: AssetSegmentDeclaration['assets'] }>,
  approvalId?: string,
): Promise<string> {
  const layout: Array<[string, number, number]> = [];
  let offset = 0;
  for (const asset of segment.assets) {
    layout.push([asset.hash, offset, asset.size]);
    offset += asset.size;
  }
  layout.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const name = `${segment.sha256}.${await sha256Hex(JSON.stringify(layout))}`;
  return approvalId === undefined
    ? `asset-segments/${projectId}/${name}`
    : `${approvalUploadPrefix(projectId, approvalId)}${name}`;
}

/**
 * Where a publish approval's uploads go. Its declarations stay its own: owner
 * deploys never admit a pending segment under it, and the approval's deploy
 * admits only these, after reading every asset in them. Once stored, a segment
 * here is an ordinary one any deploy may reuse.
 */
export function approvalUploadPrefix(projectId: string, approvalId: string): string {
  return `${approvalUploadsPrefix(projectId)}${approvalId}/`;
}

const approvalUploadsPrefix = (projectId: string) => `asset-segments/${projectId}/approvals/`;

/**
 * Where older CLIs put each asset, registered as a segment holding only it. R2
 * cannot check BLAKE3, so a publish approval's objects go under its own prefix.
 */
export function legacyAssetKey(projectId: string, hash: string, approvalId?: string): string {
  return approvalId === undefined
    ? `assets/${projectId}/${hash}`
    : `${approvalUploadPrefix(projectId, approvalId)}assets/${hash}`;
}

/**
 * Deployments every collector keeps: retained, holding a stored bundle,
 * active, or not yet terminal. A condition on `deployments d` joined to
 * `projects p`.
 */
export const PROTECTED_DEPLOYMENT = sql`(d.retained OR d.bundle_stored
  OR d.id = p.active_deployment_id OR d.status NOT IN ('live', 'failed', 'canceled'))`;

/** Take the project row lock that GC, admission and cutover serialize on. */
export async function lockProject(tx: DbOrTx, projectId: string): Promise<void> {
  await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
}

/** A location with the row it comes from. */
export type AssetSegmentLocation = AssetLocation & Readonly<{ segmentId: string; stored: boolean }>;

type LocationRow = {
  hash: string;
  offset: number | string;
  size: number | string;
  segment_id: string;
  key: string;
  state: 'pending' | 'stored';
};

/**
 * The best location of each hash: the most recently stored segment holding it,
 * else an unexpired pending one. Hashes travel as one string parameter, since a deployment may declare more
 * hashes than PostgreSQL accepts parameters.
 */
export async function findAssetLocations(
  db: DbOrTx,
  projectId: string,
  hashes: Iterable<string>,
): Promise<Map<string, AssetSegmentLocation>> {
  const list = [...new Set(hashes)];
  const found = new Map<string, AssetSegmentLocation>();
  if (list.length === 0) {
    return found;
  }
  const result = await db.execute<LocationRow>(sql`
    SELECT DISTINCT ON (l.hash)
      l.hash, l.offset, l.size, s.id AS segment_id, s.key, s.state
    FROM asset_locations l
    JOIN asset_segments s ON s.id = l.segment_id
    WHERE l.project_id = ${projectId}
      AND l.hash = ANY(string_to_array(${list.join(',')}, ','))
      AND (s.state = 'stored' OR s.expires_at > now())
    ORDER BY l.hash, (s.state = 'stored') DESC, s.stored_at DESC NULLS LAST, s.created_at DESC
  `);
  for (const row of result.rows) {
    found.set(row.hash, {
      key: row.key,
      offset: Number(row.offset),
      size: Number(row.size),
      segmentId: row.segment_id,
      stored: row.state === 'stored',
    });
  }
  return found;
}

/**
 * Every unexpired pending segment holding one of the hashes. Two deploys may
 * pack the same asset into different segments, and either may never finish its
 * upload, so admission checks them all rather than the newest. Hashes already
 * stored elsewhere count too: preflight asks for them again to repack scattered
 * objects, and the repack must be stored to replace them. With `approvalId`,
 * only that approval's uploads; without, none of any approval's.
 */
export async function findPendingSegments(
  db: DbOrTx,
  projectId: string,
  hashes: Iterable<string>,
  approvalId?: string,
): Promise<Map<string, Readonly<{ id: string; size: number }>>> {
  const list = [...new Set(hashes)];
  const found = new Map<string, Readonly<{ id: string; size: number }>>();
  if (list.length === 0) {
    return found;
  }
  const result = await db.execute<{ id: string; key: string; size: number | string }>(sql`
    SELECT DISTINCT s.id, s.key, s.size
    FROM asset_locations l
    JOIN asset_segments s ON s.id = l.segment_id
    WHERE l.project_id = ${projectId}
      AND l.hash = ANY(string_to_array(${list.join(',')}, ','))
      AND s.state = 'pending'
      AND s.expires_at > now()
      AND ${
        approvalId === undefined
          ? sql`NOT starts_with(s.key, ${approvalUploadsPrefix(projectId)})`
          : sql`starts_with(s.key, ${approvalUploadPrefix(projectId, approvalId)})`
      }
  `);
  for (const row of result.rows) {
    found.set(row.key, { id: row.id, size: Number(row.size) });
  }
  return found;
}

/** Declared size of each hash, or null when two paths disagree about it. */
export function declaredAssetSizes(
  manifest: Readonly<Record<string, Readonly<{ hash: string; size: number }>>>,
): Map<string, number | null> {
  const sizes = new Map<string, number | null>();
  for (const { hash, size } of Object.values(manifest)) {
    sizes.set(hash, sizes.has(hash) && sizes.get(hash) !== size ? null : size);
  }
  return sizes;
}

/**
 * The paths a deploy must upload: those whose hash has no stored location of
 * the declared size. With `bundle`, for CLIs that upload segments, also the
 * hashes of the segments holding the fewest of this deployment's bytes until
 * the deployment reads at most `DEPLOYMENT_SEGMENT_LIMIT` segments, counting
 * the segments the upload will add. That packs older per-asset objects and
 * scattered leftovers into new segments on the next deploy.
 */
export async function planAssetUpload(
  db: Db,
  projectId: string,
  manifest: Readonly<Record<string, Readonly<{ hash: string; size: number }>>>,
  bundle: boolean,
  segmentTargetBytes: number,
): Promise<Array<string>> {
  const sizes = declaredAssetSizes(manifest);
  const locations = await findAssetLocations(db, projectId, sizes.keys());
  const needed = new Set<string>();
  const bytesBySegment = new Map<string, { bytes: number; hashes: Array<string> }>();
  let neededBytes = 0;
  let neededCount = 0;
  for (const [hash, size] of sizes) {
    const location = locations.get(hash);
    if (size === null || !location?.stored || location.size !== size) {
      needed.add(hash);
      neededBytes += size ?? 0;
      neededCount += 1;
      continue;
    }
    const segment = bytesBySegment.get(location.segmentId);
    if (segment) {
      segment.bytes += size;
      segment.hashes.push(hash);
    } else {
      bytesBySegment.set(location.segmentId, { bytes: size, hashes: [hash] });
    }
  }
  if (bundle) {
    const kept = [...bytesBySegment.values()].sort((a, b) => a.bytes - b.bytes);
    const newSegments = () =>
      Math.max(
        Math.ceil(neededBytes / segmentTargetBytes),
        Math.ceil(neededCount / ASSET_SEGMENT_MAX_ASSETS),
      );
    let index = 0;
    while (kept.length - index + newSegments() > DEPLOYMENT_SEGMENT_LIMIT && index < kept.length) {
      for (const hash of kept[index].hashes) {
        needed.add(hash);
      }
      neededBytes += kept[index].bytes;
      neededCount += kept[index].hashes.length;
      index++;
    }
  }
  const paths: Array<string> = [];
  for (const [path, entry] of Object.entries(manifest)) {
    if (needed.has(entry.hash)) {
      paths.push(path);
    }
  }
  return paths;
}

/** A segment as a presign declares it: its key, size and assets in byte order. */
export type AssetSegmentDeclaration = Readonly<{
  key: string;
  size: number;
  assets: ReadonlyArray<Readonly<{ hash: string; size: number }>>;
}>;

/**
 * Record segments about to be uploaded, and return the keys already stored,
 * which need no upload. A pending row gets a new expiry; its locations stay,
 * and a revoked row gets them back. A segment key names its layout, so equal
 * keys declare equal locations. Two statements whatever the batch size, since
 * this runs under the project lock for up to `DEPLOY_UPLOAD_URLS_BATCH_LIMIT`
 * legacy assets.
 */
export async function registerPendingSegments(
  tx: DbOrTx,
  projectId: string,
  segments: ReadonlyArray<AssetSegmentDeclaration>,
): Promise<Set<string>> {
  const stored = new Set<string>();
  if (segments.length === 0) {
    return stored;
  }
  const ids: Array<string> = [];
  const keys: Array<string> = [];
  const segmentSizes: Array<number> = [];
  const locationKeys: Array<string> = [];
  const hashes: Array<string> = [];
  const offsets: Array<number> = [];
  const sizes: Array<number> = [];
  // One statement may not update a row twice, and equal keys declare equal segments.
  const unique = new Map<string, AssetSegmentDeclaration>();
  for (const segment of segments) {
    unique.set(segment.key, segment);
  }
  for (const segment of unique.values()) {
    ids.push(generateId('seg'));
    keys.push(segment.key);
    segmentSizes.push(segment.size);
    let offset = 0;
    for (const asset of segment.assets) {
      locationKeys.push(segment.key);
      hashes.push(asset.hash);
      offsets.push(offset);
      sizes.push(asset.size);
      offset += asset.size;
    }
  }
  const result = await tx.execute<{ key: string; state: 'pending' | 'stored' }>(sql`
    INSERT INTO asset_segments (id, project_id, key, size, state, expires_at)
    SELECT id, ${projectId}, key, size::bigint, 'pending',
      now() + make_interval(secs => ${PENDING_SEGMENT_SECONDS})
    FROM unnest(
      string_to_array(${ids.join(',')}, ','),
      string_to_array(${keys.join(',')}, ','),
      string_to_array(${segmentSizes.join(',')}, ',')
    ) AS declared(id, key, size)
    ON CONFLICT (project_id, key) DO UPDATE SET
      expires_at = CASE WHEN asset_segments.state = 'pending'
        THEN EXCLUDED.expires_at ELSE asset_segments.expires_at END
    RETURNING key, state
  `);
  for (const row of result.rows) {
    if (row.state === 'stored') {
      stored.add(row.key);
    }
  }
  await tx.execute(sql`
    INSERT INTO asset_locations (segment_id, project_id, hash, "offset", size)
    SELECT s.id, ${projectId}, declared.hash, declared."offset"::bigint, declared.size::bigint
    FROM unnest(
      string_to_array(${locationKeys.join(',')}, ','),
      string_to_array(${hashes.join(',')}, ','),
      string_to_array(${offsets.join(',')}, ','),
      string_to_array(${sizes.join(',')}, ',')
    ) AS declared(key, hash, "offset", size)
    JOIN asset_segments s ON s.project_id = ${projectId} AND s.key = declared.key
    WHERE s.state = 'pending'
    ON CONFLICT (segment_id, hash) DO NOTHING
  `);
  return stored;
}

/**
 * Register per-asset objects protected deployments already list as stored
 * segments, so new deploys reuse them. The listing proves an admission saw
 * each object. Run under the project lock, so each key names the row
 * registered here; one GC revoked gets its locations back first.
 */
export async function registerListedSegments(
  tx: DbOrTx,
  projectId: string,
  segments: ReadonlyArray<AssetSegmentDeclaration>,
): Promise<void> {
  if (segments.length === 0) {
    return;
  }
  await registerPendingSegments(tx, projectId, segments);
  const keys = segments.map((segment) => segment.key).join(',');
  await tx.execute(sql`
    UPDATE asset_segments SET state = 'stored', stored_at = now(), expires_at = NULL
    WHERE project_id = ${projectId} AND key = ANY(string_to_array(${keys}, ','))
      AND state = 'pending'
  `);
}

/**
 * Mark verified pending segments stored, unless GC revoked them meanwhile.
 * Matching by row id is what makes a check outside the lock enough: GC
 * deletes an object in the transaction that deletes its row, so a row that
 * survives still has its object, while a key may since name a new row whose
 * object was never uploaded. Revoking always removes a segment's locations,
 * so a pending row that still has them was not revoked, even if its
 * protection ran out since it was verified.
 */
async function markSegmentsStored(tx: DbOrTx, segmentIds: ReadonlyArray<string>): Promise<void> {
  if (segmentIds.length === 0) {
    return;
  }
  await tx.execute(sql`
    UPDATE asset_segments SET state = 'stored', stored_at = now(), expires_at = NULL
    WHERE id = ANY(string_to_array(${segmentIds.join(',')}, ','))
      AND state = 'pending'
      AND EXISTS (SELECT 1 FROM asset_locations l WHERE l.segment_id = asset_segments.id)
  `);
}

/** Where admission found every hash of a deployment, or the hashes it did not find stored. */
export type SegmentAdmission =
  | Readonly<{ locations: ReadonlyMap<string, AssetSegmentLocation>; missing?: undefined }>
  | Readonly<{ missing: ReadonlyArray<string>; locations?: undefined }>;

/**
 * Make a deploy's uploaded bytes part of its deployment. Under the project
 * lock GC takes, it marks stored the upload rows admission verified, finds the
 * newest stored location of every hash, and binds the deployment to exactly
 * those segments. That replaces whatever the deployment was bound to before:
 * the reused segments it was given at creation and segments a repack
 * superseded.
 *
 * When nothing is missing, every location returned is in a stored segment the
 * deployment is bound to, so GC keeps it until the deployment publishes its
 * index, which then names the same segments. When something is missing,
 * nothing is bound or replaced.
 */
export async function admitSegments(
  tx: DbOrTx,
  projectId: string,
  deploymentId: string,
  admission: Readonly<{
    /** Ids of pending upload rows whose objects the caller checked hold their declared bytes. */
    verified: ReadonlyArray<string>;
    /** Each hash the deployment serves and its size, or null when its paths disagree. */
    sizes: ReadonlyMap<string, number | null>;
  }>,
): Promise<SegmentAdmission> {
  await lockProject(tx, projectId);
  await markSegmentsStored(tx, admission.verified);
  const locations = await findAssetLocations(tx, projectId, admission.sizes.keys());
  const missing: Array<string> = [];
  const segmentIds = new Set<string>();
  for (const [hash, size] of admission.sizes) {
    const location = locations.get(hash);
    if (size === null || !location?.stored || location.size !== size) {
      missing.push(hash);
    } else {
      segmentIds.add(location.segmentId);
    }
  }
  if (missing.length > 0) {
    return { missing };
  }
  const ids = [...segmentIds].join(',');
  await tx.execute(sql`
    DELETE FROM deployment_segments
    WHERE deployment_id = ${deploymentId}
      AND NOT (segment_id = ANY(string_to_array(${ids}, ',')))
  `);
  await bindDeploymentSegments(tx, deploymentId, segmentIds);
  return { locations };
}

/**
 * Record that a deployment reads these segments, which protects them from GC
 * until it publishes its index. Deploys call it at creation for the stored
 * segments they reuse, so GC keeps them until `admitSegments` binds the
 * deployment's final set.
 */
export async function bindDeploymentSegments(
  tx: DbOrTx,
  deploymentId: string,
  segmentIds: Iterable<string>,
): Promise<void> {
  const ids = [...new Set(segmentIds)];
  if (ids.length === 0) {
    return;
  }
  await tx.execute(sql`
    INSERT INTO deployment_segments (deployment_id, segment_id)
    SELECT ${deploymentId}, id FROM unnest(string_to_array(${ids.join(',')}, ',')) AS bound(id)
    ON CONFLICT DO NOTHING
  `);
}

/**
 * Take segments out of use: preflight no longer finds their assets, no
 * admission binds them, and a re-upload of the same bytes may reuse their
 * keys. Returns their ids, for deleting their objects once nothing has
 * registered them again.
 */
export async function revokeSegments(
  tx: DbOrTx,
  projectId: string,
  keys: ReadonlyArray<string>,
): Promise<Array<string>> {
  if (keys.length === 0) {
    return [];
  }
  const result = await tx.execute<{ id: string }>(sql`
    WITH revoked AS (
      UPDATE asset_segments SET state = 'pending', stored_at = NULL, expires_at = now()
      WHERE project_id = ${projectId} AND key = ANY(string_to_array(${keys.join(',')}, ','))
      RETURNING id
    ),
    dropped AS (
      DELETE FROM asset_locations WHERE segment_id IN (SELECT id FROM revoked)
    )
    SELECT id FROM revoked
  `);
  return result.rows.map((row) => row.id);
}

/** Where each asset of the given segments is, by segment key and then hash. */
export async function segmentAssetLocations(
  db: DbOrTx,
  segmentIds: ReadonlyArray<string>,
): Promise<Map<string, Map<string, AssetLocation>>> {
  const bySegment = new Map<string, Map<string, AssetLocation>>();
  if (segmentIds.length === 0) {
    return bySegment;
  }
  const result = await db.execute<{
    key: string;
    hash: string;
    offset: number | string;
    size: number | string;
  }>(sql`
    SELECT s.key, l.hash, l.offset, l.size
    FROM asset_locations l
    JOIN asset_segments s ON s.id = l.segment_id
    WHERE l.segment_id = ANY(string_to_array(${segmentIds.join(',')}, ','))
  `);
  for (const row of result.rows) {
    let locations = bySegment.get(row.key);
    if (!locations) {
      locations = new Map();
      bySegment.set(row.key, locations);
    }
    locations.set(row.hash, { key: row.key, offset: Number(row.offset), size: Number(row.size) });
  }
  return bySegment;
}

/**
 * The keys of the project's segments GC may revoke unless a published index
 * names them: stored, or pending past their expiry, bound to no protected
 * deployment, and not the per-asset object of a hash a protected legacy
 * deployment lists in `asset_hashes`, whatever store it records there (see
 * design doc 0107). Legacy listings are expanded only when a candidate is a
 * per-asset key, since no other key can match one. Run under the project lock.
 */
export async function unboundSegmentKeys(tx: DbOrTx, projectId: string): Promise<Array<string>> {
  const unbound = await tx.execute<{ key: string }>(sql`
    SELECT s.key FROM asset_segments s
    WHERE s.project_id = ${projectId}
      AND (s.state = 'stored' OR s.expires_at <= now())
      AND NOT EXISTS (
        SELECT 1 FROM deployment_segments ds
        JOIN deployments d ON d.id = ds.deployment_id
        JOIN projects p ON p.id = d.project_id
        WHERE ds.segment_id = s.id AND ${PROTECTED_DEPLOYMENT}
      )
  `);
  const prefix = legacyAssetKey(projectId, '');
  const keys: Array<string> = [];
  const perAsset: Array<string> = [];
  for (const { key } of unbound.rows) {
    if (key.startsWith(prefix)) {
      perAsset.push(key);
    } else {
      keys.push(key);
    }
  }
  if (perAsset.length === 0) {
    return keys;
  }
  const unlisted = await tx.execute<{ key: string }>(sql`
    WITH listed AS (
      SELECT ${prefix} || (entry.value->>'hash') AS key
      FROM deployments d JOIN projects p ON p.id = d.project_id,
        jsonb_each(d.asset_hashes::jsonb) AS entry
      WHERE d.project_id = ${projectId} AND d.asset_index IS NULL AND d.asset_hashes IS NOT NULL
        AND ${PROTECTED_DEPLOYMENT}
    )
    SELECT candidate.key FROM unnest(string_to_array(${perAsset.join(',')}, ',')) AS candidate(key)
    WHERE NOT EXISTS (SELECT 1 FROM listed WHERE listed.key = candidate.key)
  `);
  for (const { key } of unlisted.rows) {
    keys.push(key);
  }
  return keys;
}

/** The protected deployments of the project that have published an index. */
export async function indexedProtectedDeployments(
  tx: DbOrTx,
  projectId: string,
): Promise<Array<string>> {
  const result = await tx.execute<{ id: string }>(sql`
    SELECT d.id FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.project_id = ${projectId} AND d.asset_index IS NOT NULL AND ${PROTECTED_DEPLOYMENT}
  `);
  return result.rows.map((row) => row.id);
}

/**
 * Delete the rows of the given segments that are still revoked, and return
 * their keys for the caller to delete from R2 in the same transaction, under
 * the project lock. A segment registered again since it was revoked has
 * locations and a later expiry, so it keeps its row and its object.
 */
export async function takeRevokedSegments(
  tx: DbOrTx,
  ids: ReadonlyArray<string>,
): Promise<Array<string>> {
  if (ids.length === 0) {
    return [];
  }
  const result = await tx.execute<{ key: string }>(sql`
    DELETE FROM asset_segments s
    WHERE s.id = ANY(string_to_array(${ids.join(',')}, ','))
      AND s.state = 'pending'
      AND s.expires_at <= now()
      AND NOT EXISTS (SELECT 1 FROM asset_locations l WHERE l.segment_id = s.id)
    RETURNING s.key
  `);
  return result.rows.map((row) => row.key);
}
