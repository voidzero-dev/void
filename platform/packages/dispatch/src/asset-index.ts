/**
 * A deployment's asset index: which files it has and where their bytes are.
 *
 * Deployments from before asset segments keep one path → hash map at
 * `manifest:{deploymentId}`, which can reach megabytes, so an isolate keeps
 * only as many as fit a character budget. Newer deployments split the index
 * into KV shards (design doc 0107) whose keys never change, so parsed shards
 * are kept per isolate and a request parses at most the few shards its
 * candidate paths fall in.
 */
import { isolateCache } from '@void/deploy-core/async';
import type { IsolateCache } from '@void/deploy-core/async';
import {
  assetIndexShardKey,
  assetIndexShardOf,
  assetManifestKey,
  parseAssetIndexHeader,
  readAssetIndexShard,
} from '@voidcloud/api/asset-index-records';
import type { AssetIndexHeader, AssetIndexShard } from '@voidcloud/api/asset-index-records';
import { readServingAssetManifest } from '@voidcloud/api/routing-records';
import type { Env } from './env.ts';
import { resolveStaticPath, safeDecodePathname } from './static.ts';
import type { AssetConfig } from './static.ts';
import { DispatchTimeoutError, StaticAssetBudget, withDelayedHedge } from './with-timeout.ts';

export const STATIC_ASSET_HEDGE_DELAY_MS = 1000;
// Shard and header keys are written once and never change.
const ASSET_INDEX_SHARD_CACHE_TTL = 86_400;
// A parsed 512-file shard keeps about 135 KB alive (40-character paths, see
// asset-index.bench.test.ts), so this holds about 17 MB.
const ASSET_INDEX_SHARD_ENTRIES = 128;
const ASSET_INDEX_HEADER_ENTRIES = 1024;

export class StaticAssetReadError extends Error {
  constructor(cause: unknown) {
    super('Static asset storage read failed', { cause });
    this.name = 'StaticAssetReadError';
  }
}

export function staticAssetHedgeDelayMs(timeoutMs: number): number {
  return timeoutMs > 0 && Number.isFinite(timeoutMs)
    ? Math.min(STATIC_ASSET_HEDGE_DELAY_MS, timeoutMs / 2)
    : 0;
}

/** Where one file's bytes are. */
export type DeploymentAsset = Readonly<{
  /** A legacy manifest's value (`!`-prefixed for R2), or a segmented file's asset hash. */
  hash: string;
  /** For a sharded index: the file is `size` bytes at `offset` of the R2 object `key`. */
  segment?: Readonly<{ key: string; offset: number; size: number }>;
}>;

/** `resolveStaticPath`'s answer, with where the resolved file's bytes are. */
export type ResolvedDeploymentAsset = Readonly<{
  path: string;
  asset: DeploymentAsset;
  redirect?: string;
  notFound?: boolean;
  spa?: boolean;
}>;

export interface DeploymentAssetIndex {
  /** What the index's reads share; the caller's read of the resolved file belongs to it too. */
  readonly budget: StaticAssetBudget;
  /** Resolve a request pathname the way Cloudflare Workers Assets would. */
  resolve(pathname: string, config: AssetConfig): Promise<ResolvedDeploymentAsset | null>;
  /** The file at exactly `path` (a decoded on-disk path), if the deployment has one. */
  file(path: string): Promise<DeploymentAsset | undefined>;
}

/**
 * What a deployment's `manifest:{id}` key holds: a sharded index's shard
 * count, or a legacy map. Neither changes once routing points at it (an
 * operator asset migration keeps a legacy map's files), so both are kept.
 */
type AssetIndexHead =
  | Readonly<{ shards: number }>
  | Readonly<{ manifest: Record<string, string>; length: number }>;

// A parsed legacy map takes about 1.7 bytes of heap per character of JSON
// (around 100 bytes per asset), so legacy maps together keep at most this many
// characters, about 28 MB of a 128 MB isolate.
const LEGACY_MANIFEST_CACHE_CHARACTERS = 16 * 1024 * 1024;

/** Per ROUTING binding, so each environment reads its own keys. */
const assetIndexCaches = new WeakMap<
  KVNamespace,
  Readonly<{
    heads: IsolateCache<string, AssetIndexHead>;
    // Parsed shards by `${deploymentId}:${n}`.
    shards: IsolateCache<string, AssetIndexShard>;
  }>
>();

function assetIndexCachesFor(routing: KVNamespace) {
  let caches = assetIndexCaches.get(routing);
  if (!caches) {
    caches = {
      heads: isolateCache({
        max: ASSET_INDEX_HEADER_ENTRIES,
        ttlMs: ASSET_INDEX_SHARD_CACHE_TTL * 1000,
        weight: {
          of: (head) => ('length' in head ? head.length : 0),
          max: LEGACY_MANIFEST_CACHE_CHARACTERS,
        },
      }),
      shards: isolateCache({ max: ASSET_INDEX_SHARD_ENTRIES }),
    };
    assetIndexCaches.set(routing, caches);
  }
  return caches;
}

/** Thrown inside a cache load so a deployment without an index is not cached. */
class MissingAssetIndex extends Error {}

/** One request's reads of one deployment's index keys, sharing its time budget. */
type AssetIndexReader = Readonly<{
  env: Env;
  projectId: string;
  deploymentId: string;
  budget: StaticAssetBudget;
}>;

/**
 * Read one index key with the static-asset hedge and deadline. Failures are
 * logged under the events the single manifest read always used, and become
 * `StaticAssetReadError` unless they are timeouts.
 */
async function readAssetIndexKey<T>(
  reader: AssetIndexReader,
  key: string,
  cacheTtl: number,
  parse: (raw: string | null) => T,
): Promise<T> {
  const { env, projectId, deploymentId } = reader;
  let hedgeDelayMs = 0;
  try {
    const timeoutMs = reader.budget.remaining();
    hedgeDelayMs = staticAssetHedgeDelayMs(timeoutMs);
    const raw = await withDelayedHedge(() => env.ROUTING.get(key, { cacheTtl }), {
      delayMs: hedgeDelayMs,
      timeoutMs,
      label: 'static-asset',
      onHedge: () => {
        console.warn(
          JSON.stringify({
            event: 'wfp-asset-manifest-read-hedge',
            projectId,
            deploymentId,
            key,
            delayMs: hedgeDelayMs,
            ts: Date.now(),
          }),
        );
      },
    });
    return parse(raw);
  } catch (error) {
    if (error instanceof MissingAssetIndex) {
      throw error;
    }
    console.error(
      JSON.stringify({
        event:
          error instanceof DispatchTimeoutError
            ? 'wfp-asset-manifest-timeout'
            : 'wfp-asset-manifest-read-error',
        projectId,
        deploymentId,
        key,
        error:
          error instanceof DispatchTimeoutError
            ? undefined
            : error instanceof Error
              ? error.message
              : String(error),
        ts: Date.now(),
      }),
    );
    if (error instanceof DispatchTimeoutError) {
      throw error;
    }
    throw new StaticAssetReadError(error);
  }
}

class LegacyAssetIndex implements DeploymentAssetIndex {
  readonly budget: StaticAssetBudget;
  readonly #manifest: Record<string, string>;

  constructor(budget: StaticAssetBudget, manifest: Record<string, string>) {
    this.budget = budget;
    this.#manifest = manifest;
  }

  async resolve(pathname: string, config: AssetConfig): Promise<ResolvedDeploymentAsset | null> {
    const resolved = resolveStaticPath(pathname, this.#manifest, config);
    if (!resolved) {
      return null;
    }
    const { hash, ...rest } = resolved;
    return { ...rest, asset: { hash } };
  }

  async file(path: string): Promise<DeploymentAsset | undefined> {
    return Object.hasOwn(this.#manifest, path) ? { hash: this.#manifest[path] } : undefined;
  }
}

class ShardedAssetIndex implements DeploymentAssetIndex {
  readonly budget: StaticAssetBudget;
  readonly #reader: AssetIndexReader;
  readonly #shardCount: number;
  // This request's shards, so an isolate-wide eviction mid-request cannot force a re-read.
  readonly #shards = new Map<number, AssetIndexShard>();

  constructor(reader: AssetIndexReader, shardCount: number) {
    this.budget = reader.budget;
    this.#reader = reader;
    this.#shardCount = shardCount;
  }

  /**
   * Run `resolveStaticPath` over a view of the loaded shards. A path whose
   * shard is not loaded reads as absent and marks that shard as needed; when
   * any was needed, load them and run again. `resolveStaticPath` asks for a
   * fixed sequence of paths and stops at the first present one, so the second
   * run needs nothing new, and the answer is the one the whole map would give.
   */
  async resolve(pathname: string, config: AssetConfig): Promise<ResolvedDeploymentAsset | null> {
    // Most requests name a file exactly: read its shard alone before asking for the rest.
    await this.#load([assetIndexShardOf(pathname, this.#shardCount)]);
    const needed = new Set<number>();
    const view = new Proxy<Record<string, string>>(
      {},
      {
        get: (_target, path) => {
          if (typeof path !== 'string') {
            return undefined;
          }
          const index = assetIndexShardOf(path, this.#shardCount);
          const shard = this.#shards.get(index);
          if (!shard) {
            needed.add(index);
            return undefined;
          }
          return Object.hasOwn(shard.files, path) ? shard.files[path][3] : undefined;
        },
      },
    );
    for (;;) {
      needed.clear();
      const resolved = resolveStaticPath(pathname, view, config);
      if (needed.size === 0) {
        const asset = resolved && this.#asset(resolved.path);
        if (!asset) {
          return null;
        }
        const { hash: _hash, ...rest } = resolved;
        return { ...rest, asset };
      }
      await this.#load([...needed]);
    }
  }

  async file(path: string): Promise<DeploymentAsset | undefined> {
    await this.#load([assetIndexShardOf(path, this.#shardCount)]);
    return this.#asset(path);
  }

  /** The file at `path` in the shards this request loaded. */
  #asset(path: string): DeploymentAsset | undefined {
    const shard = this.#shards.get(assetIndexShardOf(path, this.#shardCount));
    if (!shard || !Object.hasOwn(shard.files, path)) {
      return undefined;
    }
    const [segment, offset, size, hash] = shard.files[path];
    return { hash, segment: { key: shard.segments[segment], offset, size } };
  }

  async #load(indexes: ReadonlyArray<number>): Promise<void> {
    const { deploymentId } = this.#reader;
    await Promise.all(
      indexes.map(async (index) => {
        if (this.#shards.has(index)) {
          return;
        }
        const shard = await assetIndexCachesFor(this.#reader.env.ROUTING).shards.get(
          `${deploymentId}:${index}`,
          () =>
            readAssetIndexKey(
              this.#reader,
              assetIndexShardKey(deploymentId, index),
              ASSET_INDEX_SHARD_CACHE_TTL,
              (raw) => {
                // The header is written after every shard, so a missing shard is
                // a storage failure, not a file the deployment lacks.
                if (raw === null) {
                  throw new Error('Missing asset index shard');
                }
                return readAssetIndexShard(raw);
              },
            ),
        );
        this.#shards.set(index, shard);
      }),
    );
  }
}

/**
 * Open a deployment's asset index, or null when it has none. Reading the
 * index and the shards a lookup needs share `timeoutMs`. Throws
 * `DispatchTimeoutError` or `StaticAssetReadError`, from here or from a lookup.
 *
 * `cacheTtl` applies to the `manifest:{deploymentId}` read, where KV also
 * caches a miss; shard keys exist before their header, so they always use a
 * long TTL.
 */
export async function openDeploymentAssetIndex(
  env: Env,
  deploymentId: string,
  projectId: string,
  timeoutMs: number,
  cacheTtl = 86_400,
): Promise<DeploymentAssetIndex | null> {
  const reader: AssetIndexReader = {
    env,
    projectId,
    deploymentId,
    budget: new StaticAssetBudget(timeoutMs),
  };
  let head: AssetIndexHead;
  try {
    head = await assetIndexCachesFor(env.ROUTING).heads.get(deploymentId, () =>
      readAssetIndexKey(reader, assetManifestKey(deploymentId), cacheTtl, (raw) => {
        // A missing key may be a write that has not reached this location yet.
        if (raw === null) {
          throw new MissingAssetIndex();
        }
        const manifest = readServingAssetManifest(raw);
        if (manifest) {
          return { manifest, length: raw.length };
        }
        const header = parseAssetIndexHeaderOrNull(raw);
        if (!header) {
          throw new Error('Invalid persisted serving manifest');
        }
        return { shards: header.shards };
      }),
    );
  } catch (error) {
    if (error instanceof MissingAssetIndex) {
      return null;
    }
    throw error;
  }
  return 'shards' in head
    ? new ShardedAssetIndex(reader, head.shards)
    : new LegacyAssetIndex(reader.budget, head.manifest);
}

function parseAssetIndexHeaderOrNull(raw: string): AssetIndexHeader | null {
  try {
    return parseAssetIndexHeader(raw);
  } catch {
    return null;
  }
}

/**
 * Resolve `pathname` against the routed deployment, and with `findRecent` (for
 * a hashed asset) against other recent deployments: first what the path names
 * here, clean URLs and their redirects included, then `findRecent`, and only
 * then the page `not_found_handling` serves for a missing path. That page can
 * be in a shard of its own, and failing to read it must not hide the asset.
 */
export async function resolveDeploymentAsset(
  assetIndex: DeploymentAssetIndex,
  pathname: string,
  config: AssetConfig,
  findRecent?: () => Promise<Response | null>,
): Promise<{ recent: Response } | { resolved: ResolvedDeploymentAsset | null }> {
  if (findRecent) {
    const named = await assetIndex.resolve(pathname, { ...config, not_found_handling: 'none' });
    if (named) {
      return { resolved: named };
    }
    const recent = await assetIndex.budget.exclude(findRecent);
    if (recent) {
      return { recent };
    }
  }
  return { resolved: await assetIndex.resolve(pathname, config) };
}

/** A file a request pathname names exactly. */
export type ListedDeploymentAsset = Readonly<{ path: string; asset: DeploymentAsset }>;

/**
 * The file `pathname` names exactly. Index keys are decoded on-disk paths but
 * request pathnames stay percent-encoded, so try the raw path, then the decoded
 * one (a file named `oxc masthead.riv` requested as `oxc%20masthead.riv`).
 */
export async function findListedAsset(
  assetIndex: DeploymentAssetIndex,
  pathname: string,
): Promise<ListedDeploymentAsset | null> {
  const asset = await assetIndex.file(pathname);
  if (asset) {
    return { path: pathname, asset };
  }
  const decoded = safeDecodePathname(pathname);
  const decodedAsset = decoded === pathname ? undefined : await assetIndex.file(decoded);
  return decodedAsset ? { path: decoded, asset: decodedAsset } : null;
}
