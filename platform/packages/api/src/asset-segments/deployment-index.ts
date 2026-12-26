/**
 * A deployment's asset index (design doc 0107): one immutable object listing
 * every path with its hash, size and location, written before the deployment
 * can be routed. The deployment row keeps only its digest and totals, the KV
 * shards dispatch reads are derived from it, and a Durable Object snapshot
 * binds the digest.
 */
import { sha256Hex } from '@void/deploy-core';
import { mapPool } from '@void/deploy-core/async';
import { and, eq } from 'drizzle-orm';
import {
  assetIndexShardCount,
  assetIndexShardKey,
  assetIndexShardOf,
  assetManifestKey,
  readAssetIndexHeader,
} from '../asset-index-records.ts';
import type {
  AssetFilePolicy,
  AssetIndexShardFile,
  AssetManifestKeyValue,
} from '../asset-index-records.ts';
import type { DbOrTx } from '../db/client.ts';
import { StaticAssetDisappearedError } from '../deploy/serving-assets.ts';
import { deployments } from '../schema.ts';
import type { AssetFilePolicies } from './file-policies.ts';
import type { AssetLocation } from './reader.ts';

/**
 * A path's entry: hash, size, then an index into `segments` (-1: deploy-local), offset, and an index
 * into `policies`.
 */
export type AssetIndexFile = readonly [
  path: string,
  hash: string,
  size: number,
  segment: number,
  offset: number,
  policy?: number,
];

export type DeploymentAssetIndex = Readonly<{
  v: 1;
  segments: ReadonlyArray<string>;
  policies?: ReadonlyArray<AssetFilePolicy>;
  files: ReadonlyArray<AssetIndexFile>;
}>;

/** Paths whose bytes live with the deployment, not in a segment: the cache buster. */
export function isDeployLocalAsset(path: string): boolean {
  return path.startsWith('/.void-deploy/');
}

export function deploymentAssetIndexKey(projectId: string, deploymentId: string): string {
  return `asset-indexes/${projectId}/${deploymentId}.json`;
}

/** The stored bytes of an index and their SHA-256, which a deployment records. */
export async function encodeDeploymentAssetIndex(
  index: DeploymentAssetIndex,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; digest: string }> {
  const bytes = new TextEncoder().encode(JSON.stringify(index));
  return { bytes, digest: await sha256Hex(bytes) };
}

export function buildDeploymentAssetIndex(
  manifest: Readonly<Record<string, Readonly<{ hash: string; size: number }>>>,
  locations: ReadonlyMap<string, AssetLocation>,
  filePolicies?: AssetFilePolicies,
): DeploymentAssetIndex {
  const segments: Array<string> = [];
  const segmentIndex = new Map<string, number>();
  const files: Array<AssetIndexFile> = [];
  for (const path of Object.keys(manifest).sort()) {
    const { hash, size } = manifest[path];
    if (isDeployLocalAsset(path)) {
      files.push([path, hash, size, -1, 0]);
      continue;
    }
    const location = locations.get(hash);
    if (!location) {
      throw new StaticAssetDisappearedError([hash]);
    }
    let index = segmentIndex.get(location.key);
    if (index === undefined) {
      index = segments.push(location.key) - 1;
      segmentIndex.set(location.key, index);
    }
    const policy = filePolicies?.files[path];
    files.push([
      path,
      hash,
      size,
      index,
      location.offset,
      ...(policy === undefined ? ([] as const) : ([policy] as const)),
    ]);
  }
  return {
    v: 1,
    segments,
    ...(filePolicies && { policies: filePolicies.policies }),
    files,
  };
}

/** The Cloudflare upload manifest of an index: path → hash and size. */
export function assetIndexManifest(index: DeploymentAssetIndex) {
  return Object.fromEntries(index.files.map(([path, hash, size]) => [path, { hash, size }]));
}

/** Where each segment-stored hash of an index is. */
export function assetIndexLocations(index: DeploymentAssetIndex): Map<string, AssetLocation> {
  const locations = new Map<string, AssetLocation>();
  for (const [, hash, size, segment, offset] of index.files) {
    if (segment >= 0) {
      locations.set(hash, { key: index.segments[segment], offset, size });
    }
  }
  return locations;
}

/** Dispatch's KV form of an index: a header and ~512-file shards. */
export function assetIndexKvEntries(
  deploymentId: string,
  index: DeploymentAssetIndex,
): Array<readonly [key: string, value: string]> {
  const served: Array<AssetIndexFile> = [];
  for (const file of index.files) {
    if (file[3] >= 0) {
      served.push(file);
    }
  }
  const count = assetIndexShardCount(served.length);
  const shards = Array.from({ length: count }, () => ({
    segments: [] as Array<string>,
    positions: new Map<number, number>(),
    policies: [] as Array<AssetFilePolicy>,
    policyPositions: new Map<number, number>(),
    files: {} as Record<string, AssetIndexShardFile>,
  }));
  for (const [path, hash, size, segment, offset, policy] of served) {
    const shard = shards[assetIndexShardOf(path, count)];
    let position = shard.positions.get(segment);
    if (position === undefined) {
      position = shard.segments.push(index.segments[segment]) - 1;
      shard.positions.set(segment, position);
    }
    if (policy === undefined || !index.policies) {
      shard.files[path] = [position, offset, size, hash];
      continue;
    }
    let policyPosition = shard.policyPositions.get(policy);
    if (policyPosition === undefined) {
      policyPosition = shard.policies.push(index.policies[policy]) - 1;
      shard.policyPositions.set(policy, policyPosition);
    }
    shard.files[path] = [position, offset, size, hash, policyPosition];
  }
  const entries: Array<readonly [string, string]> = [
    [assetManifestKey(deploymentId), JSON.stringify({ v: 2, shards: count })],
  ];
  for (const [number, shard] of shards.entries()) {
    entries.push([
      assetIndexShardKey(deploymentId, number),
      JSON.stringify({
        v: 1,
        segments: shard.segments,
        ...(index.policies && { policies: shard.policies }),
        files: shard.files,
      }),
    ]);
  }
  return entries;
}

/** How many KV writes run at once; each is a subrequest of the executor. */
const KV_WRITE_CONCURRENCY = 16;

/**
 * Store the index object and its KV shards, then record its digest and totals
 * on the deployment. The shards are written before the header, so a reader
 * that sees the header finds every shard.
 */
export async function publishDeploymentAssetIndex(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket; ROUTING: KVNamespace }>,
  db: DbOrTx,
  projectId: string,
  deploymentId: string,
  index: DeploymentAssetIndex,
): Promise<string> {
  const { bytes, digest } = await encodeDeploymentAssetIndex(index);
  await env.STATIC_ASSETS_R2.put(deploymentAssetIndexKey(projectId, deploymentId), bytes, {
    httpMetadata: { contentType: 'application/json' },
  });
  const [header, ...shards] = assetIndexKvEntries(deploymentId, index);
  await mapPool(shards, ([key, value]) => env.ROUTING.put(key, value), {
    concurrency: KV_WRITE_CONCURRENCY,
  });
  await env.ROUTING.put(header[0], header[1]);
  let bytesTotal = 0;
  for (const file of index.files) {
    bytesTotal += file[2];
  }
  await db
    .update(deployments)
    .set({ asset_index: digest, asset_count: index.files.length, asset_bytes: bytesTotal })
    .where(eq(deployments.id, deploymentId));
  return digest;
}

/** Rewrite the KV shards of a stored index, for a reader that found them missing. */
export async function republishAssetIndexKv(
  routing: KVNamespace,
  deploymentId: string,
  index: DeploymentAssetIndex,
): Promise<void> {
  const [header, ...shards] = assetIndexKvEntries(deploymentId, index);
  await mapPool(shards, ([key, value]) => routing.put(key, value), {
    concurrency: KV_WRITE_CONCURRENCY,
  });
  await routing.put(header[0], header[1]);
}

/**
 * Delete a deployment's asset index: its digest on the row, its KV shards,
 * then the header or the legacy map at `manifest:{id}`, then the index
 * object. The digest goes first, so a deployment that stays protected, say by
 * a bundle a later step fails to delete, no longer claims an index GC would
 * find missing; its bindings protect its segments instead. The header says
 * how many shards there are; when it is missing or unreadable, the index
 * object says, since it is written first and deleted last. So a caller needs
 * nothing but the id, even after a publish or a cleanup that stopped partway.
 */
export async function deleteDeploymentAssetIndex(
  env: Readonly<{ STATIC_ASSETS_R2: R2Bucket; ROUTING: KVNamespace }>,
  db: DbOrTx,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  await db
    .update(deployments)
    .set({ asset_index: null })
    .where(and(eq(deployments.id, deploymentId), eq(deployments.project_id, projectId)));
  const header = readAssetIndexHeader(
    await env.ROUTING.get<AssetManifestKeyValue>(assetManifestKey(deploymentId), 'json').catch(
      () => null,
    ),
  );
  let shards = header?.shards ?? 0;
  if (!header) {
    const object = await env.STATIC_ASSETS_R2.get(deploymentAssetIndexKey(projectId, deploymentId));
    const index = object && (await object.json<DeploymentAssetIndex>());
    shards = index ? assetIndexShardCount(index.files.filter((file) => file[3] >= 0).length) : 0;
  }
  await mapPool(
    Array.from({ length: shards }, (_, number) => assetIndexShardKey(deploymentId, number)),
    (key) => env.ROUTING.delete(key),
    { concurrency: KV_WRITE_CONCURRENCY },
  );
  await env.ROUTING.delete(assetManifestKey(deploymentId));
  await env.STATIC_ASSETS_R2.delete(deploymentAssetIndexKey(projectId, deploymentId));
}

export class AssetIndexMismatchError extends Error {
  constructor(deploymentId: string) {
    super(`The asset index of deployment ${deploymentId} is missing or does not match its digest.`);
    this.name = 'AssetIndexMismatchError';
  }
}

/**
 * How much of an index object GC reads first. Its `segments` list fits unless
 * the deployment reads thousands of objects, which only an older CLI's
 * per-asset uploads produce.
 */
const INDEX_SEGMENTS_READ_BYTES = 64 * 1024;

/**
 * The segment keys a deployment's index object lists, which are every object
 * the deployment serves. `segments` is written before `files`, so one ranged
 * read of the start usually holds it; a longer list is read whole. A missing
 * object throws, so GC revokes nothing it cannot account for.
 */
export async function readAssetIndexSegments(
  bucket: Pick<R2Bucket, 'get'>,
  projectId: string,
  deploymentId: string,
): Promise<ReadonlyArray<string>> {
  const key = deploymentAssetIndexKey(projectId, deploymentId);
  const start = await bucket.get(key, {
    range: { offset: 0, length: INDEX_SEGMENTS_READ_BYTES },
  });
  if (!start) {
    throw new AssetIndexMismatchError(deploymentId);
  }
  const text = await start.text();
  const end = text.indexOf(',"files":');
  if (end !== -1) {
    return (JSON.parse(`${text.slice(0, end)}}`) as Pick<DeploymentAssetIndex, 'segments'>)
      .segments;
  }
  const whole = await bucket.get(key);
  if (!whole) {
    throw new AssetIndexMismatchError(deploymentId);
  }
  return (await whole.json<DeploymentAssetIndex>()).segments;
}

/** Read an index and check it against the digest its deployment or snapshot recorded. */
export async function readDeploymentAssetIndex(
  bucket: Pick<R2Bucket, 'get'>,
  projectId: string,
  deploymentId: string,
  digest: string,
): Promise<DeploymentAssetIndex> {
  const object = await bucket.get(deploymentAssetIndexKey(projectId, deploymentId));
  const bytes = object ? new Uint8Array(await object.arrayBuffer()) : null;
  if (!bytes || (await sha256Hex(bytes)) !== digest) {
    throw new AssetIndexMismatchError(deploymentId);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as DeploymentAssetIndex;
}
