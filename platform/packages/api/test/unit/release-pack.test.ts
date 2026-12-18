import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { releasePackEntries } from '../../src/provisioning/durable-objects.ts';
import {
  RELEASE_PACK_IDLE_MS,
  ReleasePackError,
  basePackModules,
  matchReleasePackEntries,
  releasePackModules,
  writeReleasePack,
} from '../../src/provisioning/release-pack.ts';
import { blobWorkerModule, workerUploadBody } from '../../src/worker-upload.ts';
import type { WorkerModule } from '../../src/worker-upload.ts';

const encoder = new TextEncoder();
const KEY = 'worker-bundles/p/d/durable/modules.pack';

function storeModule(name: string, text: string, reads: Array<string>): WorkerModule {
  const bytes = encoder.encode(text);
  return {
    name,
    type: 'application/javascript+module',
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => {
      reads.push(name);
      return new Blob([bytes]).stream();
    },
  };
}

/** A pack body that yields `chunk`-byte pieces, which straddle module ends. */
function packBucket(bytes: Uint8Array | null, chunk = 3) {
  const state = { gets: 0 };
  return {
    state,
    bucket: {
      async get() {
        state.gets++;
        if (!bytes) {
          return null;
        }
        let offset = 0;
        return {
          size: bytes.byteLength,
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= bytes.byteLength) {
                controller.close();
                return;
              }
              controller.enqueue(bytes.slice(offset, offset + chunk));
              offset += chunk;
            },
          }),
        };
      },
    } as unknown as R2Bucket,
  };
}

async function text(stream: ReadableStream<Uint8Array>) {
  return new Response(stream).text();
}

const sources = { 'a.js': 'export const a = 1;', 'empty.js': '', 'b.js': 'export const b = 22;' };

function release(reads: Array<string>) {
  return Object.entries(sources).map(([name, code]) => storeModule(name, code, reads));
}

describe('release packs', () => {
  it('reads every module from one pack in an upload body', async () => {
    const reads: Array<string> = [];
    const { bucket, state } = packBucket(encoder.encode(Object.values(sources).join('')));
    const modules = releasePackModules(bucket, KEY, release(reads));
    const body = workerUploadBody({}, modules);
    const sent = await text(body.stream);
    for (const code of Object.values(sources)) {
      expect(sent).toContain(code);
    }
    expect(state.gets).toBe(1);
    expect(reads).toEqual([]);
  });

  it('reads the store when the pack is missing or has another size', async () => {
    for (const bytes of [null, encoder.encode('short')]) {
      const reads: Array<string> = [];
      const modules = releasePackModules(packBucket(bytes).bucket, KEY, release(reads));
      await text(workerUploadBody({}, modules).stream);
      expect(reads).toEqual(Object.keys(sources));
    }
  });

  it('fails a slice whose bytes differ before its last chunk', async () => {
    const reads: Array<string> = [];
    const changed = Object.values(sources).join('').replace('22', '33');
    const modules = releasePackModules(packBucket(encoder.encode(changed)).bucket, KEY, [
      ...release(reads),
    ]);
    const body = workerUploadBody({}, modules);
    await expect(text(body.stream)).rejects.toThrow();
    const failure = body.failure();
    expect(failure).toBeInstanceOf(ReleasePackError);
    expect((failure as ReleasePackError).corrupt).toBe(true);
  });

  it('refuses a slice read before the module ahead of it ends, without falling back', async () => {
    const reads: Array<string> = [];
    const { bucket } = packBucket(encoder.encode(Object.values(sources).join('')));
    const modules = releasePackModules(bucket, KEY, release(reads));
    await modules[0].open();
    const second = await modules[2].open();
    // Reading the store out of order would fail the body the same way, so this
    // is not a pack failure that falls back to it.
    const error = await text(second).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ReleasePackError);
    expect(error).toMatchObject({ message: 'Release pack modules were read out of order.' });
  });

  it('copies only module bytes from an upload body', async () => {
    const reads: Array<string> = [];
    const modules = release(reads);
    let stored = '';
    const bucket = {
      async put(_key: string, value: ReadableStream<Uint8Array>) {
        stored = await text(value);
        return {};
      },
    } as unknown as R2Bucket;
    const total = modules.reduce((sum, module) => sum + module.size, 0);
    const pack = writeReleasePack(bucket, KEY, total);
    const body = workerUploadBody({ secret: 'not-in-pack' }, modules, undefined, pack);
    await text(body.stream);
    expect(await pack.stored()).toBe(true);
    expect(stored).toBe(Object.values(sources).join(''));
  });

  it('drops a pack whose write fails and finishes the body', async () => {
    const reads: Array<string> = [];
    const bucket = {
      // Fails without reading the body.
      put: () => Promise.reject(new Error('put: internal error (10001)')),
    } as unknown as R2Bucket;
    const pack = writeReleasePack(bucket, KEY, 39);
    const body = workerUploadBody({}, release(reads), undefined, pack);
    expect(await text(body.stream)).toContain('export const b = 22;');
    expect(await pack.stored()).toBe(false);
  });

  it('stops waiting for a put that never answers once the body aborts the copy', async () => {
    const bucket = {
      // Never reads the body.
      put: () => new Promise(() => {}),
    } as unknown as R2Bucket;
    const pack = writeReleasePack(bucket, KEY, 39);
    const stored = pack.stored();
    pack.abort(new Error('idle'));
    expect(await stored).toBe(false);
  });

  it('stores nothing when the body stops early', async () => {
    let result: Promise<string> | undefined;
    const bucket = {
      put(_key: string, value: ReadableStream<Uint8Array>) {
        result = text(value);
        return result;
      },
    } as unknown as R2Bucket;
    const failing: WorkerModule = {
      ...blobWorkerModule('bad.js', new Blob(['x'])),
      size: 5,
      open: async () =>
        new ReadableStream({
          pull(controller) {
            controller.error(new Error('read failed'));
          },
        }),
    };
    const pack = writeReleasePack(bucket, KEY, 24);
    const body = workerUploadBody({}, [...release([]).slice(0, 1), failing], undefined, pack);
    await expect(text(body.stream)).rejects.toThrow('read failed');
    expect(await pack.stored()).toBe(false);
    await expect(result).rejects.toBeDefined();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Whether `promise` has settled, and with what. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

/** A put that reads `reads` chunks of the pack, then stops reading and never answers. */
function stalledPut(reads = 0) {
  const state = { read: [] as Array<string> };
  const bucket = {
    put(_key: string, value: ReadableStream<Uint8Array>) {
      const reader = value.getReader();
      void (async () => {
        for (let count = 0; count < reads; count++) {
          const { done, value: chunk } = await reader.read();
          if (done) {
            return;
          }
          state.read.push(new TextDecoder().decode(chunk));
        }
      })().catch(() => {});
      return new Promise(() => {});
    },
  } as unknown as R2Bucket;
  return { bucket, state };
}

describe('release pack writes', () => {
  const bytes = (text: string) => encoder.encode(text);

  it('ends a write the put never reads once the body stops', async () => {
    vi.useFakeTimers();
    const pack = writeReleasePack(stalledPut().bucket, KEY, 6);
    const write = track(pack.write(bytes('abc')));
    await vi.advanceTimersByTimeAsync(0);
    expect(write.settled).toBe(false);
    pack.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(write.settled).toBe(true);
    expect(await pack.stored()).toBe(false);
  });

  it('drops a pack the put stops reading, and the body finishes without it', async () => {
    // Real setImmediate lets the body run up to the stall.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bucket, state } = stalledPut(1);
    const pack = writeReleasePack(bucket, KEY, 39);
    const body = workerUploadBody({}, release([]), undefined, pack);
    const sent = track(text(body.stream));
    // Every module has started and none is being read: the body waits on the pack.
    while (body.progress().sourcesStarted < 4 || body.progress().pulling) {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    await vi.advanceTimersByTimeAsync(RELEASE_PACK_IDLE_MS - 1);
    expect(sent.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.settled).toBe(true);
    expect(sent.value).toContain('export const b = 22;');
    expect(state.read).toEqual([sources['a.js']]);
    expect(await pack.stored()).toBe(false);
  });

  it('gives up on a put that takes every byte but never answers', async () => {
    vi.useFakeTimers();
    const { bucket, state } = stalledPut(Infinity);
    const pack = writeReleasePack(bucket, KEY, 6);
    await pack.write(bytes('abc'));
    await pack.write(bytes('def'));
    pack.close();
    const stored = track(pack.stored());
    await vi.advanceTimersByTimeAsync(RELEASE_PACK_IDLE_MS - 1);
    expect(stored.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stored).toEqual({ settled: true, value: false });
    expect(state.read).toEqual(['abc', 'def']);
  });

  it('drops a pack whose put stalls after some queued writes, leaving no timer', async () => {
    vi.useFakeTimers();
    const { bucket, state } = stalledPut(1);
    const pack = writeReleasePack(bucket, KEY, 9);
    const writes = ['abc', 'def', 'ghi'].map((chunk) => track(pack.write(bytes(chunk))));
    pack.close();
    const stored = track(pack.stored());
    await vi.advanceTimersByTimeAsync(0);
    expect(state.read).toEqual(['abc']);
    expect(writes.map((write) => write.settled)).toEqual([true, false, false]);
    // The limit runs from the last write R2 took.
    await vi.advanceTimersByTimeAsync(RELEASE_PACK_IDLE_MS - 1);
    expect(stored.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stored).toEqual({ settled: true, value: false });
    expect(writes.map((write) => write.settled)).toEqual([true, true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops a stalled pack on time while writes keep arriving, as the asset pack queues them', async () => {
    vi.useFakeTimers();
    const { bucket, state } = stalledPut(1);
    const pack = writeReleasePack(bucket, KEY, 12);
    const writes = [track(pack.write(bytes('abc')))];
    await vi.advanceTimersByTimeAsync(0);
    expect(state.read).toEqual(['abc']);
    // R2 takes nothing from here; a new write every 9 s must not keep the pack alive.
    writes.push(track(pack.write(bytes('def'))));
    const stored = track(pack.stored());
    await vi.advanceTimersByTimeAsync(9000);
    writes.push(track(pack.write(bytes('ghi'))));
    await vi.advanceTimersByTimeAsync(RELEASE_PACK_IDLE_MS - 9000 - 1);
    expect(stored.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stored).toEqual({ settled: true, value: false });
    expect(writes.map((write) => write.settled)).toEqual([true, true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a stored pack, with no timer left, when the body aborts afterwards', async () => {
    vi.useFakeTimers();
    const bucket = {
      async put(_key: string, value: ReadableStream<Uint8Array>) {
        await text(value);
        return {};
      },
    } as unknown as R2Bucket;
    const pack = writeReleasePack(bucket, KEY, 3);
    await pack.write(bytes('abc'));
    pack.close();
    expect(await pack.stored()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    pack.abort(new Error('released after the end'));
    expect(await pack.stored()).toBe(true);
  });

  it('ends the put when the body aborts before any write, and takes no more writes', async () => {
    let read: Promise<unknown> | undefined;
    const bucket = {
      put(_key: string, value: ReadableStream<Uint8Array>) {
        read = value.getReader().read();
        return new Promise(() => {});
      },
    } as unknown as R2Bucket;
    const pack = writeReleasePack(bucket, KEY, 3);
    pack.abort(new Error('body stopped'));
    await expect(read).rejects.toEqual(new Error('body stopped'));
    await pack.write(bytes('abc'));
    pack.close();
    expect(await pack.stored()).toBe(false);
  });

  it('keeps a put that takes each queued write just inside the limit', async () => {
    vi.useFakeTimers();
    const taken: Array<string> = [];
    const bucket = {
      async put(_key: string, value: ReadableStream<Uint8Array>) {
        const reader = value.getReader();
        for (;;) {
          await new Promise((resolve) => {
            setTimeout(resolve, RELEASE_PACK_IDLE_MS - 1);
          });
          const { done, value: chunk } = await reader.read();
          if (done) {
            return {};
          }
          taken.push(new TextDecoder().decode(chunk));
        }
      },
    } as unknown as R2Bucket;
    const pack = writeReleasePack(bucket, KEY, 9);
    // Queued like the asset pack does: the last write waits on the two before it.
    const writes = ['abc', 'def', 'ghi'].map((chunk) => pack.write(bytes(chunk)));
    pack.close();
    const stored = track(pack.stored());
    await vi.advanceTimersByTimeAsync(4 * (RELEASE_PACK_IDLE_MS - 1));
    await Promise.all(writes);
    expect(taken).toEqual(['abc', 'def', 'ghi']);
    expect(stored).toEqual({ settled: true, value: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('releasePackEntries', () => {
  /** A snapshot read whose body gives one chunk and then never another. */
  function hungSnapshot() {
    const state = { canceled: [] as Array<unknown> };
    let late: (object: unknown) => void = () => {};
    const object = {
      size: 64,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"v":'));
        },
        pull: () => new Promise<void>(() => {}),
        cancel(reason) {
          state.canceled.push(reason);
        },
      }),
      text() {
        return new Response(this.body).text();
      },
    };
    const env = {
      STATIC_ASSETS_R2: {
        get: () =>
          new Promise((resolve) => {
            late = resolve;
          }),
      },
    } as unknown as Parameters<typeof releasePackEntries>[0];
    return { env, state, answer: () => late(object) };
  }

  /** What `promise` settled with after one turn of the event loop, if anything. */
  async function settledWith(promise: Promise<unknown>) {
    const state: { value?: unknown } = {};
    promise.then(
      (value) => {
        state.value = { resolved: value };
      },
      (error: unknown) => {
        state.value = { rejected: error };
      },
    );
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    return state.value;
  }

  it('stops reading the snapshot body when the signal aborts', async () => {
    const { env, state, answer } = hungSnapshot();
    const controller = new AbortController();
    const entries = releasePackEntries(env, 'p', 'd', controller.signal);
    answer();
    expect(await settledWith(entries)).toBeUndefined();
    const reason = new Error('timed out');
    controller.abort(reason);
    expect(await settledWith(entries)).toEqual({ rejected: reason });
    expect(state.canceled).toEqual([reason]);
  });

  it('cancels a snapshot body that arrives after the signal aborted', async () => {
    const { env, state, answer } = hungSnapshot();
    const controller = new AbortController();
    const entries = releasePackEntries(env, 'p', 'd', controller.signal);
    const reason = new Error('timed out');
    controller.abort(reason);
    expect(await settledWith(entries)).toEqual({ rejected: reason });
    answer();
    await settledWith(Promise.resolve());
    expect(state.canceled).toEqual([undefined]);
  });
});

describe('base packs', () => {
  const base = { 'a.js': 'export const a = 1;', 'gone.js': 'export const gone = 0;', 'b.js': 'b;' };
  const entries = Object.values(base).map((code) => {
    const bytes = encoder.encode(code);
    return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength };
  });
  const packBytes = encoder.encode(Object.values(base).join(''));

  it('reads kept modules from one base read and the rest from the store', async () => {
    const reads: Array<string> = [];
    const { bucket, state } = packBucket(packBytes);
    const modules = [
      storeModule('a.js', base['a.js'], reads),
      storeModule('new.js', 'export const added = 2;', reads),
      storeModule('b.js', base['b.js'], reads),
    ];
    const reading = basePackModules(bucket, KEY, entries, modules);
    expect(reading.reused).toBe(2);
    const sent = await text(workerUploadBody({}, reading.modules).stream);
    expect(sent).toContain(base['a.js']);
    expect(sent).toContain('export const added = 2;');
    expect(sent).toContain(base['b.js']);
    // The skipped module straddles 3-byte chunks.
    expect(sent).not.toContain('gone');
    expect(state.gets).toBe(1);
    expect(reads).toEqual(['new.js']);
    expect(reading.served()).toBe(2);
    expect(reading.fallback()).toBeUndefined();
  });

  it('copies the same bytes it sends', async () => {
    const reads: Array<string> = [];
    const modules = [storeModule('b.js', base['b.js'], reads), storeModule('new.js', 'x;', reads)];
    let stored = '';
    const writer = writeReleasePack(
      {
        async put(_key: string, value: ReadableStream<Uint8Array>) {
          stored = await text(value);
          return {};
        },
      } as unknown as R2Bucket,
      KEY,
      5,
    );
    const reading = basePackModules(packBucket(packBytes).bucket, KEY, entries, modules);
    await text(workerUploadBody({}, reading.modules, undefined, writer).stream);
    expect(await writer.stored()).toBe(true);
    expect(stored).toBe('b;x;');
  });

  it('reads the store when the base is missing or has another size, and says so', async () => {
    for (const [bytes, reason] of [
      [null, 'missing'],
      [encoder.encode('short'), 'size'],
    ] as const) {
      const reads: Array<string> = [];
      const modules = [storeModule('a.js', base['a.js'], reads)];
      const reading = basePackModules(packBucket(bytes).bucket, KEY, entries, modules);
      await text(workerUploadBody({}, reading.modules).stream);
      expect(reads).toEqual(['a.js']);
      // The module matched the base, but the base served none.
      expect(reading.reused).toBe(1);
      expect(reading.served()).toBe(0);
      expect(reading.fallback()).toBe(reason);
    }
  });

  it('fails a base slice whose bytes differ as a pack error, not a module error', async () => {
    const changed = encoder.encode(Object.values(base).join('').replace('a = 1', 'a = 9'));
    const modules = [storeModule('a.js', base['a.js'], [])];
    const reading = basePackModules(packBucket(changed).bucket, KEY, entries, modules);
    const body = workerUploadBody({}, reading.modules);
    await expect(text(body.stream)).rejects.toThrow();
    expect(body.failure()).toBeInstanceOf(ReleasePackError);
    expect((body.failure() as ReleasePackError).corrupt).toBe(true);
  });

  it('keeps inline modules without a digest on their own read', () => {
    const inline = blobWorkerModule('a.js', new Blob([base['a.js']]));
    const reading = basePackModules(packBucket(packBytes).bucket, KEY, entries, [inline]);
    expect(reading.reused).toBe(0);
    expect(reading.modules[0]).toBe(inline);
  });

  it('matches the longest run of modules in base order', () => {
    const entry = (sha256: string) => ({ sha256, size: 1 });
    const module = (sha256: string) => ({ sha256, size: 1 });
    // A module moved to the front costs one store read, not the rest.
    expect(
      matchReleasePackEntries(['a', 'b', 'c', 'd'].map(entry), ['d', 'a', 'b', 'c'].map(module)),
    ).toEqual([-1, 0, 1, 2]);
    // Copies match copies in order; another size is another module.
    expect(
      matchReleasePackEntries(['a', 'a', 'b'].map(entry), [
        module('a'),
        { sha256: 'b', size: 2 },
        module('a'),
        module('a'),
      ]),
    ).toEqual([0, -1, 1, -1]);
  });
});

describe('release pack writes in workerd', () => {
  /** Runs `body` as a Worker's fetch handler beside the real writer and an R2 bucket. */
  async function inWorkerd(body: string) {
    const root = resolve(import.meta.dirname, '../../src');
    const temporary = await mkdtemp(join(tmpdir(), 'void-release-pack-'));
    let runtime: Miniflare | undefined;
    try {
      await writeFile(
        join(temporary, 'worker.ts'),
        `import { writeReleasePack } from ${JSON.stringify(join(root, 'provisioning/release-pack.ts'))};
export default { async fetch(request, env) { ${body} } };`,
      );
      await build({
        configFile: false,
        logLevel: 'silent',
        ssr: { noExternal: true },
        build: {
          ssr: join(temporary, 'worker.ts'),
          outDir: temporary,
          emptyOutDir: false,
          target: 'esnext',
          rollupOptions: {
            external: [/^cloudflare:/, /^node:/],
            output: { entryFileNames: 'worker.mjs', codeSplitting: false },
          },
        },
      });
      runtime = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          compatibilityDate: '2026-02-12',
          compatibilityFlags: ['nodejs_compat'],
          r2Buckets: ['PACKS'],
          modulesRoot: temporary,
          scriptPath: join(temporary, 'worker.mjs'),
        }),
      );
      return await (await runtime.dispatchFetch('http://localhost/')).json();
    } finally {
      await runtime?.dispose();
      await rm(temporary, { recursive: true, force: true });
    }
  }

  it('stores a pack whose body ended, through a fixed-length PUT', async () => {
    expect(
      await inWorkerd(`
        const pack = writeReleasePack(env.PACKS, 'pack', 6);
        await pack.write(new TextEncoder().encode('abc'));
        await pack.write(new TextEncoder().encode('def'));
        pack.close();
        const stored = await pack.stored();
        return Response.json({ stored, text: await (await env.PACKS.get('pack'))?.text() });
      `),
    ).toEqual({ stored: true, text: 'abcdef' });
  });

  it('stores nothing and ends the PUT when the body aborts mid-pack', async () => {
    expect(
      await inWorkerd(`
        const ended = Promise.withResolvers();
        const bucket = { put: (...args) => env.PACKS.put(...args).finally(() => ended.resolve()) };
        const pack = writeReleasePack(bucket, 'pack', 6);
        await pack.write(new TextEncoder().encode('abc'));
        pack.abort(new Error('body stopped'));
        const stored = await pack.stored();
        const putEnded = await Promise.race([
          ended.promise.then(() => true),
          scheduler.wait(5000).then(() => false),
        ]);
        return Response.json({ stored, putEnded, object: await env.PACKS.head('pack') });
      `),
    ).toEqual({ stored: false, putEnded: true, object: null });
  });

  it('ends a write the PUT never reads once the body aborts', async () => {
    expect(
      await inWorkerd(`
        // Takes the fixed-length body and never reads it, so writes stall once its buffer fills.
        const length = 16 * 1024 * 1024;
        const pack = writeReleasePack({ put: () => new Promise(() => {}) }, 'pack', length);
        const chunk = new Uint8Array(64 * 1024);
        let stalled;
        for (let written = 0; written < length && !stalled; written += chunk.byteLength) {
          const write = pack.write(chunk);
          const taken = await Promise.race([
            write.then(() => true),
            scheduler.wait(10).then(() => false),
          ]);
          if (!taken) stalled = write;
        }
        if (!stalled) return Response.json({ stalled: false });
        pack.abort(new Error('body stopped'));
        const ended = await Promise.race([
          stalled.then(() => true),
          scheduler.wait(5000).then(() => false),
        ]);
        return Response.json({ stalled: true, ended, stored: await pack.stored() });
      `),
    ).toEqual({ stalled: true, ended: true, stored: false });
  });
});
