import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vite-plus/test';
import {
  ReleasePackError,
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
