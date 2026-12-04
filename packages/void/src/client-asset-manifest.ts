import { compilePattern, matchPattern } from '@void/edge';
import type { Rolldown } from 'vite';
import type { RoutingHeaderRule } from './runtime/routing/index.ts';
import { isClientManifest } from './shared/client-manifest.ts';

export type ClientAssetCachePolicy = {
  /** Every stamped immutable file, sorted, relative to the client root. */
  files: Array<string>;
  /** The stamped JavaScript chunks, sorted, relative to the client root. */
  chunks: Array<string>;
};

/**
 * Attach cache provenance to the existing manifest without changing its entry inventory.
 * `assetFileNames` is the client output's normalized template.
 */
export function stampClientAssetCachePolicy(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
  headerRules: Array<RoutingHeaderRule> = [],
  assetFileNames?: unknown,
): ClientAssetCachePolicy {
  const asset = bundle[manifestPath];
  if (asset?.type !== 'asset') {
    return { files: [], chunks: [] };
  }
  const source =
    typeof asset.source === 'string' ? asset.source : new TextDecoder().decode(asset.source);
  const manifest: unknown = JSON.parse(source);
  if (!isClientManifest(manifest)) {
    throw new Error(`Invalid Vite client manifest in ${manifestPath}`);
  }
  const fingerprinted = new Set<string>();
  const authoredCachePatterns = headerRules.flatMap((rule) =>
    rule.headers.some(([name]) => name.toLowerCase() === 'cache-control') ? [rule.pattern] : [],
  );
  // A malformed pattern still fails the build.
  for (const pattern of authoredCachePatterns) {
    compilePattern(pattern);
  }
  const authored = (fileName: string) =>
    authoredCachePatterns.some((pattern) => matchPattern(pattern, '/' + fileName));
  // Output assets do not expose hash substitution: an explicit stable fileName
  // can match a configured [hash] template. Vite names the CSS it records in a
  // chunk's `importedCss` through `assetFileNames`, so a string template with
  // a hash fingerprints those files. Other assets keep provider/authored policy.
  const hashedAssetNames = typeof assetFileNames === 'string' && assetFileNames.includes('[hash');
  const hashedCss = new Set<string>();
  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk') {
      continue;
    }
    // Chunks expose hash substitution provenance.
    if (
      typeof item.preliminaryFileName === 'string' &&
      item.preliminaryFileName !== item.fileName &&
      !authored(item.fileName)
    ) {
      fingerprinted.add(item.fileName);
    }
    if (hashedAssetNames) {
      for (const file of item.viteMetadata?.importedCss ?? []) {
        if (bundle[file]?.type === 'asset' && !authored(file)) {
          hashedCss.add(file);
        }
      }
    }
  }
  const stamped = new Set<string>();
  const chunks = new Set<string>();
  for (const entry of Object.values(manifest)) {
    const files = new Set<string>();
    if (entry.file && fingerprinted.has(entry.file)) {
      files.add(entry.file);
      chunks.add(entry.file);
    }
    for (const file of [entry.file, ...(entry.css ?? [])]) {
      if (file && hashedCss.has(file)) {
        files.add(file);
      }
    }
    if (files.size > 0) {
      entry.immutableFiles = [...files];
      for (const file of files) {
        stamped.add(file);
      }
    } else {
      delete entry.immutableFiles;
    }
  }
  asset.source = JSON.stringify(manifest, null, 2);
  return { files: [...stamped].sort(), chunks: [...chunks].sort() };
}
