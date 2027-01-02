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
import { findDeployFile } from '@void/edge';
import type { DeployFileList } from '@void/edge';
import {
  assetIndexShardKey,
  assetIndexShardOf,
  assetManifestKey,
  parseAssetIndexHeader,
  readAssetIndexShard,
} from '@voidcloud/api/asset-index-records';
import type {
  AssetFilePolicy,
  AssetIndexHeader,
  AssetIndexShard,
} from '@voidcloud/api/asset-index-records';
import { readServingAssetManifest } from '@voidcloud/api/routing-records';
import type { Env } from './env.ts';
import { resolveStaticPath, safeDecodePathname } from './static.ts';
import type { AssetConfig } from './static.ts';
import { DispatchTimeoutError, withDelayedHedge } from './with-timeout.ts';
import type { StaticAssetBudget } from './with-timeout.ts';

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
  /** What the deploy worked out. Absent for one from before it did. */
  policy?: AssetFilePolicy;
}>;

/** `resolveStaticPath`'s answer, with where the resolved file's bytes are. */
export type ResolvedDeploymentAsset = Readonly<{
  path: string;
  asset: DeploymentAsset;
  redirect?: string;
  notFound?: boolean;
  spa?: boolean;
}>;

/** A file a request names: its decoded path, and the URL path that it answers at. */
export type DeployedFileOfPath = Readonly<{ path: string; asset: DeploymentAsset; url: string }>;

/** What a request names, or where the file's own spelling is. */
export type DeployedFileMatch = DeployedFileOfPath | Readonly<{ redirect: string }>;

export interface DeploymentAssetIndex {
  /** What the index's reads share; the caller's read of the resolved file belongs to it too. */
  readonly budget: StaticAssetBudget;
  /** Whether the deploy stored its files' headers. Known once a file was looked up. */
  readonly storesPolicies: boolean;
  /** For a deployment without `filesFirst`: resolve a request pathname as it was when it was made. */
  resolve(pathname: string, config: AssetConfig): Promise<ResolvedDeploymentAsset | null>;
  /** The file for a request's path, found as Cloudflare Workers Assets does. */
  find(
    pathname: string,
    htmlHandling: AssetConfig['html_handling'],
  ): Promise<DeployedFileMatch | null>;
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

/** What `findDeployFile` reads: which names there are. */
function pathView(has: (path: string) => boolean): DeployFileList['files'] {
  return new Proxy<DeployFileList['files']>(
    {},
    {
      getOwnPropertyDescriptor: (_target, path) =>
        typeof path === 'string' && has(path)
          ? { configurable: true, enumerable: true, value: 0 }
          : undefined,
    },
  );
}

class LegacyAssetIndex implements DeploymentAssetIndex {
  readonly storesPolicies = false;
  readonly budget: StaticAssetBudget;
  readonly #manifest: Record<string, string>;
  // Only its names matter here.
  readonly #paths: DeployFileList['files'];

  constructor(budget: StaticAssetBudget, manifest: Record<string, string>) {
    this.budget = budget;
    this.#manifest = manifest;
    this.#paths = pathView((path) => Object.hasOwn(manifest, path));
  }

  async find(
    pathname: string,
    htmlHandling: AssetConfig['html_handling'],
  ): Promise<DeployedFileMatch | null> {
    const match = findDeployFile(this.#paths, pathname, htmlHandling);
    return match && 'name' in match
      ? { path: match.name, asset: { hash: this.#manifest[match.name] }, url: pathname }
      : (match ?? null);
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

  get storesPolicies(): boolean {
    return [...this.#shards.values()].some(({ policies }) => policies !== undefined);
  }

  /**
   * Run `findDeployFile` over a view of the loaded shards. A path whose shard is not loaded reads as
   * absent and marks that shard as needed, so the first run asks for every name that the path can
   * have. Pages wait for this lookup too, so those shards load at once. Then run again, until a run
   * needs nothing new: its answer is the one the whole index would give.
   */
  async find(
    pathname: string,
    htmlHandling: AssetConfig['html_handling'],
  ): Promise<DeployedFileMatch | null> {
    const needed = new Set<number>();
    const view = pathView((path) => {
      const index = assetIndexShardOf(path, this.#shardCount);
      const shard = this.#shards.get(index);
      if (!shard) {
        needed.add(index);
      }
      return shard !== undefined && Object.hasOwn(shard.files, path);
    });
    for (;;) {
      needed.clear();
      const match = findDeployFile(view, pathname, htmlHandling);
      if (needed.size === 0) {
        if (!match || 'redirect' in match) {
          return match ?? null;
        }
        const asset = this.#asset(match.name);
        return asset ? { path: match.name, asset, url: pathname } : null;
      }
      await this.#load([...needed]);
    }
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
    const [segment, offset, size, hash, policy] = shard.files[path];
    return {
      hash,
      segment: { key: shard.segments[segment], offset, size },
      ...(policy !== undefined && shard.policies && { policy: shard.policies[policy] }),
    };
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
 * index and the shards a lookup needs share `budget`. Throws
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
  budget: StaticAssetBudget,
  cacheTtl = 86_400,
): Promise<DeploymentAssetIndex | null> {
  const reader: AssetIndexReader = { env, projectId, deploymentId, budget };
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
 * a hashed asset) against other recent deployments: first the exact file here,
 * then `findRecent`, and only then the HTML files the path could stand for:
 * clean URLs, their redirects and the page `not_found_handling` serves. Those
 * can be in shards of their own, and failing to read one must not hide the asset.
 */
export async function resolveDeploymentAsset(
  assetIndex: DeploymentAssetIndex,
  pathname: string,
  config: AssetConfig,
  findRecent?: () => Promise<Response | null>,
): Promise<{ recent: Response } | { resolved: ResolvedDeploymentAsset | null }> {
  if (findRecent) {
    const listed = await findListedAsset(assetIndex, pathname);
    if (listed) {
      return { resolved: listed };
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
