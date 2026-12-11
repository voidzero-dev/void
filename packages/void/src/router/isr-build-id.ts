import { createHash } from 'node:crypto';

/**
 * Stand-in for the ISR cache namespace of a build. The route table carries this fixed
 * string, so its source and source map stay identical across rebuilds; `stampIsrBuildId`
 * swaps it for a SHA-256 hex digest of the bundle once the output is known. It is 64
 * characters, the length of that digest (32 bytes), so source map columns stay valid.
 */
export const ISR_BUILD_ID_PLACEHOLDER =
  'void-isr-build-id-0000000000000000000000000000000000000000000000';

type BundleEntry =
  | { type: 'chunk'; fileName: string; code: string }
  | { type: 'asset'; fileName: string; source: string | Uint8Array };

/**
 * Replace the placeholder with a digest of every output file, so an unchanged app gets
 * the same id and any change to the bundle gets a new one.
 *
 * The client builds after the server, so a change only the client sees cannot reach this
 * digest through its output. `clientBuildId`, a hash of what the client is built from,
 * stands in for it: cached pages then never outlive the hashed client files they link to.
 */
export function stampIsrBuildId(bundle: Record<string, BundleEntry>, clientBuildId = ''): void {
  const entries = Object.values(bundle);
  const chunks = entries.filter(
    (entry): entry is Extract<BundleEntry, { type: 'chunk' }> =>
      entry.type === 'chunk' && entry.code.includes(ISR_BUILD_ID_PLACEHOLDER),
  );
  if (chunks.length === 0) {
    return;
  }
  const hash = createHash('sha256').update(clientBuildId).update('\0');
  for (const entry of [...entries].sort((a, b) => (a.fileName < b.fileName ? -1 : 1))) {
    hash.update(entry.fileName).update('\0');
    hash.update(entry.type === 'chunk' ? entry.code : entry.source).update('\0');
  }
  const id = hash.digest('hex');
  for (const chunk of chunks) {
    chunk.code = chunk.code.replaceAll(ISR_BUILD_ID_PLACEHOLDER, id);
  }
}
