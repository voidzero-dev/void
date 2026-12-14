import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vite-plus/test';
import {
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

  it('refuses a slice read before the module ahead of it ends', async () => {
    const reads: Array<string> = [];
    const { bucket } = packBucket(encoder.encode(Object.values(sources).join('')));
    const modules = releasePackModules(bucket, KEY, release(reads));
    await modules[0].open();
    const second = await modules[2].open();
    await expect(text(second)).rejects.toBeInstanceOf(ReleasePackError);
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
    expect(await pack.stored(new AbortController().signal)).toBe(true);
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
    expect(await pack.stored(new AbortController().signal)).toBe(false);
  });

  it('stops waiting for a pack when the upload watchdog fires', async () => {
    const bucket = {
      // Never reads the body.
      put: () => new Promise(() => {}),
    } as unknown as R2Bucket;
    const pack = writeReleasePack(bucket, KEY, 39);
    const watchdog = new AbortController();
    const stored = pack.stored(watchdog.signal);
    watchdog.abort(new Error('idle'));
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
    expect(await pack.stored(new AbortController().signal)).toBe(false);
    await expect(result).rejects.toBeDefined();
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
    expect(await writer.stored(new AbortController().signal)).toBe(true);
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
