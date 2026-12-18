import { errorMessage } from '@void/deploy-core';
import { mapPool, retry, sleep } from '@void/deploy-core/async';
import type { CliLogger } from './log-file.ts';

/**
 * Most PUTs from the CLI are open at once. A PUT waits 250-700 ms on R2
 * whatever its size, so a bundle of many small files is bound by how many run
 * together, not by bandwidth. Uploading a 1,331-module, 52 MB Worker bundle
 * took 36-39 s at 10, 11-14 s at 32 and 6-13 s at 64. Beyond 64 the time stopped
 * improving reliably while slow PUTs got slower, and 256 had connections reset.
 * R2 documents no per-bucket limit on object writes
 * (https://developers.cloudflare.com/r2/platform/limits/), and Node's fetch
 * opens one connection per open PUT, so this measurement is the bound.
 */
export const R2_PUT_CONCURRENCY = 64;

/**
 * Most body bytes the open PUTs may hold, so large files share the user's
 * outbound bandwidth and each open PUT keeps a copy of its body. A file larger
 * than this still uploads, on its own. With 64 PUTs on that bundle, 16 MiB took
 * 7-9 s against 8-13 s with no limit, while 8 MiB took 8-12 s.
 */
export const R2_PUT_MAX_BYTES_IN_FLIGHT: number = 16 * 1024 * 1024;

/**
 * Retry backoff delays in milliseconds: a PUT is tried once more than there
 * are delays (matched to the design doc 0068 spec), with rate limits retried
 * alongside 5xx and network errors. After transient attempt `i` fails we
 * sleep `RETRY_BACKOFF_MS[i]` before retrying.
 */
const RETRY_BACKOFF_MS = [250, 500, 1000];

/** Least wait after a 429: R2 permits one write per second to the same object key. */
const R2_RATE_LIMIT_WAIT_MS = 1000;

export const R2_CREDENTIALS_DOCS_URL =
  'https://void.cloud/guide/platform/installation/credentials#r2-upload-credentials';

/**
 * S3 error codes that mean R2 did not accept the signature on a presigned
 * upload link. The platform signs every link with its own R2 key pair, so
 * these usually point at that pair. Expiry and clock-skew codes are left out:
 * they have other causes.
 */
const R2_CREDENTIAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'Unauthorized',
  'AccessDenied',
  'SignatureDoesNotMatch',
  'InvalidAccessKeyId',
]);

/**
 * S3 error codes R2 answers with HTTP 400 when the Access Key ID is malformed,
 * for example the token value pasted in place of the 32-character key ID.
 */
export const R2_MALFORMED_CREDENTIAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'InvalidArgument',
  'AuthorizationHeaderMalformed',
]);

/** Whether an R2 error answer means R2 rejected the key pair itself. */
export function isR2CredentialRejection(status: number, code: string | undefined): boolean {
  if (!code) {
    return false;
  }
  if (status === 401 || status === 403) {
    return R2_CREDENTIAL_ERROR_CODES.has(code);
  }
  return status === 400 && R2_MALFORMED_CREDENTIAL_ERROR_CODES.has(code);
}

/**
 * Read the `<Code>` value from an S3-style XML error body. Returns
 * `undefined` when the body has no complete, non-empty `<Code>` element.
 */
export function r2ErrorCode(body: string): string | undefined {
  const open = '<Code>';
  const start = body.indexOf(open);
  if (start === -1) {
    return undefined;
  }
  const valueStart = start + open.length;
  const end = body.indexOf('</Code>', valueStart);
  if (end === -1) {
    return undefined;
  }
  const code = body.slice(valueStart, end).trim();
  return code === '' ? undefined : code;
}

function directR2PutErrorMessage(
  status: number,
  hash: string,
  path: string,
  body: string,
  code: string | undefined,
): string {
  if (isR2CredentialRejection(status, code)) {
    return (
      `R2 rejected the upload signature (${code}) for ${path} (${hash}). ` +
      "This usually means the platform's R2 upload credentials are wrong. " +
      'Ask the platform operator to fix it. ' +
      'If you run this platform: set VOID_PLATFORM_R2_ACCESS_KEY_ID and VOID_PLATFORM_R2_SECRET_ACCESS_KEY ' +
      `to a working pair and run \`void platform repair\`. See ${R2_CREDENTIALS_DOCS_URL}`
    );
  }
  return `R2 PUT failed for ${path} (${hash}): ${status}${body ? ` ${body}` : ''}`;
}

export class DirectR2PutError extends Error {
  readonly status: number;
  readonly hash: string;
  readonly path: string;
  /**
   * `body` is the response body text (may be empty / non-text). Useful in
   * the surface error so users can correlate against R2-side errors like
   * `BadDigest` (Content-MD5 mismatch) or signature errors.
   */
  readonly body: string;
  /** S3 `<Code>` parsed from `body`, when R2 returned an XML error. */
  readonly code: string | undefined;

  constructor(status: number, hash: string, path: string, body: string) {
    const code = r2ErrorCode(body);
    super(directR2PutErrorMessage(status, hash, path, body, code));
    this.name = 'DirectR2PutError';
    this.status = status;
    this.hash = hash;
    this.path = path;
    this.body = body;
    this.code = code;
  }
}

export type DirectR2PutItem = {
  /**
   * Asset path relative to the build output (with leading `/`), or a Worker
   * module path relative to the Worker output.
   */
  path: string;
  /** Asset BLAKE3 storage hash or Worker module SHA-256, for log correlation. */
  hash: string;
  /**
   * Bytes to upload. Cleared (set to `undefined`) by `uploadAssetsToR2` after a
   * successful PUT so the buffer becomes eligible for GC as soon as the
   * upload is acknowledged. Callers should not read `body` after the upload
   * completes.
   */
  body: Buffer | undefined;
  /** Presigned URL from `requestUploadUrls` or `requestWorkerUploadUrls`. */
  url: string;
  /** Headers the platform required us to send (e.g. Content-Md5, Content-Type). */
  headers: Record<string, string>;
  /**
   * The PUT is conditional on a content-addressed key (`If-None-Match: *`, or
   * `If-Match` to replace wrong bytes). R2's 412 means another upload got
   * there first and counts as uploaded: admission checks the store again.
   */
  existingIsUploaded?: boolean;
};

/**
 * Issue direct-to-R2 PUTs for every item in `items` (assets or Worker
 * modules), bounded to `R2_PUT_CONCURRENCY` requests and
 * `R2_PUT_MAX_BYTES_IN_FLIGHT` bytes. Surfaces the first failure
 * (429/5xx after retry exhaustion, other 4xx immediately) as a `DirectR2PutError`
 * carrying the item path and hash so the user can correlate against the
 * JSONL log, and cancels the other open PUTs.
 *
 * Logs `r2_put_start` / `r2_put_end` per asset, plus `r2_put_retry` on
 * each retry attempt. Per-asset durations help identify slow uploads.
 *
 * Memory: each successful PUT clears `item.body` and invokes `onAfterPut`
 * so the caller can drop its own ref (e.g. delete from the in-memory
 * `assetFiles` cache). For huge deploys this keeps peak memory bounded by
 * the upload concurrency rather than the total bundle size.
 */
export async function uploadAssetsToR2(
  items: Array<DirectR2PutItem>,
  cliLog: CliLogger | undefined,
  fetchImpl: typeof fetch = fetch,
  onAfterPut?: (item: DirectR2PutItem) => void,
): Promise<void> {
  // The first failure aborts the pool signal, which cancels the other open PUTs.
  await mapPool(
    items,
    async (item, _index, signal) => {
      await uploadOne(item, cliLog, fetchImpl, signal);
      // Drop refs to the asset bytes now that R2 has them. Both the local
      // `body` ref on the item and any caller-side ref (via `onAfterPut`)
      // are released so the buffer becomes eligible for GC under bounded
      // concurrency.
      item.body = undefined;
      onAfterPut?.(item);
    },
    {
      concurrency: R2_PUT_CONCURRENCY,
      weight: { of: (item) => item.body?.length ?? 0, max: R2_PUT_MAX_BYTES_IN_FLIGHT },
    },
  );
}

async function uploadOne(
  item: DirectR2PutItem,
  cliLog: CliLogger | undefined,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<void> {
  // Capture the body up-front. The pool only clears `item.body` AFTER
  // `uploadOne` returns successfully, so it is guaranteed defined here for
  // all attempts of this single PUT.
  if (!item.body) {
    throw new Error(`internal: uploadOne invoked for ${item.path} with no body`);
  }
  const body = item.body;
  const fields = { hash: item.hash, path: item.path };
  const startedAt = Date.now();
  cliLog?.info('r2_put_start', { ...fields, sizeBytes: body.length });

  let rateLimited = false;
  let status: number;
  try {
    status = await retry(
      async (attempt, signal) => {
        if (rateLimited) {
          // R2 permits one write per second to the same object key.
          await sleep(R2_RATE_LIMIT_WAIT_MS - RETRY_BACKOFF_MS[attempt - 1], signal);
          rateLimited = false;
        }
        // A rejected fetch is a network-level error, retried like a 5xx.
        const res = await fetchImpl(item.url, {
          method: 'PUT',
          // Clone the buffer into a fresh Uint8Array view so each retry sees
          // an independent body. Reusing the same Buffer across retries is
          // safe with `fetch` (it consumes once), but explicit here.
          body: new Uint8Array(body) as BodyInit,
          headers: item.headers,
          signal,
        });
        if (res.ok || (res.status === 412 && item.existingIsUploaded)) {
          if (!res.ok) {
            // Drain the body so the connection is reusable.
            await safeReadText(res);
          }
          return res.status;
        }
        rateLimited = res.status === 429;
        // Drain the body so the connection is reusable. Truncate for log
        // correlation — full R2 error bodies can be verbose.
        throw new DirectR2PutError(
          res.status,
          item.hash,
          item.path,
          truncate(await safeReadText(res)),
        );
      },
      {
        delays: RETRY_BACKOFF_MS,
        signal,
        retryOn(error, attempt) {
          const httpError = error instanceof DirectR2PutError ? error : undefined;
          if (httpError && httpError.status !== 429 && httpError.status < 500) {
            return false;
          }
          cliLog?.warn('r2_put_retry', {
            ...fields,
            attempt: attempt + 1,
            status: httpError?.status ?? 0,
            ...(httpError ? { body: httpError.body } : { error: errorMessage(error) }),
          });
          return true;
        },
      },
    );
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (signal.aborted) {
      // Another PUT failed first; its error is the one surfaced.
      cliLog?.info('r2_put_end', { ...fields, durationMs, cancelled: true });
      throw err;
    }
    if (err instanceof DirectR2PutError) {
      cliLog?.error('r2_put_end', undefined, {
        ...fields,
        durationMs,
        status: err.status,
        body: err.body,
      });
      throw err;
    }
    cliLog?.error('r2_put_end', err, { ...fields, durationMs, status: 0 });
    throw new DirectR2PutError(0, item.hash, item.path, errorMessage(err));
  }
  cliLog?.info('r2_put_end', {
    ...fields,
    durationMs: Date.now() - startedAt,
    status,
    ...(status === 412 && { alreadyStored: true }),
  });
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

function truncate(s: string): string {
  return s.length > 500 ? `${s.slice(0, 500)}...` : s;
}
