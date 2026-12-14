/**
 * Asset packs (design doc 0099).
 *
 * A deployment keeps the asset bytes Cloudflare asked for in one R2 object,
 * so the next deployment, which uploads to a new script and is asked for them
 * again, reads them with one GET instead of one per asset. The pack starts
 * with its index: a big-endian u32 length, then JSON `{v:1, entries}` of
 * `[hash, size]` in byte order. It is a cache: the asset store keeps every
 * byte, and the upload checks every part against its hash.
 */
import { writeReleasePack } from '../provisioning/release-pack.ts';

/**
 * Larger packs are neither written nor read, since a pack is read whole into
 * memory. 16 MiB for now, to be raised once the hosted p95 of asset bytes per
 * deploy is known (design doc 0099).
 */
export const ASSET_PACK_MAX_BYTES = 16 * 1024 * 1024;

export function assetPackKey(projectId: string, deploymentId: string): string {
  return `worker-bundles/${projectId}/${deploymentId}/assets.pack`;
}

export type AssetPackEntry = readonly [hash: string, size: number];

/**
 * Write unique `entries` to `key`, in order, as their bytes arrive in any
 * order. Bytes that arrive early wait for the entries before them. Nothing is
 * written above the cap. A pack missing entries at `end` stores nothing.
 *
 * `add` says whether its bytes are a copy only the pack keeps alive, unlike a
 * slice of the base pack, and how many such bytes the pack may keep. Copies
 * count until R2 takes them; past that budget the pack gives up.
 */
export function writeAssetPack(
  bucket: Pick<R2Bucket, 'put'>,
  key: string,
  entries: ReadonlyArray<AssetPackEntry>,
) {
  const header = new TextEncoder().encode(JSON.stringify({ v: 1, entries }));
  const length = entries.reduce((sum, [, size]) => sum + size, 4 + header.byteLength);
  if (length > ASSET_PACK_MAX_BYTES) {
    return undefined;
  }
  const pack = writeReleasePack(bucket, key, length);
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, header.byteLength);
  // Writes queue in call order; a failed one drops the pack, not the deploy.
  void pack.write(prefix);
  void pack.write(header);
  const order = new Map(entries.map(([hash], index) => [hash, index]));
  const held = new Map<number, Readonly<{ bytes: Uint8Array; copy: boolean }>>();
  let next = 0;
  let copies = 0;
  let open = true;
  const stop = () => {
    open = false;
    held.clear();
    pack.abort();
  };
  return {
    add(hash: string, bytes: Uint8Array, copy: boolean, spare: number) {
      const index = order.get(hash);
      // A bucket that retries reads its assets again.
      if (!open || index === undefined || index < next || held.has(index)) {
        return;
      }
      held.set(index, { bytes, copy });
      copies += copy ? bytes.byteLength : 0;
      for (let part = held.get(next); part; part = held.get(++next)) {
        held.delete(next);
        const { bytes: chunk, copy: owned } = part;
        void pack.write(chunk).then(() => {
          copies -= owned ? chunk.byteLength : 0;
        });
      }
      if (copies > spare) {
        stop();
      } else if (next === entries.length) {
        open = false;
        pack.close();
      }
    },
    end() {
      if (open) {
        stop();
      }
    },
  };
}

/** The assets of the pack at `key`, as slices of one read, or why it has none. */
export async function readAssetPack(
  bucket: Pick<R2Bucket, 'get'>,
  key: string,
): Promise<
  Readonly<
    | { slices: ReadonlyMap<string, Uint8Array>; size: number }
    | { fallback: 'missing' | 'size' | 'unreadable' }
  >
> {
  try {
    const object = await bucket.get(key);
    if (!object) {
      return { fallback: 'missing' };
    }
    if (object.size > ASSET_PACK_MAX_BYTES) {
      void object.body.cancel().catch(() => {});
      return { fallback: 'size' };
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    const length = new DataView(bytes.buffer).getUint32(0);
    const index = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length))) as {
      v: unknown;
      entries: ReadonlyArray<AssetPackEntry>;
    };
    const slices = new Map<string, Uint8Array>();
    let offset = 4 + length;
    for (const [hash, size] of index.entries) {
      slices.set(hash, bytes.subarray(offset, (offset += size)));
    }
    return index.v === 1 && offset === bytes.byteLength
      ? { slices, size: offset }
      : { fallback: 'size' };
  } catch {
    // A pack that can't be read or parsed only costs its reads.
    return { fallback: 'unreadable' };
  }
}
