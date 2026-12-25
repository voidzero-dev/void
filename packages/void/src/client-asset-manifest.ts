import {
  isClientManifest,
  matchLiteralPattern,
  matchPattern,
  safeDecodePathname,
} from '@void/edge';
import type { Rolldown } from 'vite';

export type ClientAsset = {
  file: string;
  chunk: boolean;
};

/**
 * Whether one of these header rules can match a file, given as its path in the client output. A Worker
 * reads `:name` as a parameter, and a platform's router reads it as text and matches the encoded URL.
 * A match either way counts, and so does a rule for one host, since every host shares the manifest.
 */
export function headerRuleMatcher(patterns: ReadonlyArray<string>): (file: string) => boolean {
  const paths = patterns.map((pattern) =>
    safeDecodePathname(pattern.replace(/^https:\/\/[^/]*/i, '') || '/'),
  );
  return (file) =>
    paths.some((path) => matchPattern(path, '/' + file)) ||
    patterns.some((pattern) => matchLiteralPattern(pattern, encodeURI('/' + file)));
}

/**
 * A client manifest without the immutable files that the header rules of its deploy cover. They can
 * differ from the build's: a build command can replace `_headers`, or a later deploy has other rules.
 */
export function dropRuledFiles(
  source: string,
  cacheControlPatterns: ReadonlyArray<string>,
): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(source);
  } catch {
    return source;
  }
  if (!isClientManifest(manifest)) {
    return source;
  }
  const hasCacheControlRule = headerRuleMatcher(cacheControlPatterns);
  let dropped = false;
  for (const entry of Object.values(manifest)) {
    const listed = entry.immutableFiles;
    entry.immutableFiles = listed?.filter((file) => !hasCacheControlRule(file));
    dropped ||= listed?.length !== entry.immutableFiles?.length;
  }
  return dropped ? JSON.stringify(manifest, null, 2) : source;
}

/**
 * Attach cache provenance to the existing manifest without changing its entry inventory.
 * Returns the stamped immutable files, relative to the client root.
 */
export function stampClientAssetCachePolicy(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
  cacheControlPatterns: Array<string> = [],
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
  const hasCacheControlRule = headerRuleMatcher(cacheControlPatterns);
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
      if (!fingerprinted || hasCacheControlRule(file)) {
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
  return [...files.values()];
}
