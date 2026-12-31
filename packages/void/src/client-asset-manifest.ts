import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isClientManifest } from '@void/edge';
import { dirname, join } from 'pathslash';
import type { Rolldown } from 'vite';
import { findBuildFolder } from './app-files.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';

export type ClientAsset = {
  file: string;
  chunk: boolean;
};

/** Whether the bundler put a hash of the content in the file's name. A page's URL isn't one. */
const isFingerprinted = (item: Rolldown.OutputBundle[string]): boolean =>
  item.immutable === true && !(item.type === 'asset' && /\.html?$/i.test(item.fileName));

/** The fingerprinted files of a build without a client manifest. */
export function listFingerprintedFiles(bundle: Rolldown.OutputBundle): Array<string> {
  return Object.values(bundle).flatMap((item) => (isFingerprinted(item) ? [item.fileName] : []));
}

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
  // Vite names a virtual module as if it were a file in the current folder. If that isn't the app's
  // folder, the app looks for `virtual:void-pages-client` and finds `../../virtual:void-pages-client`.
  const manifest: unknown = JSON.parse(source.replaceAll(/"[^"]*\/(?=virtual:void-)/g, '"'));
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
      if (!isFingerprinted(item)) {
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

/** The files that a client manifest marks as fingerprinted, as URL paths. */
export function readMarkedFiles(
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

/** What a deploy knows about the files of a finished build. */
export type ClientBuildFiles = Readonly<{
  /**
   * The files whose names change with their content. Undefined if the build doesn't say, which is
   * not the same as none.
   */
  fingerprinted: ReadonlySet<string> | undefined;
  /** The folder that holds only the build's files, such as `/assets/`. */
  buildFolder: string | undefined;
}>;

/**
 * One path on each line. The build's folder is the one that ends with a slash. The file is beside the
 * client directory, so no deploy uploads it.
 */
const clientBuildFilesPath = (clientDir: string) =>
  `${clientDir.replace(/\/+$/, '')}.fingerprinted.txt`;

/** Records what a deploy has to know about the build's files, also when none is fingerprinted. */
export function recordClientBuildFiles(
  clientDir: string,
  { fingerprinted = new Set(), buildFolder }: ClientBuildFiles,
): void {
  const path = clientBuildFilesPath(clientDir);
  // An app without public files has no client directory.
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, [...(buildFolder ? [buildFolder] : []), ...fingerprinted].join('\n'));
}

/**
 * Reads what `recordClientBuildFiles()` wrote. Builds of older versions only have the marks in their
 * client manifest. Another tool's build has neither, and its folder is taken to be Vite's default.
 */
export function readClientBuildFiles(clientDir: string): ClientBuildFiles {
  const path = clientBuildFilesPath(clientDir);
  if (existsSync(path)) {
    const recorded = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    return {
      fingerprinted: new Set(recorded.filter((name) => !name.endsWith('/'))),
      buildFolder: recorded.find((name) => name.endsWith('/')),
    };
  }
  const marked = readMarkedFiles(clientDir);
  if (marked.size === 0) {
    return { fingerprinted: undefined, buildFolder: '/assets/' };
  }
  const files = [...marked].map((file) => ({ path: file, fingerprinted: true, built: true }));
  return { fingerprinted: marked, buildFolder: findBuildFolder(files) };
}

/**
 * The build's folder as a deploy manifest has it, without slashes around it. Without a hash in any
 * file name it stays unnamed, because an older platform keeps every file in this folder for a year.
 */
export function readHashedAssetsPrefix(clientDir: string): string | undefined {
  const { buildFolder, fingerprinted } = readClientBuildFiles(clientDir);
  return fingerprinted?.size === 0 ? undefined : buildFolder?.slice(1, -1);
}
