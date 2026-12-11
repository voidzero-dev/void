/**
 * Release module packs (design doc 0098).
 *
 * A deployment with custom Durable Objects keeps its modules, in upload
 * order, in one R2 object beside its release snapshot. Each host replay then
 * takes one read instead of one per module. The snapshot lists the module
 * sizes and digests, so the pack has no index of its own. It is a cache: the
 * module store keeps every byte, and a missing or damaged pack costs time,
 * not correctness.
 */
import { createHash } from 'node:crypto';
import { withKnownLength } from '../worker-upload.ts';
import type { ModuleCopy, WorkerModule } from '../worker-upload.ts';

export function releasePackKey(projectId: string, deploymentId: string): string {
  return `worker-bundles/${projectId}/${deploymentId}/durable/modules.pack`;
}

const noop = () => {};

/** A pack write in step with an upload body, and whether it was stored. */
export type ReleasePackWriter = ModuleCopy &
  Readonly<{
    /** Whether the pack was stored; false once `signal` aborts first. */
    stored(signal: AbortSignal): Promise<boolean>;
  }>;

/**
 * Write `length` bytes of modules to `key` as an upload body yields them.
 * A failed write drops the pack without failing the body. The write has a
 * fixed length, so a body that stops early stores nothing. The writer has no
 * timer of its own: a write that hangs holds the body, and the upload's idle
 * watchdog (`WORKER_UPLOAD_IDLE_MS`) cuts it and reports a stall on the copy.
 */
export function writeReleasePack(
  bucket: Pick<R2Bucket, 'put'>,
  key: string,
  length: number,
): ReleasePackWriter {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let failed = false;
  const fail = (reason?: unknown) => {
    if (!failed) {
      failed = true;
      writer.abort(reason).catch(noop);
    }
  };
  let settle: () => void = noop;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const put = bucket.put(key, withKnownLength(readable, length)).then(
    () => !failed,
    (error: unknown) => {
      fail(error);
      return false;
    },
  );
  void put.finally(() => settle());
  return {
    async write(chunk) {
      if (failed) {
        return;
      }
      // A put that ended early never reads the rest, so stop waiting for it.
      const written = await Promise.race([
        writer.write(chunk).then(
          () => true,
          () => false,
        ),
        settled.then(() => false),
      ]);
      if (!written) {
        fail(new Error('The release pack write failed.'));
      }
    },
    close() {
      if (!failed) {
        writer.close().catch(noop);
      }
    },
    abort(reason) {
      fail(reason ?? new Error('The upload body stopped.'));
    },
    async stored(signal) {
      if (signal.aborted) {
        fail(signal.reason);
        return false;
      }
      const abort = () => fail(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        return await Promise.race([
          put,
          new Promise<false>((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true });
          }),
        ]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
  };
}

/** The pack ended early, failed to read, or held other bytes than the release. */
export class ReleasePackError extends Error {
  constructor(
    message: string,
    /** The pack holds bytes that differ from the release, so it should go. */
    readonly corrupt: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

type PackState =
  | Readonly<{ kind: 'store' }>
  | {
      kind: 'pack';
      reader: ReadableStreamDefaultReader<Uint8Array>;
      /** Bytes read past the end of the previous module. */
      rest: Uint8Array | undefined;
      /** The module whose bytes come next. */
      next: number;
    };

/**
 * The release modules, read from the pack at `key` when it holds exactly
 * their total size, else from where `modules` read them. The pack is read on
 * the first open. Modules must then be read in order, each to its end, as an
 * upload body does; one opened ahead reads nothing until its turn. Each slice
 * is checked against its size and digest, and fails before its last chunk
 * when they differ.
 */
export function releasePackModules(
  bucket: Pick<R2Bucket, 'get'>,
  key: string,
  modules: ReadonlyArray<WorkerModule>,
  progress = { reading: false },
): ReadonlyArray<WorkerModule> {
  // Every release module has a recorded digest; without one, read the store.
  const digests = modules.map((module) => module.sha256);
  if (!digests.every((digest): digest is string => digest !== undefined)) {
    return modules;
  }
  const total = modules.reduce((sum, module) => sum + module.size, 0);
  // One pack read is in flight at a time: first the lookup, then sequential slices.
  const track = async <T>(read: Promise<T>): Promise<T> => {
    progress.reading = true;
    try {
      return await read;
    } finally {
      progress.reading = false;
    }
  };
  let state: Promise<PackState> | undefined;
  const load = () =>
    (state ??= track(bucket.get(key)).then(
      (object): PackState => {
        if (!object) {
          return { kind: 'store' };
        }
        const body = object.body as ReadableStream<Uint8Array>;
        if (object.size !== total) {
          body.cancel().catch(noop);
          return { kind: 'store' };
        }
        return { kind: 'pack', reader: body.getReader(), rest: undefined, next: 0 };
      },
      // A pack that cannot be read is not needed.
      (): PackState => ({ kind: 'store' }),
    ));

  return modules.map((module, index) => ({
    name: module.name,
    type: module.type,
    size: module.size,
    sha256: module.sha256,
    async open() {
      const pack = await load();
      return pack.kind === 'store'
        ? module.open()
        : slice(pack, index, module.size, digests[index], track);
    },
  }));
}

function slice(
  pack: Extract<PackState, { kind: 'pack' }>,
  index: number,
  size: number,
  sha256: string,
  track: <T>(read: Promise<T>) => Promise<T>,
): ReadableStream<Uint8Array> {
  const hash = createHash('sha256');
  let remaining = size;
  let started = false;
  // No pull before the first read: an opened slice waits for its turn.
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!started) {
          if (pack.next !== index) {
            throw new ReleasePackError('Release pack modules were read out of order.', false);
          }
          started = true;
        }
        let chunk = pack.rest;
        pack.rest = undefined;
        if (remaining > 0 && !chunk) {
          let result: ReadableStreamReadResult<Uint8Array>;
          try {
            result = await track(pack.reader.read());
          } catch (error) {
            throw new ReleasePackError('The release pack could not be read.', false, {
              cause: error,
            });
          }
          if (result.done) {
            throw new ReleasePackError('The release pack ended early.', true);
          }
          chunk = result.value;
        }
        if (chunk && chunk.byteLength > remaining) {
          pack.rest = chunk.subarray(remaining);
          chunk = chunk.subarray(0, remaining);
        }
        if (chunk) {
          remaining -= chunk.byteLength;
          hash.update(chunk);
        }
        if (remaining > 0) {
          if (chunk) {
            controller.enqueue(chunk);
          }
          return;
        }
        if (hash.digest('hex') !== sha256) {
          throw new ReleasePackError('A release pack module differs from the release.', true);
        }
        if (chunk?.byteLength) {
          controller.enqueue(chunk);
        }
        pack.next++;
        controller.close();
      },
      cancel(reason) {
        pack.reader.cancel(reason).catch(noop);
      },
    },
    { highWaterMark: 0 },
  );
}
