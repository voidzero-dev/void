import { describe, expect, it } from 'vite-plus/test';
import {
  ASSET_PACK_MAX_BYTES,
  readAssetPack,
  writeAssetPack,
} from '../../src/deploy/asset-pack.ts';

const enc = new TextEncoder();

/**
 * An R2 stand-in that keeps what a put's stream yields. A put whose stream
 * errors stores nothing, unless `partial` keeps the bytes it got first.
 */
function memoryBucket({ partial = false } = {}) {
  const objects = new Map<string, Uint8Array>();
  const puts: Array<Promise<unknown>> = [];
  return {
    objects,
    settled: () => Promise.allSettled(puts),
    put(key: string, value: ReadableStream<Uint8Array>) {
      const chunks: Array<Uint8Array> = [];
      const keep = () => {
        const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
        chunks.reduce((offset, chunk) => (bytes.set(chunk, offset), offset + chunk.byteLength), 0);
        objects.set(key, bytes);
      };
      const put = value
        .pipeTo(
          new WritableStream<Uint8Array>({ write: (chunk) => void chunks.push(chunk.slice()) }),
        )
        .then(keep, (error: unknown) => {
          if (!partial) {
            throw error;
          }
          keep();
        })
        .then(() => null);
      puts.push(put);
      return put;
    },
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes
        ? {
            size: bytes.byteLength,
            body: new Response(bytes.slice()).body!,
            arrayBuffer: async () => bytes.slice().buffer,
          }
        : null;
    },
  };
}

const assets = { a: enc.encode('alpha'), b: enc.encode(''), c: enc.encode('charlie!') };
const entries = Object.entries(assets).map(([hash, bytes]) => [hash, bytes.byteLength] as const);

async function readSlices(bucket: ReturnType<typeof memoryBucket>) {
  const read = await readAssetPack(bucket as unknown as R2Bucket, 'pack');
  expect(read).toHaveProperty('slices');
  return 'slices' in read
    ? Object.fromEntries(
        [...read.slices].map(([hash, bytes]) => [hash, new TextDecoder().decode(bytes)]),
      )
    : {};
}

describe('asset packs', () => {
  it('writes entries in order as they arrive in any order, once each', async () => {
    const bucket = memoryBucket();
    const pack = writeAssetPack(bucket as unknown as R2Bucket, 'pack', entries)!;
    pack.add('c', assets.c, true, Infinity);
    pack.add('b', assets.b, true, Infinity);
    // A bucket retry reads its assets again.
    pack.add('c', enc.encode('retried!'), true, Infinity);
    pack.add('a', assets.a, true, Infinity);
    pack.add('a', enc.encode('again'), true, Infinity);
    pack.end();
    await bucket.settled();

    expect(await readSlices(bucket)).toEqual({ a: 'alpha', b: '', c: 'charlie!' });
  });

  it('stores nothing when entries are missing at the end', async () => {
    const bucket = memoryBucket();
    const pack = writeAssetPack(bucket as unknown as R2Bucket, 'pack', entries)!;
    pack.add('a', assets.a, true, Infinity);
    pack.add('c', assets.c, true, Infinity);
    pack.end();
    await bucket.settled();

    expect(bucket.objects.has('pack')).toBe(false);
  });

  it('writes no pack above the cap', () => {
    const bucket = memoryBucket();
    expect(
      writeAssetPack(bucket as unknown as R2Bucket, 'pack', [['big', ASSET_PACK_MAX_BYTES]]),
    ).toBeUndefined();
    expect(bucket.objects.size).toBe(0);
  });

  it('falls back when the pack is missing, truncated, malformed or above the cap', async () => {
    const bucket = memoryBucket();
    const read = () => readAssetPack(bucket as unknown as R2Bucket, 'pack');
    expect(await read()).toEqual({ fallback: 'missing' });

    const pack = writeAssetPack(bucket as unknown as R2Bucket, 'pack', entries)!;
    for (const [hash, bytes] of Object.entries(assets)) {
      pack.add(hash, bytes, true, Infinity);
    }
    await bucket.settled();
    const whole = bucket.objects.get('pack')!;
    bucket.objects.set('pack', whole.subarray(0, whole.byteLength - 1));
    expect(await read()).toEqual({ fallback: 'size' });

    bucket.objects.set('pack', enc.encode('\0\0\0\u0005{"v":'));
    expect(await read()).toEqual({ fallback: 'unreadable' });

    const get = bucket.get.bind(bucket);
    let cancelled = false;
    bucket.get = async (key) => {
      const object = await get(key);
      return (
        object && {
          ...object,
          size: ASSET_PACK_MAX_BYTES + 1,
          body: new ReadableStream({ cancel: () => void (cancelled = true) }),
          arrayBuffer: () => Promise.reject(new Error('read the body')),
        }
      );
    };
    expect(await read()).toEqual({ fallback: 'size' });
    expect(cancelled).toBe(true);
  });

  it('gives up when the copies it holds pass the budget, but not for base slices', async () => {
    const bucket = memoryBucket();
    const copies = writeAssetPack(bucket as unknown as R2Bucket, 'copies', entries)!;
    // 'c' waits for 'a', so its 8 copied bytes stay held.
    copies.add('c', assets.c, true, 7);
    copies.add('a', assets.a, true, Infinity);
    copies.add('b', assets.b, true, Infinity);
    copies.end();
    const slices = writeAssetPack(bucket as unknown as R2Bucket, 'slices', entries)!;
    slices.add('c', assets.c, false, 0);
    slices.add('b', assets.b, false, 0);
    slices.add('a', assets.a, false, 0);
    slices.end();
    await bucket.settled();

    expect(bucket.objects.has('copies')).toBe(false);
    expect(bucket.objects.has('slices')).toBe(true);
  });

  it('releases copies from the budget once R2 takes them', async () => {
    const bucket = memoryBucket();
    const pack = writeAssetPack(bucket as unknown as R2Bucket, 'pack', entries)!;
    pack.add('a', assets.a, true, 8);
    pack.add('b', assets.b, true, 8);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    pack.add('c', assets.c, true, 8);
    await bucket.settled();

    expect(bucket.objects.has('pack')).toBe(true);
  });

  it('leaves no readable pack when the write fails part way, even if bytes were kept', async () => {
    const bucket = memoryBucket({ partial: true });
    const pack = writeAssetPack(bucket as unknown as R2Bucket, 'pack', entries)!;
    pack.add('a', assets.a, true, Infinity);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    // The deploy ends, or the invocation goes away, before the last entry.
    pack.end();
    await bucket.settled();

    expect(bucket.objects.get('pack')?.byteLength).toBeGreaterThan(0);
    expect(await readAssetPack(bucket as unknown as R2Bucket, 'pack')).toEqual({
      fallback: 'size',
    });
  });
});
