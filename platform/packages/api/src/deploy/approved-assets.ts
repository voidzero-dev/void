import { computeAssetStreamHashes } from '../assets.ts';
import type { AssetManifestEntry } from '../assets.ts';
import { R2_CONCURRENCY, uploadPool } from '../concurrency.ts';
import { getR2Object } from '../worker-upload.ts';

export const APPROVED_ASSETS_OUT_OF_TIME =
  'Verifying the approved assets ran out of time. Deploy again.';

/**
 * Hashes every uploaded asset with BLAKE3 and compares it with the digest the
 * approved artifact declared. Returns false when any asset differs; throws when
 * one is missing, the manifest disagrees about its size, or `deadline` passes.
 */
export async function verifyApprovedAssets(input: {
  readonly bucket: R2Bucket;
  readonly projectId: string;
  readonly manifest: Readonly<Record<string, AssetManifestEntry>>;
  readonly declaredSizeByHash: ReadonlyMap<string, number | null>;
  readonly deadline: number | undefined;
}): Promise<boolean> {
  const pathsByHash = new Map<string, Array<string>>();
  for (const [path, entry] of Object.entries(input.manifest)) {
    const paths = pathsByHash.get(entry.hash);
    if (paths) {
      paths.push(path);
    } else {
      pathsByHash.set(entry.hash, [path]);
    }
  }
  const signal =
    input.deadline === undefined
      ? undefined
      : AbortSignal.timeout(Math.max(0, input.deadline - Date.now()));
  let differs = false;
  try {
    await uploadPool(
      [...pathsByHash],
      R2_CONCURRENCY,
      async ([hash, paths], _index, reads) => {
        if (differs) {
          return;
        }
        const object = await getR2Object(input.bucket, `assets/${input.projectId}/${hash}`, reads);
        if (!object) {
          throw new Error('Approved asset is missing.');
        }
        const size = input.declaredSizeByHash.get(hash);
        if (size === null || size === undefined) {
          void object.body.cancel().catch(() => {});
          throw new Error('Approved asset has conflicting sizes.');
        }
        const verified = await computeAssetStreamHashes(
          (object.body as ReadableStream<Uint8Array>).pipeThrough(new TransformStream(), {
            signal: reads,
          }),
          paths,
          size,
        );
        if (verified.size !== size || verified.hashes.some((value) => value !== hash)) {
          differs = true;
        }
      },
      signal,
    );
  } catch (err) {
    // Only the deadline itself is out of time, not a failure that stopped the other reads.
    if (signal?.aborted && err === signal.reason) {
      throw new Error(APPROVED_ASSETS_OUT_OF_TIME, { cause: err });
    }
    throw err;
  }
  return !differs;
}
