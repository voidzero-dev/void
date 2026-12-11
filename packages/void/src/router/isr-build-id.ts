import { createHash } from 'node:crypto';

const PREFIX = 'void-isr-build-id-';
// A SHA-256 hex digest: 32 bytes, two hex characters each.
const DIGEST_LENGTH = createHash('sha256').digest('hex').length;

/**
 * Stand-in for the ISR cache namespace of a build. The route table carries this fixed
 * string, so its source and source map stay identical across rebuilds; `stampIsrBuildId`
 * swaps it for a digest of the bundle once the output is known. The placeholder is as long
 * as the digest, so source map columns stay valid.
 */
export const ISR_BUILD_ID_PLACEHOLDER: string = PREFIX.padEnd(DIGEST_LENGTH, '0');

type BundleEntry =
  | { type: 'chunk'; fileName: string; code: string }
  | { type: 'asset'; fileName: string; source: string | Uint8Array };

/**
 * Replace the placeholder with a digest of every output file, so an unchanged app gets
 * the same id and any change to the bundle gets a new one.
 */
export function stampIsrBuildId(bundle: Record<string, BundleEntry>): void {
  const entries = Object.values(bundle);
  const chunks = entries.filter(
    (entry): entry is Extract<BundleEntry, { type: 'chunk' }> =>
      entry.type === 'chunk' && entry.code.includes(ISR_BUILD_ID_PLACEHOLDER),
  );
  if (chunks.length === 0) {
    return;
  }
  const hash = createHash('sha256');
  for (const entry of [...entries].sort((a, b) => (a.fileName < b.fileName ? -1 : 1))) {
    hash.update(entry.fileName).update('\0');
    hash.update(entry.type === 'chunk' ? entry.code : entry.source).update('\0');
  }
  const id = hash.digest('hex');
  for (const chunk of chunks) {
    chunk.code = chunk.code.replaceAll(ISR_BUILD_ID_PLACEHOLDER, id);
  }
}
