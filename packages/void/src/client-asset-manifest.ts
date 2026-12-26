import { existsSync, readFileSync } from 'node:fs';
import { isClientManifest } from '@void/edge';
import { join } from 'pathslash';
import type { Rolldown } from 'vite';

export type ClientAsset = {
  file: string;
  chunk: boolean;
};

/**
 * Marks the files whose name changes with their content in the client manifest, where a platform's
 * router looks for them. How long a file is kept is another matter, which header rules decide.
 * Returns the marked files, relative to the client root.
 */
export function markFingerprintedFiles(
  bundle: Rolldown.OutputBundle,
  manifestPath: string,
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
      if (!fingerprinted) {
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

/** The fingerprinted files that a finished build marked in its client manifest, as URL paths. */
export function readFingerprintedFiles(
  clientDir: string,
  manifestPath = '.vite/manifest.json',
): Set<string> {
  const path = join(clientDir, manifestPath);
  let manifest: unknown;
  try {
    manifest = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  } catch (error) {
    // A manifest that another tool broke marks nothing, and doesn't stop a deploy.
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return new Set(
    isClientManifest(manifest)
      ? Object.values(manifest).flatMap((entry) =>
          (entry.immutableFiles ?? []).map((file) => `/${file}`),
        )
      : [],
  );
}

/**
 * Tells which files of an app's output are fingerprinted: those its build marked, or for an output
 * that Void didn't build, everything but HTML in the assets folder.
 */
export function fingerprintedFileMatcher(
  clientDir: string,
  assetsPrefix: string,
): (path: string) => boolean {
  const marked = readFingerprintedFiles(clientDir);
  return marked.size > 0
    ? (path) => marked.has(path)
    : (path) => path.startsWith(`/${assetsPrefix}/`) && !/\.html?$/i.test(path);
}
