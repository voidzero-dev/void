import { extname } from 'node:path/posix';
import {
  CloudflareAssetDigestError,
  cloudflareAssetBase64Chunks,
  cloudflareAssetHash,
  cloudflareAssetUploadLanes,
  createCloudflareAssetSession,
  uploadCloudflareAssetBuckets,
} from '@void/deploy-cloudflare/api';
import type { CloudflareAssetUploadLanes } from '@void/deploy-cloudflare/api';
import { createHasher } from 'blake3-jit';
import mime from 'mime';
import { revokedAssetsPrefix } from './asset-inventory.ts';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { R2_CONCURRENCY } from './concurrency.ts';
import { isrObjectPrefix } from './isr-store.ts';
import { recentAssetDeploymentsKey } from './routing-records.ts';
import type { AssetConfig } from './types.ts';
import { consumeStream } from './worker-upload.ts';

/** Non-retriable error — the hash will never appear locally. */
class AssetHashMissError extends Error {}

export type AssetManifestEntry = Readonly<{
  hash: string;
  size: number;
  /** Platform serving store. Absent on deployments created before placement was persisted. */
  store?: 'kv' | 'r2';
  /** Set only after the platform verifies the project-scoped R2 object. */
  scope?: 'project';
}>;

export type AssetEntry = Readonly<{
  bytes: Uint8Array;
  contentType: string;
  /** The extension Cloudflare's asset hash covers, without the dot. */
  extension: string;
}>;

/** An asset's bytes differ from its hash. */
export const AssetDigestError = CloudflareAssetDigestError;
export type AssetDigestError = CloudflareAssetDigestError;

/** Upload metadata for each content hash, from the first manifest path that has it. */
export function resolveAssetTypes(
  manifest: Readonly<Record<string, AssetManifestEntry>>,
  hashes: ReadonlyArray<string>,
): (hash: string) => Omit<AssetEntry, 'bytes'> {
  const pending = new Set(hashes);
  const paths = new Map<string, string>();
  for (const [path, entry] of Object.entries(manifest)) {
    if (pending.delete(entry.hash)) {
      paths.set(entry.hash, path);
      if (pending.size === 0) {
        break;
      }
    }
  }
  return (hash) => {
    const path = paths.get(hash) ?? '';
    return { contentType: getContentType(path), extension: extname(path).slice(1) };
  };
}

/** Bucket slots one deploy's asset uploads share: Wrangler's three. */
const UPLOAD_CONCURRENCY = 3;
/** Maximum concurrent static-asset storage operations per deploy. */
const STATIC_ASSET_UPLOAD_CONCURRENCY = 4;

/**
 * Strip a manifest down to the exact `{ hash, size }` shape CF's
 * `assets-upload-session` endpoint documents. v2 manifests carry extra
 * fields (e.g. `blake3`, `md5`) that the platform persists for future
 * preflight reasoning — those must NOT be forwarded to CF, whose API
 * documents only `{ hash, size }` per entry. CF may strictly validate
 * extras and break the deploy. Use this at every CF-bound call site.
 *
 * Always returns a fresh object (no shared references with the input).
 */
export function normalizeForCfAssetSession(entries: Record<string, AssetManifestEntry>) {
  const out: Record<string, AssetManifestEntry> = {};
  for (const [path, entry] of Object.entries(entries)) {
    out[path] = { hash: entry.hash, size: entry.size };
  }
  return out;
}

/**
 * Step 1: Create an asset upload session for a dispatch-namespace script.
 * Sends the asset manifest (path → {hash, size}) and receives a session JWT
 * plus "buckets" — groups of hashes that CF needs uploaded. Retries follow
 * the shared uploader: a 5xx, a network error, a timeout and CF's plain-text
 * 2xx are retried; a 4xx is final, a 429 included, as the install shares one
 * API token.
 */
export async function createAssetUploadSession(
  accountId: string,
  apiToken: string,
  namespace: string,
  workerName: string,
  manifest: Record<string, AssetManifestEntry>,
  options: { retryDelayMs?: number } = {},
): Promise<{ jwt: string; buckets: ReadonlyArray<ReadonlyArray<string>> }> {
  const session = await createCloudflareAssetSession(
    platformCloudflareApi(apiToken),
    accountId,
    { dispatchNamespace: namespace, scriptName: workerName },
    manifest,
    options,
  );
  const hashCount = session.buckets.reduce((sum, bucket) => sum + bucket.length, 0);
  console.log(
    `[assets] session created: ${session.buckets.length} bucket(s), ${hashCount} hash(es) to upload`,
  );
  return session;
}

/** Times the store reads an asset upload makes, for its deploy timing log. */
export function assetReadTimer() {
  const readMs: Array<number> = [];
  return {
    async time<T>(read: Promise<T>): Promise<T> {
      const startedAt = Date.now();
      try {
        return await read;
      } finally {
        readMs.push(Date.now() - startedAt);
      }
    },
    fields() {
      const sorted = [...readMs].sort((a, b) => a - b);
      const percentile = (p: number) =>
        sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
      return {
        reads: sorted.length,
        readP50Ms: percentile(0.5),
        readP90Ms: percentile(0.9),
        readMaxMs: sorted.at(-1),
      };
    },
  };
}

export type AssetReadTimer = ReturnType<typeof assetReadTimer>;

/**
 * Upload slots for asset buckets. A bucket holds its files in memory only
 * while it holds a slot, so the slots bound the asset bytes an isolate holds.
 * Uploads that run at the same time, such as the hosts of one batch of custom
 * Durable Object moves, share one set, so together they hold at most
 * UPLOAD_CONCURRENCY buckets. On a CF gateway error (524) every user of the
 * set drops to one slot.
 */
export type AssetUploadSlots = CloudflareAssetUploadLanes;

export function assetUploadSlots(): AssetUploadSlots {
  return cloudflareAssetUploadLanes(UPLOAD_CONCURRENCY);
}

/**
 * Step 2: Upload asset file contents for each bucket with the shared
 * uploader. A bucket's files are loaded only once it holds one of `slots`,
 * and its body is streamed, so the base64 of a whole bucket is never held.
 * Each part is checked against its hash as it is sent: one whose bytes differ
 * stops the body before its closing boundary and fails with
 * `AssetDigestError`. A missing hash or a failed load stops every bucket's
 * reads and is not retried.
 */
export async function uploadAssetBuckets(
  accountId: string,
  jwt: string,
  buckets: ReadonlyArray<ReadonlyArray<string>>,
  /** Stops reading once `signal` aborts: a read in any bucket failed. */
  load: (hash: string, signal: AbortSignal) => Promise<AssetEntry | undefined>,
  {
    retryDelayMs,
    gatewayDelayMs,
    readTimer = assetReadTimer(),
    slots = assetUploadSlots(),
  }: {
    retryDelayMs?: number;
    gatewayDelayMs?: number;
    /** Times the loader's store reads; pack and in-memory hits are not reads. */
    readTimer?: AssetReadTimer;
    slots?: AssetUploadSlots;
  } = {},
): Promise<string> {
  const startedAt = Date.now();
  let files = 0;
  let bytes = 0;
  const sent = buckets.filter((bucket) => bucket.length > 0).length;
  try {
    // The session JWT authenticates the bucket uploads.
    return await uploadCloudflareAssetBuckets(
      platformCloudflareApi(jwt),
      accountId,
      { jwt, buckets },
      {
        lanes: slots,
        verify: createHasher,
        readConcurrency: R2_CONCURRENCY,
        ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
        ...(gatewayDelayMs === undefined ? {} : { gatewayDelayMs }),
        async readAsset(hash, signal) {
          const entry = await load(hash, signal);
          if (!entry) {
            throw new AssetHashMissError(
              `[assets] hash ${hash} requested by CF but not found. ` +
                `The hash was declared in the manifest but its file was not included in the upload.`,
            );
          }
          return entry;
        },
        onBucketUploaded(report) {
          files += report.files;
          bytes += report.bytes;
          console.info('[assets] bucket uploaded', report);
        },
        onBucketRetry(bucket, error) {
          console.warn(
            `[assets] bucket ${bucket} upload failed, retrying...`,
            error instanceof Error ? error.message : error,
          );
        },
      },
    );
  } finally {
    if (sent > 0) {
      console.info('[assets] upload done', {
        buckets: sent,
        files,
        bytes,
        durationMs: Date.now() - startedAt,
        ...readTimer.fields(),
      });
    }
  }
}

/**
 * Compute a CF-compatible asset hash: BLAKE3 of base64(content) + extension,
 * first 32 hex chars. Matches Wrangler's hashFile algorithm exactly.
 * Must match the CLI's computeAssetHash algorithm exactly.
 */
export function computeAssetHash(content: ArrayBuffer, filePath: string): string {
  return cloudflareAssetHash(new Uint8Array(content), extname(filePath), createHasher);
}

function digestToAssetHash(digest: Uint8Array): string {
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const textEncoder = new TextEncoder();

/**
 * Verify large R2 objects without retaining the body or a whole base64 copy.
 * The read stops, and the body is cancelled, after two minutes or once
 * `signal` aborts.
 */
export async function computeAssetStreamHashes(
  body: ReadableStream<Uint8Array>,
  paths: ReadonlyArray<string>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ size: number; hashes: ReadonlyArray<string> }> {
  const hashers = new Map(
    [...new Set(paths.map((path) => extname(path).slice(1)))].map((extension) => [
      extension,
      createHasher(),
    ]),
  );
  let tail = new Uint8Array(0);
  let size = 0;
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error('Asset verification exceeded its two-minute deadline.')),
    2 * 60_000,
  );
  const update = (bytes: Uint8Array) => {
    for (const encoded of cloudflareAssetBase64Chunks(bytes)) {
      for (const hasher of hashers.values()) {
        hasher.update(encoded);
      }
    }
  };
  try {
    await consumeStream(
      body,
      signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      (value) => {
        size += value.byteLength;
        if (size > maxBytes) {
          throw new Error('Asset body exceeded its recorded size.');
        }
        // Only a two-byte remainder crosses reads; do not copy a large R2 chunk.
        let offset = 0;
        if (tail.length > 0) {
          const count = Math.min(3 - tail.length, value.length);
          const joined = new Uint8Array(tail.length + count);
          joined.set(tail);
          joined.set(value.subarray(0, count), tail.length);
          offset = count;
          if (joined.length < 3) {
            tail = joined;
            return;
          }
          update(joined);
          tail = new Uint8Array(0);
        }
        const aligned = offset + Math.floor((value.length - offset) / 3) * 3;
        update(value.subarray(offset, aligned));
        tail = value.slice(aligned);
      },
    );
    if (tail.length > 0) {
      update(tail);
    }
  } finally {
    clearTimeout(timer);
  }
  return {
    size,
    hashes: [...hashers].map(([extension, hasher]) => {
      hasher.update(textEncoder.encode(extension));
      return digestToAssetHash(hasher.finalize());
    }),
  };
}

/** MIME types that are text-based and should include charset=utf-8. */
const CHARSET_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/manifest+json',
  'image/svg+xml',
]);

/**
 * Determine content type from file path using the `mime` package (same as Wrangler).
 * Falls back to "application/null" for unknown extensions — a sentinel value that
 * signals CF to omit the Content-Type header. Matches Wrangler's behavior at
 * workers-sdk/packages/wrangler/src/assets.ts.
 */
export function getContentType(path: string): string {
  let contentType = mime.getType(path);
  if (contentType && !contentType.includes('charset')) {
    if (contentType.startsWith('text/') || CHARSET_TYPES.has(contentType)) {
      contentType = `${contentType}; charset=utf-8`;
    }
  }
  return contentType ?? 'application/null';
}

type AssetUploadMetadata = { jwt: string; config?: AssetConfig };

/**
 * Build the worker metadata with assets JWT and config attached.
 */
export function buildAssetMetadata(jwt: string, config?: AssetConfig): AssetUploadMetadata {
  return {
    jwt,
    ...(config ? { config } : {}),
  };
}

export const KV_THRESHOLD = 2 * 1024 * 1024; // 2 MB

/**
 * Delete assets that are no longer referenced by any retained deployment.
 * Deletes from both KV and R2 (content-addressed keys live in one or the other,
 * but we clean both since we don't track which store holds a given hash).
 */
export async function deleteUnreferencedAssets(
  kv: KVNamespace,
  r2: R2Bucket,
  evictedHashes: ReadonlyArray<string>,
  retainedHashes: Set<string>,
  projectId: string,
): Promise<number> {
  const toDelete = evictedHashes.filter((hash) => !retainedHashes.has(hash));
  if (toDelete.length === 0) {
    return 0;
  }

  await runUntilFirstError(toDelete, (hash) => kv.delete(`assets/${projectId}/${hash}`));

  // A direct upload can overwrite an old content-addressed R2 key between
  // retention selection and deletion. Preserve recently uploaded objects so
  // an in-flight deploy has time to claim them in PostgreSQL. Callers also
  // serialize GC/final cutover with the project lock; this timestamp guard
  // avoids needlessly aborting the common upload-before-finalize race.
  const now = Date.now();
  const protectionMs = PENDING_UPLOAD_PROTECTION_SECONDS * 1000;
  const r2ToDelete: Array<string> = [];
  await runUntilFirstError(toDelete, async (hash) => {
    const key = `assets/${projectId}/${hash}`;
    const object = await r2.head(key);
    if (!object?.uploaded || now - object.uploaded.getTime() >= protectionMs) {
      r2ToDelete.push(key);
    }
  });

  for (let i = 0; i < r2ToDelete.length; i += R2_DELETE_BATCH) {
    await r2.delete(r2ToDelete.slice(i, i + R2_DELETE_BATCH));
  }
  return r2ToDelete.length;
}

/**
 * Run `fn` over `items` with bounded concurrency. After the first failure no
 * new items start; in-flight calls settle before that failure is rethrown.
 */
async function runUntilFirstError<T>(
  items: ReadonlyArray<T>,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (!failed && index < items.length) {
      const item = items[index++];
      try {
        await fn(item);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STATIC_ASSET_UPLOAD_CONCURRENCY, items.length) }, worker),
  );
  if (failed) {
    throw firstError;
  }
}

function workerBundlePrefix(projectId: string, deploymentId: string): string {
  return `worker-bundles/${projectId}/${deploymentId}/`;
}

/**
 * Skip keys uploaded within the pending-upload protection window. These may
 * be in-flight uploads for a not-yet-finalized deploy — `POST /deploy/upload-urls`
 * mints presigned PUTs that are not bound to a deploy lifecycle, so bytes
 * land in R2 BEFORE any manifest references them. The window is 2× the
 * presign TTL (1800s in `routes/deploy.ts`) to give the CLI time to upload
 * + finalize; halving the window risks deleting bytes the CLI is about to
 * reference. See `meta/design-docs/0068-direct-r2-asset-upload.md`.
 */
export const PENDING_UPLOAD_PROTECTION_SECONDS = 3600;

/** Maximum keys per R2 list/delete call. Per the R2 S3 compatibility limits. */
export const R2_DELETE_BATCH = 1000;

/**
 * Walk every R2 object under `prefix` and delete it in batches of 1000.
 * Pure pagination: no concurrency, since the producers (teardown, retention
 * cleanup) run far from request critical paths and a single delete batch
 * is already a fan-out under the hood.
 *
 * Idempotent: a missing key inside a delete batch is a no-op on R2 (and on
 * the in-memory mock used in tests). Returns the number of keys actually
 * deleted so callers can log meaningful sweep counts.
 */
export async function paginatedR2Delete(r2: R2Bucket, prefix: string): Promise<number> {
  const toDelete: Array<string> = [];
  let cursor: string | undefined;
  do {
    const listed = await r2.list({ prefix, cursor, limit: R2_DELETE_BATCH });
    for (const obj of listed.objects) {
      toDelete.push(obj.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);

  if (toDelete.length === 0) {
    return 0;
  }

  for (let i = 0; i < toDelete.length; i += R2_DELETE_BATCH) {
    await r2.delete(toDelete.slice(i, i + R2_DELETE_BATCH));
  }
  return toDelete.length;
}

/**
 * Delete all bundle modules for a deploy. Used by the retention loop when
 * a deploy is evicted past the retention window. Idempotent: deletes that
 * hit keys that don't exist are no-ops.
 */
export async function deleteWorkerBundle(
  r2: R2Bucket,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  await paginatedR2Delete(r2, workerBundlePrefix(projectId, deploymentId));
}

/**
 * Delete every R2 object under `assets/{projectId}/...`. Used by project
 * teardown to sweep the entire static-asset keyspace for the project — both
 * hashes referenced by retained deployments AND orphans uploaded via the
 * direct-to-R2 presigned PUTs that never finalized into a live deploy — and
 * the project's other R2 prefixes, including every stored Worker bundle.
 *
 * Idempotent — listing returns no objects for projects that never uploaded
 * any assets.
 */
export async function deleteProjectAssets(r2: R2Bucket, projectId: string): Promise<void> {
  await paginatedR2Delete(r2, `assets/${projectId}/`);
  await r2.delete(recentAssetDeploymentsKey(projectId));
  await paginatedR2Delete(r2, `deployment-inputs/${projectId}/`);
  // Every deployment's stored Worker bundle, in one prefix walk.
  await paginatedR2Delete(r2, `worker-bundles/${projectId}/`);
  // The project's content-addressed Worker module store (design doc 0097).
  await paginatedR2Delete(r2, `worker-modules/${projectId}/`);
  await paginatedR2Delete(r2, revokedAssetsPrefix(projectId));
  await paginatedR2Delete(r2, isrObjectPrefix(projectId));
  // Security scan inputs, backlog and raw results (spec §6.2).
  await paginatedR2Delete(r2, `security-scans/${projectId}/`);
}

/**
 * Scan old, unclaimed-looking R2 assets for one project and hand their hashes
 * to `onBatch` in bounded batches. This function deliberately does not delete
 * anything: a candidate is not proven orphaned until the caller re-reads the
 * project's retained deployments under its project-row lock.
 *
 * R2 listing happens before each callback and therefore outside any database
 * transaction the callback opens. This keeps a large project keyspace from
 * holding a PostgreSQL connection and project lock for the entire paginated
 * scan. Callbacks are awaited serially so callers can fence and delete one
 * bounded batch at a time without accumulating the full keyspace in memory.
 *
 * Normal asset keys uploaded within the pending-upload protection window are
 * skipped. The malformed prefix-only key (`assets/{projectId}/`) is still
 * surfaced immediately, matching the legacy orphan sweep's self-healing
 * behavior. A caller that deletes candidates should re-check object freshness
 * at deletion time as well, because a direct upload can overwrite the same
 * content-addressed key after it was listed.
 *
 * Returns the number of candidates handed to `onBatch`, not the number the
 * callback ultimately deletes after its authoritative retained-hash check.
 */
export async function scanProjectAssetOrphanCandidates(
  r2: R2Bucket,
  projectId: string,
  onBatch: (hashes: ReadonlyArray<string>) => Promise<void>,
  { maxCandidates = Number.POSITIVE_INFINITY }: { maxCandidates?: number } = {},
): Promise<number> {
  const prefix = `assets/${projectId}/`;
  const now = Date.now();
  const protectionMs = PENDING_UPLOAD_PROTECTION_SECONDS * 1000;
  let candidateCount = 0;
  let cursor: string | undefined;

  do {
    const listed = await r2.list({ prefix, cursor, limit: R2_DELETE_BATCH });
    const candidates: Array<string> = [];
    for (const object of listed.objects) {
      const hash = object.key.slice(prefix.length);
      if (hash.length > 0 && now - object.uploaded.getTime() < protectionMs) {
        continue;
      }
      candidates.push(hash);
    }

    for (let i = 0; i < candidates.length; i += R2_DELETE_BATCH) {
      const remaining = maxCandidates - candidateCount;
      if (remaining <= 0) {
        return candidateCount;
      }
      const batch = candidates.slice(i, i + Math.min(R2_DELETE_BATCH, remaining));
      await onBatch(batch);
      candidateCount += batch.length;
      if (candidateCount >= maxCandidates) {
        return candidateCount;
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);

  return candidateCount;
}
