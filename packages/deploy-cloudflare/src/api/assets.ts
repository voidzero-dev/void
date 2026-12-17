/**
 * Workers Static Assets upload: one implementation for native deploys and the platform.
 *
 *   POST .../assets-upload-session { manifest }  → { jwt, buckets }
 *   POST /accounts/{account}/workers/assets/upload?base64=true, per bucket, with the session JWT
 *   → the completion JWT, from whichever bucket response carries one
 *
 * No bucket means Cloudflare already holds every file, and the session JWT completes the upload.
 */
import { apiPath } from './client.ts';
import type { CloudflareApi } from './client.ts';
import { CloudflareApiError, CloudflareApiTimeoutError } from './errors.ts';
import { runCloudflareUploads } from './upload-pool.ts';
import { encodeBase64 } from './worker-upload.ts';

/** Files by path (with a leading slash), each with its Cloudflare asset hash and size in bytes. */
export type CloudflareAssetManifest = Readonly<
  Record<string, Readonly<{ hash: string; size: number }>>
>;

/** The Worker an upload session belongs to: an account script, or a dispatch-namespace script. */
export type CloudflareAssetSessionTarget = Readonly<{
  scriptName: string;
  dispatchNamespace?: string;
}>;

export type CloudflareAssetSession = Readonly<{
  jwt: string;
  /** Hashes Cloudflare does not hold yet, in the groups it wants them uploaded in. */
  buckets: ReadonlyArray<ReadonlyArray<string>>;
}>;

/** An incremental BLAKE3 hasher, such as blake3-jit's `createHasher`. */
export type CloudflareBlake3 = () => {
  update(input: Uint8Array): void;
  finalize(): Uint8Array;
};

/** One file a bucket upload sends. */
export type CloudflareAssetFile = Readonly<{
  bytes: Uint8Array | Blob;
  /** The MIME type Cloudflare serves the file with; `application/null` for none. */
  contentType: string;
  /** The extension the asset hash covers, without the dot. Needed only to verify hashes. */
  extension?: string;
}>;

/** An asset's bytes differ from its hash, so Cloudflare would serve wrong content under it. */
export class CloudflareAssetDigestError extends Error {
  readonly hash: string;
  constructor(hash: string) {
    super(`Asset ${hash} in storage differs from its hash.`);
    this.name = 'CloudflareAssetDigestError';
    this.hash = hash;
  }
}

const encoder = new TextEncoder();
/** 48 KiB of input is 64 KiB of base64, and base64 chunks of whole 3-byte groups concatenate. */
const BASE64_CHUNK_BYTES = 48 * 1024;

function hex(digest: Uint8Array): string {
  let out = '';
  for (const byte of digest.subarray(0, 16)) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

/** Base64 of `bytes`, chunk by chunk, so a large asset never becomes one allocation. */
export function* cloudflareAssetBase64Chunks(
  bytes: Uint8Array,
): Generator<Uint8Array<ArrayBuffer>> {
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    yield encoder.encode(encodeBase64(bytes.subarray(offset, offset + BASE64_CHUNK_BYTES)));
  }
}

/**
 * Cloudflare's asset hash, as Wrangler and cf compute it: the first 32 hex digits of
 * BLAKE3(base64(bytes) + extension), with the extension taken without its dot.
 */
export function cloudflareAssetHash(
  bytes: Uint8Array,
  extension: string,
  blake3: CloudflareBlake3,
): string {
  const hasher = blake3();
  for (const chunk of cloudflareAssetBase64Chunks(bytes)) {
    hasher.update(chunk);
  }
  hasher.update(encoder.encode(extension.replace(/^\./, '')));
  return hex(hasher.finalize());
}

/** Wrangler's MIME type for a file with no known type; Cloudflare then serves no Content-Type. */
export const CLOUDFLARE_UNKNOWN_ASSET_TYPE = 'application/null';

const SESSION_ATTEMPTS = 4;
const SESSION_RETRY_DELAY_MS = 1000;
/** 5 retries after the first try, as Wrangler. */
const BUCKET_RETRIES = 5;
const BUCKET_RETRY_DELAY_MS = 1000;
const GATEWAY_DELAY_MS = 5000;
/** Gateway timeouts (524) are retried this many times before they count as attempts. */
const FREE_GATEWAY_ERRORS = 5;
/** A bucket holds tens of MiB; give it longer than an ordinary API call. */
const BUCKET_DEADLINE_MS = 5 * 60_000;
/** Buckets in flight at once, as Wrangler. */
export const CLOUDFLARE_ASSET_UPLOAD_CONCURRENCY = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** `work`, until `signal` aborts: a read that ignores its signal is not waited for. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `result` object of an envelope, or undefined for any other body, such as plain text. */
function envelopeResult(text: string): Record<string, unknown> | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(body) && isRecord(body.result) ? body.result : undefined;
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof CloudflareApiTimeoutError ||
    (error instanceof Error && error.name === 'TimeoutError')
  );
}

/**
 * Open an asset upload session. A 5xx, a dropped connection or a timeout is retried, and so
 * is a 2xx that is not a session: Cloudflare's edge sometimes answers "Assets have already
 * been uploaded" in plain text, and another try reaches a node that answers JSON. A 4xx is
 * final, even when its body drops.
 */
export async function createCloudflareAssetSession(
  api: CloudflareApi,
  accountId: string,
  target: CloudflareAssetSessionTarget,
  manifest: CloudflareAssetManifest,
  { retryDelayMs = SESSION_RETRY_DELAY_MS }: { retryDelayMs?: number } = {},
): Promise<CloudflareAssetSession> {
  const path = target.dispatchNamespace
    ? apiPath`/accounts/${accountId}/workers/dispatch/namespaces/${target.dispatchNamespace}/scripts/${target.scriptName}/assets-upload-session`
    : apiPath`/accounts/${accountId}/workers/scripts/${target.scriptName}/assets-upload-session`;
  // Send exactly the documented `{ hash, size }`; manifests may carry more per entry.
  const entries: Record<string, { hash: string; size: number }> = {};
  for (const [name, entry] of Object.entries(manifest)) {
    entries[name] = { hash: entry.hash, size: entry.size };
  }
  for (let attempt = 1; attempt <= SESSION_ATTEMPTS; attempt++) {
    const last = attempt === SESSION_ATTEMPTS;
    let status: number | undefined;
    let body: string;
    try {
      const response = await api.requestResponse('POST', path, {
        json: { manifest: entries },
        inspectResponse: (response) => {
          status = response.status;
          return response;
        },
      });
      body = await response.text();
    } catch (error) {
      if (status !== undefined && status < 500 && status >= 400) {
        throw error instanceof CloudflareApiError
          ? error
          : new Error(`Cloudflare refused the asset upload session (HTTP ${status}).`, {
              cause: error,
            });
      }
      if (last) {
        throw isTimeout(error)
          ? new Error('Cloudflare did not open the asset upload session in time.', {
              cause: error,
            })
          : error;
      }
      await sleep(retryDelayMs * 2 ** (attempt - 1));
      continue;
    }
    const session = envelopeResult(body);
    if (
      typeof session?.jwt === 'string' &&
      Array.isArray(session.buckets) &&
      session.buckets.every(
        (bucket) => Array.isArray(bucket) && bucket.every((hash) => typeof hash === 'string'),
      )
    ) {
      return { jwt: session.jwt, buckets: session.buckets };
    }
    if (!last) {
      await sleep(retryDelayMs * 2 ** (attempt - 1));
    }
  }
  // The body stays out of the message: platform errors reach tenants.
  throw new Error('asset upload session returned invalid response after retries');
}

/**
 * Bucket upload lanes. A bucket holds its files in memory only while it holds a lane, so the
 * lanes bound the asset bytes held at once. Uploads that run together can share one set.
 * After a gateway timeout (524) every user of the set drops to one lane.
 */
export type CloudflareAssetUploadLanes = Readonly<{
  acquire(): Promise<void>;
  release(): void;
  /** Drop to one lane, and let waiters recheck. */
  throttle(): void;
}>;

export function cloudflareAssetUploadLanes(
  limit: number = CLOUDFLARE_ASSET_UPLOAD_CONCURRENCY,
): CloudflareAssetUploadLanes {
  let lanes = limit;
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    async acquire() {
      while (active >= lanes) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      active++;
    },
    release() {
      active--;
      waiters.shift()?.();
    },
    throttle() {
      lanes = 1;
      for (const wake of waiters.splice(0)) {
        wake();
      }
    },
  };
}

/** What a bucket upload reports, for deploy timing logs. Counts and times only. */
export type CloudflareAssetBucketReport = Readonly<{
  /** 1-based, in the session's bucket order. */
  bucket: number;
  buckets: number;
  files: number;
  bytes: number;
  readMs: number;
  postMs: number;
  attempts: number;
}>;

export type CloudflareAssetBucketUploadInit = Readonly<{
  /**
   * The bytes and type of one requested hash. Called once per file per attempt, as the
   * bucket gets a lane. `signal` aborts once the bucket fails or another read failed.
   */
  readAsset: (hash: string, signal: AbortSignal) => Promise<CloudflareAssetFile>;
  /** Check each file against its hash as it is sent; needs each file's `extension`. */
  verify?: CloudflareBlake3;
  /** Shared lanes; defaults to a set of `CLOUDFLARE_ASSET_UPLOAD_CONCURRENCY`. */
  lanes?: CloudflareAssetUploadLanes;
  /** Reads of one bucket in flight at once. */
  readConcurrency?: number;
  retryDelayMs?: number;
  gatewayDelayMs?: number;
  onBucketUploaded?: (report: CloudflareAssetBucketReport) => void;
  onBucketRetry?: (bucket: number, error: unknown) => void;
}>;

/** Whether the session JWT has expired, so retrying can no longer succeed. */
function isJwtExpired(jwt: string): boolean {
  try {
    const payload = jwt.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
    const claims: unknown = JSON.parse(atob(payload));
    return isRecord(claims) && typeof claims.exp === 'number' && claims.exp < Date.now() / 1000;
  } catch {
    return false;
  }
}

/** A bucket response that is 2xx but not an envelope; another try usually gets one. */
class MalformedBucketResponse extends Error {}

type BucketPart = Readonly<{
  hash: string;
  bytes: Uint8Array;
  contentType: string;
  extension: string;
}>;

/** A bucket's multipart body, streamed so the base64 of a whole bucket is never held at once. */
type BucketBody = Readonly<{
  body: ReadableStream<Uint8Array>;
  contentType: string;
  /**
   * Stop the body if the receiver answered before reading all of it. Rejects with the part
   * whose bytes differ from their hash, or because the body did not end, so no part goes
   * unchecked whatever Cloudflare answered.
   */
  end: () => Promise<void>;
}>;

/** HTML multipart/form-data encoding of a part name. */
function quoted(value: string): string {
  return value.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/**
 * Encode the parts as base64 multipart, one chunk at a time. With `verify`, each part is
 * hashed as it is encoded, and a part whose bytes differ errors the stream before its closing
 * boundary, so the receiver never gets a complete form with it.
 */
function bucketBody(
  parts: ReadonlyArray<BucketPart>,
  verify: CloudflareBlake3 | undefined,
): BucketBody {
  const boundary = `----void-assets-${crypto.randomUUID().replaceAll('-', '')}`;
  let stream!: TransformStreamDefaultController<Uint8Array>;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start: (controller) => {
      stream = controller;
    },
  });
  const writer = writable.getWriter();
  const done = (async () => {
    try {
      for (const part of parts) {
        const name = quoted(part.hash);
        await writer.write(
          encoder.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}"\r\n` +
              // Cloudflare stores each part's MIME type on the asset; a part without one
              // cannot be served as a browser module.
              `Content-Type: ${part.contentType}\r\n\r\n`,
          ),
        );
        const hasher = verify?.();
        for (const chunk of cloudflareAssetBase64Chunks(part.bytes)) {
          hasher?.update(chunk);
          await writer.write(chunk);
        }
        if (hasher) {
          hasher.update(encoder.encode(part.extension));
          if (hex(hasher.finalize()) !== part.hash) {
            throw new CloudflareAssetDigestError(part.hash);
          }
        }
        await writer.write(encoder.encode('\r\n'));
      }
      await writer.write(encoder.encode(`--${boundary}--\r\n`));
      await writer.close();
    } catch (error) {
      await writer.abort(error);
      throw error;
    }
  })();
  // `end` reports the failure; the body may fail before it is called.
  done.catch(() => {});
  return {
    body: readable,
    contentType: `multipart/form-data; boundary=${boundary}`,
    async end() {
      // A body that already ended ignores this. Unlike an abort, it releases a write waiting
      // on a receiver that stopped reading.
      stream.error(new Error('The asset upload ended before its body was sent.'));
      await done;
    },
  };
}

/**
 * Upload every bucket of a session and return the completion JWT. Each bucket is retried with
 * backoff, 4xx included, as Wrangler does. A gateway timeout (524) drops every lane user to
 * one lane and backs off longer, and the first few are free. A failed read, or bytes that
 * differ from their hash, fail the upload at once, and no further reads start.
 */
export async function uploadCloudflareAssetBuckets(
  api: CloudflareApi,
  accountId: string,
  session: CloudflareAssetSession,
  init: CloudflareAssetBucketUploadInit,
): Promise<string> {
  const buckets = session.buckets.filter((bucket) => bucket.length > 0);
  if (buckets.length === 0) {
    return session.jwt;
  }
  const lanes = init.lanes ?? cloudflareAssetUploadLanes();
  const retryDelayMs = init.retryDelayMs ?? BUCKET_RETRY_DELAY_MS;
  const gatewayDelayMs = init.gatewayDelayMs ?? GATEWAY_DELAY_MS;
  const reads = new AbortController();
  const path = apiPath`/accounts/${accountId}/workers/assets/upload`;
  let completionJwt: string | undefined;

  async function post(upload: BucketBody): Promise<string | undefined> {
    const response = await api.requestResponse('POST', path, {
      query: { base64: true },
      // The client never retries a streamed body; each attempt here builds a new one.
      rawBody: { body: upload.body, contentType: upload.contentType },
      auth: () => ({ Authorization: `Bearer ${session.jwt}` }),
      deadlineMs: BUCKET_DEADLINE_MS,
    });
    const text = await response.text();
    const uploaded = envelopeResult(text);
    // Like Wrangler, a 2xx without an envelope `result` is retried.
    if (!uploaded) {
      throw new MalformedBucketResponse(
        `Cloudflare answered an asset upload without a result: ${text.slice(0, 200)}`,
      );
    }
    return typeof uploaded.jwt === 'string' ? uploaded.jwt : undefined;
  }

  async function uploadBucket(bucket: ReadonlyArray<string>, index: number): Promise<void> {
    let attempts = 0;
    let gatewayErrors = 0;
    let lastError: unknown;
    for (;;) {
      // Another bucket finished the upload.
      if (completionJwt) {
        return;
      }
      let read = false;
      await lanes.acquire();
      try {
        reads.signal.throwIfAborted();
        const readStartedAt = Date.now();
        const files = await runCloudflareUploads(
          bucket,
          init.readConcurrency ?? 8,
          async (hash) => {
            try {
              const file = await untilAborted(init.readAsset(hash, reads.signal), reads.signal);
              const bytes =
                file.bytes instanceof Blob
                  ? new Uint8Array(await file.bytes.arrayBuffer())
                  : file.bytes;
              return {
                hash,
                bytes,
                contentType: file.contentType,
                extension: file.extension ?? '',
              };
            } catch (error) {
              // Stop this bucket's other reads, and every other bucket's, at once.
              reads.abort(error);
              throw error;
            }
          },
        );
        read = true;
        const postStartedAt = Date.now();
        const upload = bucketBody(files, init.verify);
        // Bytes that differ from their hash fail the bucket, whatever the receiver answers.
        const jwt = await post(upload).catch(async (error: unknown) => {
          throw await upload.end().then(
            () => error,
            (ended: unknown) => (ended instanceof CloudflareAssetDigestError ? ended : error),
          );
        });
        await upload.end();
        completionJwt ??= jwt;
        init.onBucketUploaded?.({
          bucket: index + 1,
          buckets: buckets.length,
          files: files.length,
          bytes: files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
          readMs: postStartedAt - readStartedAt,
          postMs: Date.now() - postStartedAt,
          attempts: attempts + 1,
        });
        return;
      } catch (error) {
        // A read that failed or bytes that differ fail the same way on every try. Stop the
        // reads of every other bucket too.
        if (!read || error instanceof CloudflareAssetDigestError) {
          reads.abort(error);
          throw error;
        }
        lastError = error;
        if (attempts >= BUCKET_RETRIES) {
          break;
        }
      } finally {
        lanes.release();
      }
      init.onBucketRetry?.(index + 1, lastError);
      // Back off without a lane, so the files are not held while waiting.
      await sleep(2 ** attempts * retryDelayMs);
      if (lastError instanceof CloudflareApiError && lastError.status === 524) {
        lanes.throttle();
        await sleep(2 ** gatewayErrors * gatewayDelayMs);
        gatewayErrors++;
        if (gatewayErrors >= FREE_GATEWAY_ERRORS) {
          attempts++;
        }
      } else {
        attempts++;
      }
    }
    if (isJwtExpired(session.jwt)) {
      throw new Error(
        `Asset upload timed out on bucket ${index + 1}/${buckets.length}: the upload session has expired. ` +
          'Assets already uploaded are kept, so the next attempt resumes from this point.',
        { cause: lastError },
      );
    }
    throw lastError;
  }

  await runCloudflareUploads(buckets, buckets.length, async (bucket, index) => {
    try {
      await uploadBucket(bucket, index);
    } catch (error) {
      // Cloudflare confirmed every file is present; a late failure no longer matters.
      if (!completionJwt) {
        throw error;
      }
    }
  });
  if (!completionJwt) {
    throw new Error('Cloudflare finished the asset upload without a completion token.');
  }
  return completionJwt;
}

export type CloudflareAssetUploadInit = Readonly<{
  target: CloudflareAssetSessionTarget;
  manifest: CloudflareAssetManifest;
  /** The bytes of a file by its hash. */
  readAsset: (hash: string, signal: AbortSignal) => Promise<Uint8Array | Blob>;
  /** The MIME type of a manifest path; `CLOUDFLARE_UNKNOWN_ASSET_TYPE` for none. */
  contentType: (path: string) => string;
  concurrency?: number;
  verify?: CloudflareBlake3;
}>;

/** Upload a Worker's static assets and return the JWT the Worker upload attaches them with. */
export async function uploadCloudflareAssets(
  api: CloudflareApi,
  accountId: string,
  init: CloudflareAssetUploadInit,
): Promise<string> {
  const session = await createCloudflareAssetSession(api, accountId, init.target, init.manifest);
  // The first path with each hash decides its type and extension, as Wrangler.
  const paths = new Map<string, string>();
  for (const [path, entry] of Object.entries(init.manifest)) {
    if (!paths.has(entry.hash)) {
      paths.set(entry.hash, path);
    }
  }
  return uploadCloudflareAssetBuckets(api, accountId, session, {
    lanes: cloudflareAssetUploadLanes(init.concurrency),
    ...(init.verify ? { verify: init.verify } : {}),
    async readAsset(hash, signal) {
      const path = paths.get(hash);
      if (path === undefined) {
        throw new Error(`Cloudflare requested asset ${hash}, which the manifest does not list.`);
      }
      const name = path.slice(path.lastIndexOf('/') + 1);
      const dot = name.lastIndexOf('.');
      return {
        bytes: await init.readAsset(hash, signal),
        contentType: init.contentType(path),
        extension: dot > 0 ? name.slice(dot + 1) : '',
      };
    },
  });
}
