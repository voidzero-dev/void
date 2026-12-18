/**
 * Where a project's asset bytes live (design doc 0107).
 *
 * `asset_segments` has one row per R2 object of asset bytes, `asset_locations`
 * says where each asset hash sits inside one, and `deployment_segments` lists
 * the segments a deployment reads. Preflight, admission and garbage collection
 * are queries over these tables; none lists the bucket or parses a manifest.
 */
import { ASSET_SEGMENT_MAX_ASSETS } from '@void/deploy-core';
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
 * Where a segment is uploaded: named by the SHA-256 R2 checks its bytes
 * against, so equal keys hold equal bytes. A publish approval uploads under its
 * own prefix (see `approvalUploadPrefix`).
 */
export function assetSegmentKey(projectId: string, sha256: string, approvalId?: string): string {
  return approvalId === undefined
    ? `asset-segments/${projectId}/${sha256}`
    : `${approvalUploadPrefix(projectId, approvalId)}${sha256}`;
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
 * else an unexpired pending one. Hashes travel as one string parameter, since
 * a deployment may declare more hashes than PostgreSQL accepts parameters.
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
 * Every unexpired pending segment holding a hash that no stored segment holds.
 * Two deploys may pack the same asset into different segments, and either may
 * never finish its upload, so admission checks them all rather than the
 * newest. With `approvalId`, only that approval's uploads; without, none of
 * any approval's.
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
      AND NOT EXISTS (
        SELECT 1
        FROM asset_locations held
        JOIN asset_segments stored ON stored.id = held.segment_id
        WHERE held.project_id = l.project_id
          AND held.hash = l.hash
          AND stored.state = 'stored'
      )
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

/** A presign declared a key with other assets, offsets or size than it already holds. */
export class SegmentLayoutConflictError extends Error {
  constructor(key: string) {
    super(
      `Segment ${key.slice(key.lastIndexOf('/') + 1)} was already declared with different assets. Equal bytes hold equal assets, so declare it as before or upload these assets in another segment.`,
    );
    this.name = 'SegmentLayoutConflictError';
  }
}

/**
 * Record segments about to be uploaded, and return the keys already stored,
 * which need no upload. A pending row gets a new expiry. A key's layout is
 * fixed once declared: one that already has locations must be declared with
 * the same assets at the same offsets, or this throws
 * `SegmentLayoutConflictError`, so bytes checked as one layout are never read
 * as another. A revoked row has none, and takes the new layout. Three
 * statements whatever the batch size, since this runs under the project lock
 * for up to `DEPLOY_UPLOAD_URLS_BATCH_LIMIT` legacy assets.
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
  // One statement may not update a row twice, and equal keys hold equal bytes.
  const unique = new Map<string, AssetSegmentDeclaration>();
  for (const segment of segments) {
    const before = unique.get(segment.key);
    if (before && !sameLayout(segmentLayout(before), before.size, segment)) {
      throw new SegmentLayoutConflictError(segment.key);
    }
    unique.set(segment.key, segment);
  }
  const existing = await tx.execute<{
    key: string;
    segment_size: number | string;
    hash: string | null;
    offset: number | string | null;
    size: number | string | null;
  }>(sql`
    SELECT s.key, s.size AS segment_size, l.hash, l."offset", l.size
    FROM asset_segments s LEFT JOIN asset_locations l ON l.segment_id = s.id
    WHERE s.project_id = ${projectId}
      AND s.key = ANY(string_to_array(${[...unique.keys()].join(',')}, ','))
  `);
  const held = new Map<string, Readonly<{ size: number; layout: Map<string, string> }>>();
  for (const row of existing.rows) {
    let segment = held.get(row.key);
    if (!segment) {
      segment = { size: Number(row.segment_size), layout: new Map() };
      held.set(row.key, segment);
    }
    if (row.hash !== null) {
      segment.layout.set(row.hash, `${Number(row.offset)}:${Number(row.size)}`);
    }
  }
  for (const segment of unique.values()) {
    const before = held.get(segment.key);
    if (before && !sameLayout(before.layout, before.size, segment)) {
      throw new SegmentLayoutConflictError(segment.key);
    }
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

/** Each asset of a declaration, by hash, as `offset:size`. */
function segmentLayout(segment: AssetSegmentDeclaration): Map<string, string> {
  const layout = new Map<string, string>();
  let offset = 0;
  for (const asset of segment.assets) {
    layout.set(asset.hash, `${offset}:${asset.size}`);
    offset += asset.size;
  }
  return layout;
}

/**
 * Whether a declaration matches a key's size and locations. A key without
 * locations (revoked, or not yet given any) takes any layout of its size.
 */
function sameLayout(
  layout: ReadonlyMap<string, string>,
  size: number,
  segment: AssetSegmentDeclaration,
): boolean {
  if (size !== segment.size) {
    return false;
  }
  if (layout.size === 0) {
    return true;
  }
  const declared = segmentLayout(segment);
  if (declared.size !== layout.size) {
    return false;
  }
  for (const [hash, place] of declared) {
    if (layout.get(hash) !== place) {
      return false;
    }
  }
  return true;
}

/** Mark verified pending segments stored. */
export async function markSegmentsStored(
  tx: DbOrTx,
  segmentIds: ReadonlyArray<string>,
): Promise<void> {
  if (segmentIds.length === 0) {
    return;
  }
  await tx.execute(sql`
    UPDATE asset_segments SET state = 'stored', stored_at = now(), expires_at = NULL
    WHERE id = ANY(string_to_array(${segmentIds.join(',')}, ',')) AND state = 'pending'
  `);
}

/** Record that a deployment reads these segments, which protects them from GC. */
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
 * Revoke every segment of the project that is stored, or pending past its
 * expiry, and that no protected deployment reads, and return them for the
 * caller to delete with `takeRevokedSegments`. Revoking removes
 * their locations, so once this commits no preflight skips their assets and no
 * admission binds them, even while the R2 delete is still running or after it
 * fails. A revoked segment stays an expired pending row, which the next run
 * takes again. Run under the project lock, so no admission binds a segment in
 * between. Protected deployments are the ones every other collector keeps:
 * retained, holding a stored bundle, active, or not yet terminal.
 */
export async function revokeUnreferencedSegments(
  tx: DbOrTx,
  projectId: string,
): Promise<Array<Readonly<{ id: string; key: string }>>> {
  const result = await tx.execute<{ id: string; key: string }>(sql`
    WITH revoked AS (
      UPDATE asset_segments s SET state = 'pending', stored_at = NULL, expires_at = now()
      WHERE s.project_id = ${projectId}
        AND (s.state = 'stored' OR s.expires_at <= now())
        AND NOT EXISTS (
          SELECT 1 FROM deployment_segments ds
          JOIN deployments d ON d.id = ds.deployment_id
          JOIN projects p ON p.id = d.project_id
          WHERE ds.segment_id = s.id
            AND (d.retained OR d.bundle_stored OR d.id = p.active_deployment_id
              OR d.status NOT IN ('live', 'failed', 'canceled'))
        )
      RETURNING s.id, s.key
    ),
    dropped AS (
      DELETE FROM asset_locations WHERE segment_id IN (SELECT id FROM revoked)
    )
    SELECT id, key FROM revoked
  `);
  return result.rows;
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
