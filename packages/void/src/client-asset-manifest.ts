import { isClientManifest, matchPattern, safeDecodePathname } from '@void/edge';
import type { HeaderRule } from '@void/edge';
import type { Rolldown } from 'vite';

export type ClientAsset = {
  file: string;
  chunk: boolean;
};

/**
 * The path of a header rule's pattern, decoded as file names are. The client manifest is shared by
 * every host, so a rule for one host counts for all of them.
 */
export function headerRulePath(pattern: string): string {
  return safeDecodePathname(pattern.replace(/^https:\/\/[^/]*/i, '') || '/');
}

const directives = (policy: string) => (policy.toLowerCase().match(/[^\s,]+/g) ?? []).sort().join();

function isImmutablePolicy(policy: string): boolean {
  return directives(policy) === directives('public, max-age=31536000, immutable');
}

/**
 * The `Cache-Control` that header rules leave on a file, given as its path in the client output: the
 * last matching rule's value, null when `! Cache-Control` removes it, undefined when none sets it.
 * A rule for one host doesn't replace another policy with the immutable one, which other hosts don't
 * get. Neither does one with a `:name`, which a platform's router reads as plain text.
 */
export function ruledCacheControl(
  rules: ReadonlyArray<HeaderRule>,
  file: string,
): string | null | undefined {
  let policy: string | null | undefined;
  for (const { pattern, headers } of rules) {
    if (!matchPattern(headerRulePath(pattern), '/' + file)) {
      continue;
    }
    for (const [name, value] of headers) {
      if (/^! *cache-control$/i.test(name)) {
        policy = null;
      } else if (
        name.toLowerCase() === 'cache-control' &&
        (policy === undefined || /^\/[^:]*$/.test(pattern) || !isImmutablePolicy(value))
      ) {
        policy = value;
      }
    }
  }
  return policy;
}

/** Whether header rules give a fingerprinted file another policy than the immutable default. */
export function hasOwnCachePolicy(rules: ReadonlyArray<HeaderRule>, file: string): boolean {
  const policy = ruledCacheControl(rules, file);
  return policy === null || (policy !== undefined && !isImmutablePolicy(policy));
}

/**
 * Attach cache provenance to the existing manifest without changing its entry inventory.
 * Returns the stamped immutable files, relative to the client root.
 */
export function stampClientAssetCachePolicy(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
  cacheRules: ReadonlyArray<HeaderRule> = [],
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
      if (!fingerprinted || hasOwnCachePolicy(cacheRules, file)) {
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
