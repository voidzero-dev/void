import { compilePattern, matchPattern } from '@void/edge';
import type { Rolldown } from 'vite';
import type { RoutingHeaderRule } from './runtime/routing/index.ts';
import { isClientManifest } from './shared/client-manifest.ts';

export type ClientAsset = {
  file: string;
  chunk: boolean;
};

/**
 * Attach cache provenance to the existing manifest without changing its entry inventory.
 * Returns the stamped immutable files, relative to the client root.
 */
export function stampClientAssetCachePolicy(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
  headerRules: Array<RoutingHeaderRule> = [],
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
  const authoredCachePatterns = headerRules.flatMap((rule) =>
    rule.headers.some(([name]) => name.toLowerCase() === 'cache-control') ? [rule.pattern] : [],
  );
  // A malformed pattern still fails the build.
  for (const pattern of authoredCachePatterns) {
    compilePattern(pattern);
  }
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
      // `immutable` is unset before Rolldown 1.4 (Vite 8.4.2); stamp hash-substituted chunks there, as before.
      const hashSubstituted =
        item.type === 'chunk' &&
        typeof item.preliminaryFileName === 'string' &&
        item.preliminaryFileName !== item.fileName;
      const fingerprinted =
        (item.immutable ?? hashSubstituted) === true &&
        !(item.type === 'asset' && /\.html?$/i.test(file));
      if (
        !fingerprinted ||
        authoredCachePatterns.some((pattern) => matchPattern(pattern, '/' + file))
      ) {
        continue;
      }
      files.set(file, { file, chunk: hashSubstituted && manifestFiles.has(file) });
      immutableFiles.push(file);
    }
    if (immutableFiles.length > 0) {
      entry.immutableFiles = immutableFiles;
    } else {
      delete entry.immutableFiles;
    }
  }
  asset.source = JSON.stringify(manifest, null, 2);
  return [...files.values()];
}
