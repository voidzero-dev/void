import { compilePattern, isClientManifest, matchPattern, safeDecodePathname } from '@void/edge';
import type { Rolldown } from 'vite';

export type ClientAsset = {
  file: string;
  chunk: boolean;
};

/**
 * Attach cache provenance to the existing manifest without changing its entry inventory.
 * Returns the stamped immutable files, relative to the client root.
 * Images stay in the manifest but do not consume Worker bypass rules.
 */
export function stampClientAssetCachePolicy(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
  cacheControlPatterns: Array<string> = [],
  imageSources?: ReadonlySet<string>,
): Array<ClientAsset> {
  const asset = bundle[manifestPath];
  if (asset?.type !== 'asset') {
    return [];
  }
  const source =
    typeof asset.source === 'string' ? asset.source : new TextDecoder().decode(asset.source);
  const manifest: unknown = JSON.parse(source);
  if (!isClientManifest(manifest)) {
    throw new Error(`Invalid Vite client manifest in ${manifestPath}`);
  }
  const entries = Object.values(manifest);
  const manifestFiles = new Set(entries.map((entry) => entry.file));
  const imageFiles = new Set(Array.from(imageSources ?? [], (source) => manifest[source]?.file));
  // The manifest is shared by every host and contains decoded filenames.
  const authoredCachePatterns = cacheControlPatterns.map((pattern) => {
    const path = safeDecodePathname(pattern.replace(/^https:\/\/[^/]*/i, '') || '/');
    compilePattern(path);
    return path;
  });
  const files = new Map<string, ClientAsset>();
  for (const entry of entries) {
    const assets: Array<unknown> =
      'assets' in entry && Array.isArray(entry.assets) ? entry.assets : [];
    const immutableFiles: Array<string> = [];
    for (const file of [entry.file, ...(entry.css ?? []), ...assets]) {
      if (typeof file !== 'string' || files.has(file) || !Object.hasOwn(bundle, file)) {
        continue;
      }
      const item = bundle[file];
      const fingerprinted =
        item.immutable === true && !(item.type === 'asset' && /\.html?$/i.test(file));
      if (
        !fingerprinted ||
        authoredCachePatterns.some((pattern) => matchPattern(pattern, '/' + file))
      ) {
        continue;
      }
      files.set(file, { file, chunk: item.type === 'chunk' && manifestFiles.has(file) });
      immutableFiles.push(file);
    }
    if (immutableFiles.length > 0) {
      entry.immutableFiles = immutableFiles;
    } else {
      delete entry.immutableFiles;
    }
  }
  asset.source = JSON.stringify(manifest, null, 2);
  return [...files.values()].filter(({ file }) => !imageFiles.has(file));
}
