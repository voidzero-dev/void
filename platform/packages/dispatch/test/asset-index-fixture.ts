import {
  assetIndexShardCount,
  assetIndexShardKey,
  assetIndexShardOf,
  assetManifestKey,
} from '@voidcloud/api/asset-index-records';
import type {
  AssetFilePolicy,
  AssetIndexShard,
  AssetIndexShardFile,
} from '@voidcloud/api/asset-index-records';
import { vi } from 'vite-plus/test';
import type { Env } from '../src/env.ts';

/** KV and R2 contents of a project's deployments, as the API writes them. */
export type AssetStore = Readonly<{
  kv: Map<string, string>;
  r2: Map<string, string>;
}>;

export function createAssetStore(): AssetStore {
  return { kv: new Map(), r2: new Map() };
}

/** A stand-in for the 64-hex-digit BLAKE3 asset hash: unique per content. */
export function fakeAssetHash(content: string): string {
  let digest = '';
  for (let round = 0; round < 8; round++) {
    let hash = 0x81_1c_9d_c5 ^ round;
    for (let index = 0; index < content.length; index++) {
      hash = Math.imul(hash ^ content.charCodeAt(index), 0x01_00_01_93);
    }
    digest += (hash >>> 0).toString(16).padStart(8, '0');
  }
  return digest;
}

/**
 * Write a deployment the way an older platform did: one `manifest:{id}` map of
 * path → `!hash`, each file its own R2 object.
 */
export function writeLegacyDeployment(
  store: AssetStore,
  projectId: string,
  deploymentId: string,
  files: Readonly<Record<string, string>>,
): void {
  const manifest: Record<string, string> = {};
  for (const [path, content] of Object.entries(files)) {
    const hash = fakeAssetHash(content);
    manifest[path] = `!${hash}`;
    store.r2.set(`assets/${projectId}/${hash}`, content);
  }
  store.kv.set(assetManifestKey(deploymentId), JSON.stringify(manifest));
}

/**
 * Write a deployment the way the executor does (design doc 0107): files
 * concatenated into segments of about `segmentBytes`, KV shards placed by
 * `assetIndexShardOf`, then the header.
 */
export function writeShardedDeployment(
  store: AssetStore,
  projectId: string,
  deploymentId: string,
  files: Readonly<Record<string, string>>,
  layout: Readonly<{
    shards?: number;
    segmentBytes?: number;
    /** What each file is sent with. Absent for a deployment from before the API stored it. */
    policies?: Readonly<{
      policies: ReadonlyArray<AssetFilePolicy>;
      files: Readonly<Record<string, number>>;
    }>;
  }> = {},
): void {
  const paths = Object.keys(files).sort();
  const shardCount = layout.shards ?? assetIndexShardCount(paths.length);
  const segmentBytes = layout.segmentBytes ?? 8 * 1024 * 1024;
  // Pack files in path order into segments of about `segmentBytes`.
  const segments: Array<string> = [''];
  const placements: Array<{ segment: number; offset: number; size: number }> = [];
  for (const path of paths) {
    const content = files[path];
    let last = segments.length - 1;
    if (segments[last].length > 0 && segments[last].length + content.length > segmentBytes) {
      last = segments.push('') - 1;
    }
    placements.push({ segment: last, offset: segments[last].length, size: content.length });
    segments[last] += content;
  }
  const segmentKeys = segments.map((bytes) => {
    const key = `asset-segments/${projectId}/${fakeAssetHash(bytes)}`;
    store.r2.set(key, bytes);
    return key;
  });

  const shards = Array.from({ length: shardCount }, () => ({
    segments: [] as Array<string>,
    files: {} as Record<string, AssetIndexShardFile>,
  }));
  for (const [index, path] of paths.entries()) {
    const shard = shards[assetIndexShardOf(path, shardCount)];
    const { segment, offset, size } = placements[index];
    let segmentIndex = shard.segments.indexOf(segmentKeys[segment]);
    if (segmentIndex === -1) {
      segmentIndex = shard.segments.push(segmentKeys[segment]) - 1;
    }
    const policy = layout.policies?.files[path];
    shard.files[path] =
      policy === undefined
        ? [segmentIndex, offset, size, fakeAssetHash(files[path])]
        : [segmentIndex, offset, size, fakeAssetHash(files[path]), policy];
  }
  for (const [index, shard] of shards.entries()) {
    const value: AssetIndexShard = {
      v: 1,
      ...shard,
      ...(layout.policies && { policies: layout.policies.policies }),
    };
    store.kv.set(assetIndexShardKey(deploymentId, index), JSON.stringify(value));
  }
  store.kv.set(assetManifestKey(deploymentId), JSON.stringify({ v: 2, shards: shardCount }));
}

export type AssetStoreRead = Readonly<{
  key: string;
  cacheTtl?: number;
  range?: Readonly<{ offset: number; length: number }>;
}>;

/**
 * Dispatch bindings over `store`. Every other ROUTING key returns `routing`.
 * `kvReads` and `r2Reads` record each read of a deployment index or object.
 */
export function createAssetStoreEnv(
  store: AssetStore,
  routing: Readonly<Record<string, unknown>>,
  workerResponse: () => Response = () => new Response('Not Found', { status: 404 }),
) {
  const kvReads: Array<AssetStoreRead> = [];
  const r2Reads: Array<AssetStoreRead> = [];
  const r2Get = vi.fn(
    async (key: string, options?: { range?: { offset: number; length: number } }) => {
      r2Reads.push({ key, range: options?.range });
      const stored = store.r2.get(key);
      if (stored === undefined) {
        return null;
      }
      const body = options?.range
        ? stored.slice(options.range.offset, options.range.offset + options.range.length)
        : stored;
      return {
        // A stream, as R2 returns, which a `Response` and `readText` both take.
        body: new Response(body).body,
        size: stored.length,
        httpEtag: '"r2-etag"',
        httpMetadata: {},
        text: async () => body,
      };
    },
  );
  const env = {
    ROUTING: {
      get: async (key: string, options?: { cacheTtl?: number }) => {
        if (key.startsWith('manifest:')) {
          kvReads.push({ key, cacheTtl: options?.cacheTtl });
          return store.kv.get(key) ?? null;
        }
        return JSON.stringify(routing);
      },
    },
    DISPATCH: {
      get: () => ({ fetch: async () => workerResponse() }),
    },
    STATIC_ASSETS_R2: { get: r2Get },
    STATIC_ASSETS: { getWithMetadata: async () => ({ value: null, metadata: null }) },
    ANALYTICS: { writeDataPoint: () => {} },
    LOGS: { writeDataPoint: () => {} },
  } as unknown as Env;
  return { env, kvReads, r2Reads };
}
