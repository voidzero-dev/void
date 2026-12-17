/**
 * The KV form of a deployment's asset index (design doc 0107), shared by the
 * API, which writes it, and dispatch, which reads it.
 *
 * `manifest:{deploymentId}` holds a header naming the shard count, and each
 * `manifest:{deploymentId}:{n}` holds about `ASSET_INDEX_SHARD_FILES` files,
 * placed by FNV-1a of the path. Every key is written once, before the
 * deployment can be routed, and never changes, so readers may cache them for
 * the life of an isolate. Deployments from before segments keep a plain
 * path → `!hash` map at `manifest:{deploymentId}`.
 */
import { isRecord } from '@void/deploy-core';

/** Files per KV shard: small enough to parse on a cache miss, few enough keys. */
export const ASSET_INDEX_SHARD_FILES = 512;

/** `manifest:{deploymentId}` of a deployment whose index is sharded. */
export type AssetIndexHeader = Readonly<{ v: 2; shards: number }>;

/** Where one file's bytes are: an index into `segments`, then offset, size and asset hash. */
export type AssetIndexShardFile = readonly [
  segment: number,
  offset: number,
  size: number,
  hash: string,
];

/** One `manifest:{deploymentId}:{n}`. `segments` holds the R2 keys its files read. */
export type AssetIndexShard = Readonly<{
  v: 1;
  segments: ReadonlyArray<string>;
  files: Readonly<Record<string, AssetIndexShardFile>>;
}>;

export function assetManifestKey(deploymentId: string): string {
  return `manifest:${deploymentId}`;
}

export function assetIndexShardKey(deploymentId: string, shard: number): string {
  return `manifest:${deploymentId}:${shard}`;
}

export function assetIndexShardCount(files: number): number {
  return Math.max(1, Math.ceil(files / ASSET_INDEX_SHARD_FILES));
}

/** FNV-1a over the path's UTF-16 code units, so both Workers place a path alike. */
export function assetIndexShardOf(path: string, shards: number): number {
  let hash = 0x81_1c_9d_c5;
  for (let index = 0; index < path.length; index++) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  return (hash >>> 0) % shards;
}

/** The header, or null when the value is a legacy path → hash map. */
export function readAssetIndexHeader(value: unknown): AssetIndexHeader | null {
  return isRecord(value) &&
    value.v === 2 &&
    Number.isSafeInteger(value.shards) &&
    (value.shards as number) > 0
    ? (value as AssetIndexHeader)
    : null;
}

function isShardFile(value: unknown, segments: number): value is AssetIndexShardFile {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    Number.isSafeInteger(value[0]) &&
    value[0] >= 0 &&
    value[0] < segments &&
    Number.isSafeInteger(value[1]) &&
    value[1] >= 0 &&
    Number.isSafeInteger(value[2]) &&
    value[2] >= 0 &&
    typeof value[3] === 'string'
  );
}

export function readAssetIndexShard(raw: string): AssetIndexShard | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    !Array.isArray(value.segments) ||
    !value.segments.every((key) => typeof key === 'string') ||
    !isRecord(value.files)
  ) {
    return null;
  }
  const segments = value.segments.length;
  for (const path in value.files) {
    if (!isShardFile(value.files[path], segments)) {
      return null;
    }
  }
  return value as AssetIndexShard;
}
