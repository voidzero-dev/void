/**
 * Reads asset bytes out of segments (design doc 0107). Every path that needs
 * asset bytes goes through here: the Worker asset upload, the Durable Object
 * host restore, approved-asset checks, the security scan input.
 */
import { mapPool } from '@void/deploy-core/async';
import { R2_CALLS_AWAITING_HEADERS } from '../concurrency.ts';
import { StaticAssetDisappearedError } from '../deploy/serving-assets.ts';
import { consumeStream, getR2Object } from '../worker-upload.ts';

/** Where one asset's bytes are: an R2 object, and the range inside it. */
export type AssetLocation = Readonly<{ key: string; offset: number; size: number }>;

/**
 * Ranges of one segment closer than this are read as one GET. A GET costs
 * about a third of a second of a six-connection budget, which is several
 * hundred KiB of transfer, so reading a small gap is cheaper than a request.
 */
export const ASSET_RANGE_MERGE_GAP = 256 * 1024;

type MergedRange = {
  key: string;
  offset: number;
  end: number;
  parts: Array<[hash: string, location: AssetLocation]>;
};

/** Group the hashes by segment and merge nearby ranges, in segment and offset order. */
export function mergeAssetRanges(
  locations: ReadonlyMap<string, AssetLocation>,
  hashes: Iterable<string>,
): Array<MergedRange> {
  const byKey = new Map<string, Array<[string, AssetLocation]>>();
  for (const hash of new Set(hashes)) {
    const location = locations.get(hash);
    if (!location) {
      throw new StaticAssetDisappearedError([hash]);
    }
    const group = byKey.get(location.key);
    if (group) {
      group.push([hash, location]);
    } else {
      byKey.set(location.key, [[hash, location]]);
    }
  }
  const ranges: Array<MergedRange> = [];
  for (const [key, group] of byKey) {
    group.sort((a, b) => a[1].offset - b[1].offset);
    let current: MergedRange | undefined;
    for (const part of group) {
      const { offset, size } = part[1];
      if (current && offset - current.end <= ASSET_RANGE_MERGE_GAP) {
        current.end = Math.max(current.end, offset + size);
        current.parts.push(part);
      } else {
        current = { key, offset, end: offset + size, parts: [part] };
        ranges.push(current);
      }
    }
  }
  return ranges;
}

/**
 * Read the bytes of `hashes`, one ranged GET per merged range,
 * `R2_CALLS_AWAITING_HEADERS` at a time. Each result is a view of its range's buffer.
 */
export async function readAssetBytes(
  bucket: Pick<R2Bucket, 'get'>,
  locations: ReadonlyMap<string, AssetLocation>,
  hashes: Iterable<string>,
  signal?: AbortSignal,
): Promise<Map<string, Uint8Array>> {
  const bytes = new Map<string, Uint8Array>();
  const ranges = mergeAssetRanges(locations, hashes);
  await mapPool(
    ranges,
    async (range, _index, reads) => {
      const length = range.end - range.offset;
      const buffer = new Uint8Array(length);
      if (length > 0) {
        const object = await getR2Object(bucket, range.key, reads, {
          range: { offset: range.offset, length },
        });
        if (!object) {
          throw new StaticAssetDisappearedError(range.parts.map(([hash]) => hash));
        }
        let written = 0;
        await consumeStream(object.body as ReadableStream<Uint8Array>, reads, (chunk) => {
          buffer.set(chunk, written);
          written += chunk.byteLength;
        });
        if (written !== length) {
          throw new Error(`The R2 object ${range.key} ended before its recorded size.`);
        }
      }
      for (const [hash, { offset, size }] of range.parts) {
        bytes.set(hash, buffer.subarray(offset - range.offset, offset - range.offset + size));
      }
    },
    { concurrency: R2_CALLS_AWAITING_HEADERS, signal },
  );
  return bytes;
}

/**
 * A loader for Cloudflare's asset upload that reads a whole bucket at once:
 * the first part a bucket asks for reads every part of it, so a bucket costs
 * one GET per segment range it touches, in whatever order Cloudflare grouped
 * the hashes. A part is handed out once and then dropped, so a bucket's bytes
 * live only while it uploads; a retried bucket reads again.
 */
export function bucketAssetLoader(
  buckets: ReadonlyArray<ReadonlyArray<string>>,
  read: (hashes: ReadonlyArray<string>, signal: AbortSignal) => Promise<Map<string, Uint8Array>>,
): (hash: string, signal: AbortSignal) => Promise<Uint8Array> {
  const bucketOf = new Map<string, ReadonlyArray<string>>();
  for (const bucket of buckets) {
    for (const hash of bucket) {
      bucketOf.set(hash, bucket);
    }
  }
  const reads = new Map<ReadonlyArray<string>, Promise<Map<string, Uint8Array>>>();
  return async (hash, signal) => {
    // The upload asks only for the hashes its session put in buckets.
    const bucket = bucketOf.get(hash) ?? [hash];
    let pending = reads.get(bucket);
    if (!pending || !(await pending.catch(() => undefined))?.has(hash)) {
      pending = read(bucket, signal);
      reads.set(bucket, pending);
      pending.catch(() => reads.delete(bucket));
    }
    const loaded = await pending;
    const bytes = loaded.get(hash);
    if (!bytes) {
      throw new StaticAssetDisappearedError([hash]);
    }
    loaded.delete(hash);
    if (loaded.size === 0) {
      reads.delete(bucket);
    }
    return bytes;
  };
}
