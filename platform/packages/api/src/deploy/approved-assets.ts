import type { SegmentContentCheck } from '../asset-segments/lifecycle.ts';
import { readAssetBytes } from '../asset-segments/reader.ts';
import type { AssetLocation } from '../asset-segments/reader.ts';
import { computeAssetStreamHashes } from '../assets.ts';
import type { AssetManifestEntry } from '../assets.ts';
import type { InvocationBudget } from '../invocation-budget.ts';
import { StaticAssetDisappearedError } from './serving-assets.ts';

export const APPROVED_ASSETS_OUT_OF_TIME =
  'Verifying the approved assets ran out of time. Deploy again.';

/** Bytes read per batch, so verifying a large site never holds all of it. */
const APPROVED_ASSET_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * Hashes every uploaded asset with BLAKE3 and compares it with the digest the
 * approved artifact declared. Returns false when any asset differs; throws when
 * one is missing or `budget` runs out. Admission has already matched every
 * location's size to the manifest.
 */
export async function verifyApprovedAssets(input: {
  readonly bucket: R2Bucket;
  readonly locations: ReadonlyMap<string, AssetLocation>;
  readonly manifest: Readonly<Record<string, AssetManifestEntry>>;
  readonly budget: InvocationBudget | undefined;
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
  const signal = input.budget?.signal;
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

/**
 * The admission check for a deploy a connected app's approval makes: every
 * uploaded segment must hold only assets the approved artifact declares, with
 * bytes whose BLAKE3 matches. Admission runs it before storing anything, so
 * bytes that fail never become a stored asset another deploy could reuse.
 */
export function approvedSegmentContentCheck(input: {
  readonly bucket: R2Bucket;
  readonly manifest: Readonly<Record<string, AssetManifestEntry>>;
  readonly budget: InvocationBudget | undefined;
}): SegmentContentCheck {
  const pathsByHash = new Map<string, Array<string>>();
  for (const [path, entry] of Object.entries(input.manifest)) {
    const paths = pathsByHash.get(entry.hash);
    if (paths) {
      paths.push(path);
    } else {
      pathsByHash.set(entry.hash, [path]);
    }
  }
  return async (segments) => {
    const differs = new Set<string>();
    for (const [key, locations] of segments) {
      const manifest: Record<string, AssetManifestEntry> = {};
      let declared = true;
      for (const hash of locations.keys()) {
        const paths = pathsByHash.get(hash);
        if (!paths) {
          declared = false;
          break;
        }
        for (const path of paths) {
          manifest[path] = input.manifest[path];
        }
      }
      if (
        !declared ||
        !(await verifyApprovedAssets({
          bucket: input.bucket,
          locations,
          manifest,
          budget: input.budget,
        }))
      ) {
        differs.add(key);
      }
    }
    return differs;
  };
}
