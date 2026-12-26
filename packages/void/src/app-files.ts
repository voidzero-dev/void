import { readdirSync, statSync } from 'node:fs';
import {
  answeredPath,
  decodeFilePath,
  findDeployFile,
  FINGERPRINTED_CACHE_CONTROL,
  matchSegmentPattern,
  resolveDeployFiles,
} from '@void/edge';
import type { AssetConfig, HeaderRule } from '@void/edge';
import { join } from 'pathslash';
import type { AppFileList } from './runtime/routing/files.ts';
import { parseRouteSegment } from './shared/route-segment.ts';

/** The module that holds the app's file list. The route table imports it. */
export const FILE_LIST_MODULE = 'virtual:void-files';
/** Its file in the server output. The build writes it again once the client output is complete. */
export const FILE_LIST_OUTPUT = 'void-files.js';

/** A file as the build found it. `source` is where the app's author can find it. */
export type AppFile = Readonly<{ path: string; source: string; fingerprinted: boolean }>;

/** A route or page, as far as it matters for the files beside it. */
export type FileOwner = Readonly<{
  pattern: string;
  source: string;
  /** Whether it answers `GET`, as a file does. */
  answersGet: boolean;
  /** Whether it can have middleware of its own, which then runs before a file at its URL too. */
  ownMiddleware?: boolean;
}>;

/** Every file under `dir`, following links as Vite does when it copies the folder. */
export function listPublicFiles(dir: string, prefix = '/'): Array<string> {
  return readdirSync(join(dir, prefix)).flatMap((name) => {
    const path = prefix + name;
    const entry = statSync(join(dir, path), { throwIfNoEntry: false });
    return entry?.isDirectory() ? listPublicFiles(dir, `${path}/`) : entry?.isFile() ? [path] : [];
  });
}

/**
 * The folder that holds all of the build's scripts, such as `/assets/`. Undefined when that is the
 * root: with chunks named `docs/[hash].js`, `/docs/` belongs to the pages as well.
 */
export function findBuildFolder(files: Iterable<AppFile>): string | undefined {
  let common: Array<string> | undefined;
  for (const { path, fingerprinted } of files) {
    if (fingerprinted && /\.m?js$/.test(path)) {
      const folder = path.split('/').slice(1, -1);
      const differs = common?.findIndex((name, index) => name !== folder[index]) ?? -1;
      common = differs === -1 ? (common ?? folder) : common?.slice(0, differs);
    }
  }
  return common?.length ? `/${common.join('/')}/` : undefined;
}

export function createAppFileList(options: {
  files: ReadonlyArray<AppFile>;
  buildFolder: string | undefined;
  owners: ReadonlyArray<FileOwner>;
  headerRules: ReadonlyArray<HeaderRule>;
  htmlHandling?: AssetConfig['html_handling'];
  /** Paths that lose the year-long default of a fingerprinted file. */
  revalidated: (path: string) => boolean;
  /** Leave out the files in `buildFolder` that are kept for a year, since there can be many. */
  omitFingerprinted: boolean;
}): AppFileList {
  const { buildFolder, headerRules, htmlHandling, omitFingerprinted, revalidated } = options;
  let files = options.files
    .map(({ path, fingerprinted }) => ({
      path,
      fingerprinted: fingerprinted && !revalidated(path),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  if (omitFingerprinted) {
    const all = resolveDeployFiles(files, headerRules, htmlHandling);
    // A file with another policy than the default has to be in the list.
    const cachedByDefault = all.policies.map((policy) =>
      policy.some(
        ([name, value]) => name === 'cache-control' && value === FINGERPRINTED_CACHE_CONTROL,
      ),
    );
    files = files.filter(
      ({ path, fingerprinted }) =>
        !(
          fingerprinted &&
          cachedByDefault[all.files[path]] &&
          buildFolder !== undefined &&
          path.startsWith(buildFolder) &&
          // A page in the folder would answer for this file if the app didn't know it.
          !options.owners.some(({ pattern }) => matchSegmentPattern(pattern, path))
        ),
    );
  }
  const routed = findRoutedFiles(options.files, options.owners, htmlHandling);
  return {
    ...resolveDeployFiles(files, headerRules, htmlHandling),
    ...(htmlHandling !== undefined && { htmlHandling }),
    ...(routed.length > 0 && { routed }),
    ...(buildFolder !== undefined && {
      buildFolder: {
        path: buildFolder,
        patterns: options.owners
          .map(({ pattern }) => pattern)
          .filter((pattern) => pattern.startsWith(buildFolder)),
      },
    }),
  };
}

export function renderFileListModule(list: AppFileList): string {
  // Parsing a string is faster than evaluating a literal of this size, and no bundler inlines it.
  return `export const files = JSON.parse(${JSON.stringify(JSON.stringify(list))});\n`;
}

const isStatic = (pattern: string): boolean =>
  pattern
    .split('/')
    .every((segment) => !segment.includes('*') && parseRouteSegment(segment).kind === 'static');

const withoutTrailingSlash = (path: string): string =>
  path === '/' ? path : path.replace(/\/$/, '');

/** The most conflicts one error shows. */
const SHOWN_CONFLICTS = 5;

/** Finds the file that a path leads to, and the path it answers at. */
function createFileLocator(
  files: ReadonlyArray<AppFile>,
  htmlHandling: AssetConfig['html_handling'],
) {
  const positions = Object.fromEntries(files.map(({ path }, index) => [path, index]));
  const locate = (pathname: string): { path: string; file: AppFile } | undefined => {
    const match = findDeployFile(positions, pathname, htmlHandling);
    return match && 'redirect' in match
      ? locate(match.redirect)
      : match && { path: decodeFilePath(pathname), file: files[positions[match.name]] };
  };
  return locate;
}

/** Why a file and a route or page can't both be deployed: files answer first, so one never would. */
export function findPathConflict(
  files: ReadonlyArray<AppFile>,
  owners: ReadonlyArray<FileOwner>,
  htmlHandling?: AssetConfig['html_handling'],
): string | undefined {
  const locate = createFileLocator(files, htmlHandling);
  const conflicts = owners
    .filter(({ pattern }) => isStatic(pattern))
    .flatMap(({ pattern, source }) => {
      const path = withoutTrailingSlash(pattern);
      const located = locate(encodeURI(path));
      return located
        ? [[`${path} has two answers:`, located.file.source, source].join('\n  ')]
        : [];
    });
  if (conflicts.length === 0) {
    return undefined;
  }
  const more = conflicts.length - SHOWN_CONFLICTS;
  return [
    ...conflicts.slice(0, SHOWN_CONFLICTS),
    ...(more > 0 ? [`${more} more paths have two answers.`] : []),
    'Files now answer before routes and pages. Remove or rename one of them.',
  ].join('\n\n');
}

/**
 * The files that a route or page with a parameter also matches, and whose own middleware has to run
 * before the file is sent. The build's fingerprinted files aren't among them.
 */
function findRoutedFiles(
  files: ReadonlyArray<Pick<AppFile, 'path' | 'fingerprinted'>>,
  owners: ReadonlyArray<FileOwner>,
  htmlHandling: AssetConfig['html_handling'],
): Array<string> {
  if (!owners.some(({ ownMiddleware }) => ownMiddleware)) {
    return [];
  }
  const answering = owners.filter(({ answersGet }) => answersGet);
  return files.flatMap(({ path, fingerprinted }) => {
    // At the file's own name, and where that redirects.
    const spellings = [path, decodeFilePath(answeredPath(path, htmlHandling))];
    const isRouted = spellings.some((spelling) => {
      const unslashed = spelling.replace(/\/$/, '');
      const owner = answering.find(({ pattern }) =>
        // With `trailingSlash`, a page has a slash that the file lacks.
        matchSegmentPattern(pattern, pattern.endsWith('/') ? `${unslashed}/` : spelling),
      );
      return owner?.ownMiddleware === true;
    });
    return !fingerprinted && isRouted ? [path] : [];
  });
}
