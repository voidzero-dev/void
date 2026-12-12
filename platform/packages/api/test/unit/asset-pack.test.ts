import { describe, expect, it } from 'vite-plus/test';
import {
  ASSET_PACK_MAX_BYTES,
  readAssetPack,
  writeAssetPack,
} from '../../src/deploy/asset-pack.ts';

const enc = new TextEncoder();

/** An R2 stand-in that keeps what a put's stream yields, or nothing if it errors. */
function memoryBucket() {
  const objects = new Map<string, Uint8Array>();
  const puts: Array<Promise<unknown>> = [];
  return {
    objects,
    settled: () => Promise.allSettled(puts),
    put(key: string, value: ReadableStream<Uint8Array>) {
      const put = new Response(value).arrayBuffer().then((buffer) => {
        objects.set(key, new Uint8Array(buffer));
        return null;
      });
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
    pack.add('c', assets.c);
    pack.add('b', assets.b);
    // A bucket retry reads its assets again.
    pack.add('c', enc.encode('retried!'));
    pack.add('a', assets.a);
    pack.add('a', enc.encode('again'));
    pack.end();
    await bucket.settled();

    expect(await readSlices(bucket)).toEqual({ a: 'alpha', b: '', c: 'charlie!' });
  });

  it('stores nothing when entries are missing at the end', async () => {
    const bucket = memoryBucket();
    const pack = writeAssetPack(bucket as unknown as R2Bucket, 'pack', entries)!;
    pack.add('a', assets.a);
    pack.add('c', assets.c);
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
      pack.add(hash, bytes);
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
});
