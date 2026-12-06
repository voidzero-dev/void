import { compilePattern, matchPattern } from '@void/edge';
import type { Rolldown } from 'vite';
import type { RoutingHeaderRule } from './runtime/routing/index.ts';
import { isClientManifest } from './shared/client-manifest.ts';

/** Build facts that prove statically imported images are fingerprinted. */
export type ClientImageCacheProof = {
  /** Source files imported with `?image`, relative to the project root (client manifest keys). */
  imageSources: Iterable<string>;
  /**
   * The client build names every emitted asset from a string `assetFileNames`
   * template containing `[hash]` (see `hasHashedAssetFileNames`).
   */
  hashedAssetFileNames: boolean;
};

/**
 * Whether Rollup output options name every emitted asset with `[hash]`: Vite's
 * default template, or an authored string template that contains it. A
 * function template cannot be proven.
 */
export function hasHashedAssetFileNames(output: unknown): boolean {
  const outputs: Array<unknown> = Array.isArray(output) ? output : [output];
  return outputs.every((options) => {
    const template =
      options === null || options === undefined
        ? undefined
        : (options as { assetFileNames?: unknown }).assetFileNames;
    return template === undefined || (typeof template === 'string' && template.includes('[hash]'));
  });
}

/**
 * Attach cache provenance to the existing manifest without changing its entry inventory.
 * Returns the stamped immutable files, sorted, relative to the client root. Stamped
 * `?image` files are left out: the return value feeds the Worker bypass
 * (`asset-worker-bypass.ts`), whose rule limits must not depend on an app's images.
 */
export function stampClientAssetCachePolicy(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
  headerRules: Array<RoutingHeaderRule> = [],
  images?: ClientImageCacheProof,
): Array<string> {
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
  const fingerprinted = new Set<string>();
  const authoredCachePatterns = headerRules.flatMap((rule) =>
    rule.headers.some(([name]) => name.toLowerCase() === 'cache-control') ? [rule.pattern] : [],
  );
  // A malformed pattern still fails the build.
  for (const pattern of authoredCachePatterns) {
    compilePattern(pattern);
  }
  for (const item of Object.values(bundle)) {
    // Chunks expose hash substitution provenance. Output assets (including CSS)
    // do not: an explicit stable fileName can match a configured [hash] template.
    // Preserve provider/authored policy for those assets instead of guessing.
    if (
      item.type === 'chunk' &&
      typeof item.preliminaryFileName === 'string' &&
      item.preliminaryFileName !== item.fileName
    ) {
      if (!authoredCachePatterns.some((pattern) => matchPattern(pattern, '/' + item.fileName))) {
        fingerprinted.add(item.fileName);
      }
    }
  }
  const chunkFiles = new Set(fingerprinted);
  if (images?.hashedAssetFileNames) {
    // Images imported with `?image` are emitted by Vite's asset pipeline under
    // the proven [hash] template, so their manifest files are fingerprinted.
    // Other output assets stay unproven, as above.
    for (const imageSource of images.imageSources) {
      const file = manifest[imageSource]?.file;
      if (
        file &&
        bundle[file]?.type === 'asset' &&
        !authoredCachePatterns.some((pattern) => matchPattern(pattern, '/' + file))
      ) {
        fingerprinted.add(file);
      }
    }
  }
  const stamped = new Set<string>();
  for (const entry of Object.values(manifest)) {
    if (entry.file && fingerprinted.has(entry.file)) {
      entry.immutableFiles = [entry.file];
      stamped.add(entry.file);
    } else {
      delete entry.immutableFiles;
    }
  }
  asset.source = JSON.stringify(manifest, null, 2);
  return [...stamped].filter((file) => chunkFiles.has(file)).sort();
}
