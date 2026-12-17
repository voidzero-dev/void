import { readAssetBytes } from '../asset-segments/reader.ts';
import type { AssetLocation } from '../asset-segments/reader.ts';
import { computeAssetStreamHashes } from '../assets.ts';
import type { AssetManifestEntry } from '../assets.ts';
import { StaticAssetDisappearedError } from './serving-assets.ts';

export const APPROVED_ASSETS_OUT_OF_TIME =
  'Verifying the approved assets ran out of time. Deploy again.';

/** Bytes read per batch, so verifying a large site never holds all of it. */
const APPROVED_ASSET_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * Hashes every uploaded asset with BLAKE3 and compares it with the digest the
 * approved artifact declared. Returns false when any asset differs; throws when
 * one is missing or `deadline` passes. Admission has already matched every
 * location's size to the manifest.
 */
export async function verifyApprovedAssets(input: {
  readonly bucket: R2Bucket;
  readonly locations: ReadonlyMap<string, AssetLocation>;
  readonly manifest: Readonly<Record<string, AssetManifestEntry>>;
  readonly deadline: number | undefined;
}): Promise<boolean> {
  const assets = new Map<string, { location: AssetLocation; paths: Array<string> }>();
  for (const [path, entry] of Object.entries(input.manifest)) {
    const asset = assets.get(entry.hash);
    const location = input.locations.get(entry.hash);
    if (asset) {
      asset.paths.push(path);
    } else if (location) {
      assets.set(entry.hash, { location, paths: [path] });
    } else {
      throw new Error('Approved asset is missing.');
    }
  }
  // In segment order, so each batch reads whole stretches of few segments.
  const ordered = [...assets].sort(([, { location: left }], [, { location: right }]) =>
    left.key === right.key ? left.offset - right.offset : left.key < right.key ? -1 : 1,
  );
  const signal =
    input.deadline === undefined
      ? undefined
      : AbortSignal.timeout(Math.max(0, input.deadline - Date.now()));
  try {
    let start = 0;
    while (start < ordered.length) {
      let end = start;
      let bytes = 0;
      while (end < ordered.length && (end === start || bytes < APPROVED_ASSET_BATCH_BYTES)) {
        bytes += ordered[end][1].location.size;
        end++;
      }
      const batch = ordered.slice(start, end);
      const read = await readAssetBytes(
        input.bucket,
        input.locations,
        batch.map(([hash]) => hash),
        signal,
      );
      for (const [hash, { paths }] of batch) {
        const content = read.get(hash) ?? new Uint8Array();
        const verified = await computeAssetStreamHashes(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(content);
              controller.close();
            },
          }),
          paths,
          content.byteLength,
          signal,
        );
        if (verified.hashes.some((value) => value !== hash)) {
          return false;
        }
      }
      start = end;
    }
  } catch (err) {
    // Only the deadline itself is out of time, not a failure that stopped the other reads.
    if (signal?.aborted && err === signal.reason) {
      throw new Error(APPROVED_ASSETS_OUT_OF_TIME, { cause: err });
    }
    if (err instanceof StaticAssetDisappearedError) {
      throw new Error('Approved asset is missing.', { cause: err });
    }
    throw err;
  }
  return true;
}
