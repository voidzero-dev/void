import { sha256Hex } from '@void/deploy-core';
import { retry, within } from '@void/deploy-core/async';
import {
  streamSha256,
  trackedModuleStream,
  withKnownLength,
  WorkerModuleIntegrityError,
} from '../worker-upload.ts';
import type { TrackedStream, WorkerModule } from '../worker-upload.ts';

type SnapshotBody = Readonly<{
  value: string | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>;
  failure?: TrackedStream['failure'];
  release?: TrackedStream['release'];
}>;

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
    digest ?? (await sha256Hex(typeof value === 'string' ? value : new Uint8Array(value))),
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
  let etag = replace;
  // The failure of an attempt that may be tried again; any other ends the write.
  let unconfirmed: Error | undefined;
  await retry(
    async (_attempt, signal) => {
      const { value, failure: sourceFailure, release } = body();
      let failure: unknown;
      try {
        // R2 calls take no signal, so an aborted call is left to finish on its
        // own; snapshot writes are conditional, so a late one cannot replace a
        // verified copy.
        const written = await within(signal, () =>
          bucket.put(key, value, {
            onlyIf: etag === undefined ? { etagDoesNotMatch: '*' } : { etagMatches: etag },
          }),
        );
        if (written) {
          return;
        }
      } catch (error) {
        signal.throwIfAborted();
        // Source bytes that fail their integrity check fail every retry too.
        const integrity = sourceFailure?.();
        if (integrity instanceof WorkerModuleIntegrityError) {
          throw integrity;
        }
        failure = error;
      } finally {
        release?.(signal.reason);
      }
      // R2 reads are strongly consistent. Verify an acknowledged or ambiguous
      // write before accepting it; the condition also fences any late PUT.
      const stored = await within(signal, async () => {
        const object = await bucket.get(key);
        return (
          object && {
            etag: object.etag,
            digest: await streamSha256(object.body as ReadableStream<Uint8Array>, signal),
          }
        );
      });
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
      unconfirmed = new Error(`Could not store custom Durable Object release snapshot: ${key}`, {
        cause: failure,
      });
      throw unconfirmed;
    },
    {
      delays: Array.from({ length: SNAPSHOT_PUT_ATTEMPTS - 1 }, (_, attempt) => 200 * 2 ** attempt),
      retryOn: (error) => error === unconfirmed,
      signal,
    },
  );
}
