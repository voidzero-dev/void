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
import type { FilePolicy } from '@void/edge';

/** Files per KV shard: small enough to parse on a cache miss, few enough keys. */
export const ASSET_INDEX_SHARD_FILES = 512;

/** `manifest:{deploymentId}` of a deployment whose index is sharded. */
export type AssetIndexHeader = Readonly<{ v: 2; shards: number }>;

/** What `manifest:{deploymentId}` holds: a header, or a pre-segment path → `!hash` map. */
export type AssetManifestKeyValue = AssetIndexHeader | Readonly<Record<string, string>>;

/** Where one file's bytes are: an index into `segments`, then offset, size and asset hash. */
export type AssetIndexShardFile = readonly [
  segment: number,
  offset: number,
  size: number,
  hash: string,
  /** An index into the shard's `policies`. Absent on a deployment from before they were stored. */
  policy?: number,
];

/** What a file is sent with. Only a fingerprinted one is still served after a later deploy. */
export type AssetFilePolicy = Readonly<{ fingerprinted: boolean; headers: FilePolicy }>;

/** One `manifest:{deploymentId}:{n}`. `segments` holds the R2 keys its files read. */
export type AssetIndexShard = Readonly<{
  v: 1;
  segments: ReadonlyArray<string>;
  policies?: ReadonlyArray<AssetFilePolicy>;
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

/**
 * The header, or null when the value is a legacy path → hash map. Paths start
 * with `/`, so only a header has a `v` key.
 */
export function readAssetIndexHeader(value: AssetManifestKeyValue | null): AssetIndexHeader | null {
  return value !== null && value.v === 2 ? (value as AssetIndexHeader) : null;
}

/** The header in a raw `manifest:{deploymentId}` value, or null for a legacy map. */
export function parseAssetIndexHeader(raw: string): AssetIndexHeader | null {
  return readAssetIndexHeader(JSON.parse(raw) as AssetManifestKeyValue);
}

/** Shards are written once by the API and never change, so they are typed, not checked. */
export function readAssetIndexShard(raw: string): AssetIndexShard {
  return JSON.parse(raw) as AssetIndexShard;
}
