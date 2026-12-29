import { CLOUDFLARE_UNKNOWN_ASSET_TYPE } from '@void/deploy-cloudflare/api';
import type { DeployManifest } from '@void/deploy-core';
import { isInFolder, platformHeaderRules, resolveDeployFiles } from '@void/edge';
import type { AssetFilePolicy } from '../asset-index-records.ts';
import { getContentType } from '../assets.ts';
import type { AssetManifestEntry } from '../assets.ts';

/** A deployment's file policies, and which one each path has. */
export type AssetFilePolicies = Readonly<{
  policies: ReadonlyArray<AssetFilePolicy>;
  files: Readonly<Record<string, number>>;
}>;

/**
 * Works out the headers of each file once, when it is deployed. Undefined for a deployment that keeps
 * the earlier order: dispatch then goes by the assets folder, as it did for that CLI.
 *
 * Another tool's build doesn't say which files are fingerprinted. Those in the assets folder are then
 * kept for a year, but aren't looked for in earlier deployments: the name can also be a public file's.
 */
export function resolveAssetFilePolicies(
  assets: Readonly<Record<string, AssetManifestEntry>>,
  manifest: Pick<
    DeployManifest,
    'assetConfig' | 'filesFirst' | 'hashedAssetsPrefix' | 'headerRules'
  >,
): AssetFilePolicies | undefined {
  const { filesFirst, hashedAssetsPrefix } = manifest;
  if (!filesFirst) {
    return undefined;
  }
  // A retry can upload the same files in another order. Its index has to be the same.
  const entries = Object.entries(assets).sort(([a], [b]) => (a < b ? -1 : 1));
  const isKeptForYear = (path: string, { fingerprinted, revalidated }: AssetManifestEntry) =>
    !revalidated &&
    (fingerprinted ??
      (hashedAssetsPrefix !== undefined &&
        isInFolder(path, `/${hashedAssetsPrefix}/`) &&
        !/\.html?$/i.test(path)));
  const list = resolveDeployFiles(
    entries.map(([path, entry]) => ({ path, fingerprinted: isKeptForYear(path, entry) })),
    platformHeaderRules(manifest.headerRules ?? []),
    manifest.assetConfig?.html_handling,
  );
  const policies: Array<AssetFilePolicy> = [];
  const positions = new Map<string, number>();
  const files = entries.map(([path, { fingerprinted = false }]) => {
    const headers = list.policies[list.files[path]];
    const type = getContentType(path);
    // Like Cloudflare, no type for a name that says nothing about it. A rule can still set one.
    const hasType =
      type === CLOUDFLARE_UNKNOWN_ASSET_TYPE ||
      headers.some(([name]) => name.toLowerCase() === 'content-type');
    const key = `${list.files[path]}:${fingerprinted}:${hasType ? '' : type}`;
    let position = positions.get(key);
    if (position === undefined) {
      position =
        policies.push({
          fingerprinted,
          headers: hasType ? headers : [...headers, ['content-type', type]],
        }) - 1;
      positions.set(key, position);
    }
    return [path, position] as const;
  });
  return { policies, files: Object.fromEntries(files) };
}
