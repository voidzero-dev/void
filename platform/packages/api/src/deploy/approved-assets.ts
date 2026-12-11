import { computeAssetStreamHashes } from '../assets.ts';
import type { AssetManifestEntry } from '../assets.ts';
import { abortable, R2_CONCURRENCY, uploadPool } from '../concurrency.ts';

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
  let failed = false;
  try {
    await uploadPool([...pathsByHash], R2_CONCURRENCY, async ([hash, paths]) => {
      if (differs || failed) {
        return;
      }
      try {
        const verify = async () => {
          const object = await input.bucket.get(`assets/${input.projectId}/${hash}`);
          if (!object) {
            throw new Error('Approved asset is missing.');
          }
          const size = input.declaredSizeByHash.get(hash);
          if (size === null || size === undefined) {
            void object.body.cancel().catch(() => {});
            throw new Error('Approved asset has conflicting sizes.');
          }
          const verified = await computeAssetStreamHashes(
            object.body as ReadableStream<Uint8Array>,
            paths,
            size,
          );
          return verified.size === size && verified.hashes.every((value) => value === hash);
        };
        if (!(await (signal ? abortable(verify(), signal) : verify()))) {
          differs = true;
        }
      } catch (err) {
        failed = true;
        throw err;
      }
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new Error(APPROVED_ASSETS_OUT_OF_TIME, { cause: err });
    }
    throw err;
  }
  return !differs;
}
