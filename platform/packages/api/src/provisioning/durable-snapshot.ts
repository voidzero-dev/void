import { setTimeout as delay } from 'node:timers/promises';
import {
  consumeStream,
  streamSha256,
  trackedModuleStream,
  withKnownLength,
  WorkerModuleIntegrityError,
} from '../worker-upload.ts';
import type { TrackedStream, WorkerModule } from '../worker-upload.ts';

export async function snapshotDigest(value: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = new Uint8Array(
    typeof value === 'string'
      ? new TextEncoder().encode(value)
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : value,
  );
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

type SnapshotBody = Readonly<{
  value: string | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>;
  failure?: TrackedStream['failure'];
  release?: TrackedStream['release'];
}>;

/**
 * Wait for `promise` until `signal` aborts. R2 binding calls take no signal,
 * so an aborted call is left to finish on its own; snapshot writes are
 * conditional, so a late one cannot replace a verified copy.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Buffer one full R2 asset for the upload, within the restore's deadline. */
export async function readSnapshotAsset(
  object: Pick<R2ObjectBody, 'body' | 'size'>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(object.size);
  let offset = 0;
  await consumeStream(object.body as ReadableStream<Uint8Array>, signal, (chunk) => {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  });
  if (offset !== bytes.length) {
    throw new Error('Custom Durable Object asset ended before its recorded size.');
  }
  return bytes;
}

/** Immutable release writes can be recovered after a lost R2 acknowledgement. */
export async function putDurableSnapshotObject(
  bucket: Pick<R2Bucket, 'put' | 'get'>,
  key: string,
  value: string | ArrayBuffer | Uint8Array,
  digest?: string,
  signal?: AbortSignal,
): Promise<void> {
  await putVerifiedSnapshotObject(
    bucket,
    key,
    digest ?? (await snapshotDigest(value)),
    () => ({ value }),
    signal,
  );
}

/** Writes one snapshot object tries before it gives up. */
export const SNAPSHOT_PUT_ATTEMPTS = 3;

/**
 * Stream one Worker module into an immutable release copy. With `replace`,
 * overwrite only the object with that ETag, which holds the wrong bytes.
 */
export async function putDurableSnapshotModule(
  bucket: Pick<R2Bucket, 'put' | 'get'>,
  key: string,
  module: WorkerModule,
  digest: string,
  signal?: AbortSignal,
  replace?: string,
): Promise<void> {
  await putVerifiedSnapshotObject(
    bucket,
    key,
    digest,
    () => {
      // A stream is written once, so every attempt reopens the module.
      const source = trackedModuleStream(module);
      return {
        value: withKnownLength(source.stream, module.size),
        failure: source.failure,
        release: source.release,
      };
    },
    signal,
    replace,
  );
}

async function putVerifiedSnapshotObject(
  bucket: Pick<R2Bucket, 'put' | 'get'>,
  key: string,
  expected: string,
  body: () => SnapshotBody,
  signal: AbortSignal | undefined,
  replace?: string,
): Promise<void> {
  let failure: unknown;
  let etag = replace;
  for (let attempt = 0; attempt < SNAPSHOT_PUT_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    const { value, failure: sourceFailure, release } = body();
    try {
      const written = await untilAborted(
        bucket.put(key, value, {
          onlyIf: etag === undefined ? { etagDoesNotMatch: '*' } : { etagMatches: etag },
        }),
        signal,
      );
      if (written) {
        return;
      }
    } catch (error) {
      signal?.throwIfAborted();
      // Source bytes that fail their integrity check fail every retry too.
      const integrity = sourceFailure?.();
      if (integrity instanceof WorkerModuleIntegrityError) {
        throw integrity;
      }
      failure = error;
    } finally {
      release?.(signal?.reason);
    }
    // R2 reads are strongly consistent. Verify an acknowledged or ambiguous
    // write before accepting it; the condition also fences any late PUT.
    const stored = await untilAborted(
      bucket.get(key).then(
        async (object) =>
          object && {
            etag: object.etag,
            digest: await streamSha256(object.body as ReadableStream<Uint8Array>, signal),
          },
      ),
      signal,
    );
    if (stored) {
      if (stored.digest === expected) {
        return;
      }
      // The wrong bytes being replaced are still there: try again.
      if (etag === undefined || stored.etag !== etag) {
        // Another copy holds other bytes; no retry changes that.
        throw new WorkerModuleIntegrityError(
          `Custom Durable Object release snapshot changed: ${key}`,
        );
      }
    } else {
      // The object being replaced is gone, so write it as a new one.
      etag = undefined;
    }
    if (attempt < SNAPSHOT_PUT_ATTEMPTS - 1) {
      await delay(200 * 2 ** attempt, undefined, { signal });
    }
  }
  throw new Error(`Could not store custom Durable Object release snapshot: ${key}`, {
    cause: failure,
  });
}
