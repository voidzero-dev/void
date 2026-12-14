/**
 * Release module packs (design doc 0098).
 *
 * A deployment with custom Durable Objects keeps its modules, in upload
 * order, in one R2 object beside its release snapshot. Each host replay then
 * takes one read instead of one per module, and the next upload reads the
 * modules it keeps from the live release's pack. The snapshot lists the module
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

/**
 * A pack write is dropped when R2 takes no chunk for this long while the writer
 * waits on it: a chunk it has not taken, or its answer once the body ended.
 * It is well under `WORKER_UPLOAD_IDLE_MS`, so a stalled pack costs the upload
 * time but never the attempt.
 */
export const RELEASE_PACK_IDLE_MS = 10_000;

/** A pack write in step with an upload body, and whether it was stored. */
export type ReleasePackWriter = ModuleCopy &
  Readonly<{
    /**
     * Whether the pack was stored. Call it once the body closed or aborted
     * the copy; it then settles within `RELEASE_PACK_IDLE_MS`.
     */
    stored(): Promise<boolean>;
  }>;

/**
 * Write `length` bytes of modules to `key` as an upload body yields them.
 * A failed or stalled write drops the pack without failing the body. The
 * write has a fixed length, so a body that stops early stores nothing. A drop
 * errors the stream the put reads, which ends the put and every write waiting
 * on it. A put that already has every byte may still land; the pack is a cache.
 */
export function writeReleasePack(
  bucket: Pick<R2Bucket, 'put'>,
  key: string,
  length: number,
): ReleasePackWriter {
  let body!: TransformStreamDefaultController<Uint8Array>;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      body = controller;
    },
  });
  const writer = writable.getWriter();
  let ended = false;
  let settle: (stored: boolean) => void = noop;
  const stored = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = (reason: unknown) => {
    if (!ended) {
      ended = true;
      clearTimeout(timer);
      settle(false);
      // Unlike aborting the writer, this also ends a write the put is not reading.
      body.error(reason);
    }
  };
  // Writes, and the put's answer once the body ended, that R2 has yet to give.
  let waiting = 0;
  const idle = () =>
    end(
      new DOMException(
        `The release pack took no chunk for ${RELEASE_PACK_IDLE_MS / 1000} seconds.`,
        'TimeoutError',
      ),
    );
  const wait = async (step: Promise<unknown>) => {
    // The limit runs from when R2 last finished a step, not from the last
    // write queued, so writes that keep arriving cannot keep a stall alive.
    if (waiting++ === 0) {
      timer = setTimeout(idle, RELEASE_PACK_IDLE_MS);
    }
    try {
      await step;
    } catch (error) {
      end(error);
    } finally {
      waiting--;
      clearTimeout(timer);
      // Each step R2 finishes restarts the limit for the rest.
      if (waiting > 0) {
        timer = setTimeout(idle, RELEASE_PACK_IDLE_MS);
      }
    }
  };
  // A put that fails reads no more, so it ends the writes still waiting on it.
  void bucket.put(key, withKnownLength(readable, length)).then(
    () => settle(true),
    (error: unknown) => end(error),
  );
  return {
    // Once the pack has ended, both settle at once.
    write: (chunk) => wait(writer.write(chunk)),
    close() {
      writer.close().catch(noop);
      void wait(stored);
    },
    abort(reason) {
      end(reason ?? new Error('The upload body stopped.'));
    },
    stored: () => stored,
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

/** Why a pack read fell back to the store. */
export type PackFallback = 'missing' | 'size' | 'unreadable';

/**
 * Whether a release pack read is in flight, and once the pack was opened,
 * why the modules read the store instead, if they did.
 */
export type ReleasePackProgress = { reading: boolean; fallback?: PackFallback };

type PackState =
  | Readonly<{ kind: 'store'; reason: PackFallback }>
  | {
      kind: 'pack';
      reader: ReadableStreamDefaultReader<Uint8Array>;
      /** The size of each module the pack holds, in order. */
      sizes: ReadonlyArray<number>;
      /** Bytes read past the end of the previous module. */
      rest: Uint8Array | undefined;
      /** The module whose bytes come next. */
      next: number;
    };

/** Tracks the one pack read in flight: first the lookup, then sequential reads. */
function packReads(progress: { reading: boolean }) {
  return async <T>(read: Promise<T>): Promise<T> => {
    progress.reading = true;
    try {
      return await read;
    } finally {
      progress.reading = false;
    }
  };
}

/** The pack at `key`, when it holds exactly `sizes` in total; else the store. */
function openPack(
  bucket: Pick<R2Bucket, 'get'>,
  key: string,
  sizes: ReadonlyArray<number>,
  track: <T>(read: Promise<T>) => Promise<T>,
): Promise<PackState> {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return track(bucket.get(key)).then(
    (object): PackState => {
      if (!object) {
        return { kind: 'store', reason: 'missing' };
      }
      const body = object.body as ReadableStream<Uint8Array>;
      if (object.size !== total) {
        body.cancel().catch(noop);
        return { kind: 'store', reason: 'size' };
      }
      return { kind: 'pack', reader: body.getReader(), sizes, rest: undefined, next: 0 };
    },
    // A pack that cannot be read is not needed.
    (): PackState => ({ kind: 'store', reason: 'unreadable' }),
  );
}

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
  progress: ReleasePackProgress = { reading: false },
): ReadonlyArray<WorkerModule> {
  // Every release module has a recorded digest; without one, read the store.
  const digests = modules.map((module) => module.sha256);
  if (!digests.every((digest): digest is string => digest !== undefined)) {
    return modules;
  }
  const track = packReads(progress);
  let state: Promise<PackState> | undefined;
  const load = () =>
    (state ??= openPack(
      bucket,
      key,
      modules.map((module) => module.size),
      track,
    ));

  return modules.map((module, index) => ({
    name: module.name,
    type: module.type,
    size: module.size,
    sha256: module.sha256,
    async open() {
      const pack = await load();
      if (pack.kind === 'store') {
        progress.fallback = pack.reason;
        return module.open();
      }
      return slice(pack, index, index, digests[index], track, false);
    },
  }));
}

/** One module of a release pack, in pack order. */
export type ReleasePackEntry = Readonly<{ sha256: string; size: number }>;

/**
 * For each module, the index of the base entry it reuses, or -1. Matches
 * equal digests and sizes in order (the n-th copy of a module to the n-th
 * copy in the base), then keeps the longest run of matches whose base
 * indexes increase, so one pass over the base serves them all.
 */
export function matchReleasePackEntries(
  entries: ReadonlyArray<ReleasePackEntry>,
  modules: ReadonlyArray<Pick<WorkerModule, 'sha256' | 'size'>>,
): Array<number> {
  const positions = new Map<string, Array<number>>();
  entries.forEach((entry, index) => {
    const id = `${entry.sha256}:${entry.size}`;
    const list = positions.get(id);
    if (list) {
      list.push(index);
    } else {
      positions.set(id, [index]);
    }
  });
  const candidates = modules.map((module) => {
    const list =
      module.sha256 === undefined ? undefined : positions.get(`${module.sha256}:${module.size}`);
    return list?.shift() ?? -1;
  });
  // Longest increasing subsequence of the candidates, by patience sorting.
  // tails[k] is the module ending the best run of length k + 1 found so far.
  const tails: Array<number> = [];
  const previous = candidates.map(() => -1);
  candidates.forEach((candidate, index) => {
    if (candidate < 0) {
      return;
    }
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (candidates[tails[middle]] < candidate) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    previous[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const matches = candidates.map(() => -1);
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]) {
    matches[index] = candidates[index];
  }
  return matches;
}

/**
 * The modules an upload body reads, and how many match the base pack.
 * `served` counts the modules the pack gave so far, and `fallback` says why
 * the matched modules read the store instead, once the pack was opened.
 */
export type BasePackReading = Readonly<{
  modules: ReadonlyArray<WorkerModule>;
  reused: number;
  served(): number;
  fallback(): PackFallback | undefined;
}>;

/** A reading without a base pack. */
export function storeReading(modules: ReadonlyArray<WorkerModule>): BasePackReading {
  return { modules, reused: 0, served: () => 0, fallback: () => undefined };
}

/**
 * Modules of a new release, those also in a previous release read from its
 * pack at `key` (design doc 0098). `entries` lists the base pack's modules in
 * pack order, from its release snapshot. Matched modules are slices of one
 * read, taken in pack order; the bytes of base modules not reused are read
 * and dropped. The other modules keep their own reads, so an upload body
 * still opens them ahead. Each slice is checked against its size and digest.
 * A base that is missing or has another size falls back to `modules`.
 */
export function basePackModules(
  bucket: Pick<R2Bucket, 'get'>,
  key: string,
  entries: ReadonlyArray<ReleasePackEntry>,
  modules: ReadonlyArray<WorkerModule>,
  progress = { reading: false },
): BasePackReading {
  const matches = matchReleasePackEntries(entries, modules);
  let last = matches.length - 1;
  while (last >= 0 && matches[last] < 0) {
    last--;
  }
  if (last < 0) {
    return storeReading(modules);
  }
  const track = packReads(progress);
  let state: Promise<PackState> | undefined;
  const load = () =>
    (state ??= openPack(
      bucket,
      key,
      entries.map((entry) => entry.size),
      track,
    ));
  let reused = 0;
  let served = 0;
  let fallback: PackFallback | undefined;
  let from = 0;
  const wrapped = modules.map((module, index): WorkerModule => {
    const at = matches[index];
    const sha256 = module.sha256;
    if (at < 0 || sha256 === undefined) {
      return module;
    }
    reused++;
    const start = from;
    from = at + 1;
    return {
      name: module.name,
      type: module.type,
      size: module.size,
      sha256,
      ...(module.key === undefined ? {} : { key: module.key }),
      async open() {
        const pack = await load();
        if (pack.kind === 'store') {
          fallback = pack.reason;
          return module.open();
        }
        served++;
        return slice(pack, start, at, sha256, track, index === last);
      },
    };
  });
  return { modules: wrapped, reused, served: () => served, fallback: () => fallback };
}

/** Read and drop `length` bytes of the pack. */
async function skip(
  pack: Extract<PackState, { kind: 'pack' }>,
  length: number,
  track: <T>(read: Promise<T>) => Promise<T>,
): Promise<void> {
  let remaining = length;
  while (remaining > 0) {
    let chunk = pack.rest;
    pack.rest = undefined;
    if (!chunk) {
      chunk = await readPack(pack, track);
    }
    if (chunk.byteLength > remaining) {
      pack.rest = chunk.subarray(remaining);
    }
    remaining -= Math.min(remaining, chunk.byteLength);
  }
}

async function readPack(
  pack: Extract<PackState, { kind: 'pack' }>,
  track: <T>(read: Promise<T>) => Promise<T>,
): Promise<Uint8Array> {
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
  return result.value;
}

/**
 * Module `index` of the pack, read once the previous slice ended at module
 * `from`; the modules between are skipped. With `last`, the pack read ends
 * with this slice.
 */
function slice(
  pack: Extract<PackState, { kind: 'pack' }>,
  from: number,
  index: number,
  sha256: string,
  track: <T>(read: Promise<T>) => Promise<T>,
  last: boolean,
): ReadableStream<Uint8Array> {
  const hash = createHash('sha256');
  let remaining = pack.sizes[index];
  let started = false;
  // No pull before the first read: an opened slice waits for its turn.
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!started) {
          if (pack.next !== from) {
            // A body that reads out of order would do so from the store too:
            // fail rather than fall back.
            throw new Error('Release pack modules were read out of order.');
          }
          started = true;
          let gap = 0;
          for (let skipped = from; skipped < index; skipped++) {
            gap += pack.sizes[skipped];
          }
          await skip(pack, gap, track);
          pack.next = index;
        }
        let chunk = pack.rest;
        pack.rest = undefined;
        if (remaining > 0 && !chunk) {
          chunk = await readPack(pack, track);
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
        if (last) {
          // Nothing reads the rest of the pack.
          pack.reader.cancel().catch(noop);
        }
        controller.close();
      },
      cancel(reason) {
        pack.reader.cancel(reason).catch(noop);
      },
    },
    { highWaterMark: 0 },
  );
}
