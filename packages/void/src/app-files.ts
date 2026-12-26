import { readdirSync, statSync } from 'node:fs';
import {
  answeredPath,
  decodeFilePath,
  EVERY_PATH,
  findDeployFile,
  FINGERPRINTED_CACHE_CONTROL,
  matchSegmentPattern,
  resolveDeployFiles,
} from '@void/edge';
import type { AssetConfig, HeaderRule } from '@void/edge';
import { join } from 'pathslash';
import type { ScanResult } from './router/scan.ts';
import type { AppFileList } from './runtime/routing/files.ts';
import type { OwnMiddleware } from './shared/handler-middleware.ts';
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
  ownMiddleware?: Exclude<OwnMiddleware, 'none'> | undefined;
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
  return files.flatMap(({ path, fingerprinted }) =>
    !fingerprinted && findFileOwners(path, owners, htmlHandling).length > 0 ? [path] : [],
  );
}

/** The files at the URL of a WebSocket route. The app has to see a request there to open one. */
export function findSocketFiles(
  files: ReadonlyArray<Pick<AppFile, 'path'>>,
  webSockets: ReadonlyArray<Pick<FileOwner, 'pattern'>>,
  htmlHandling?: AssetConfig['html_handling'],
): Array<string> {
  return files.flatMap(({ path }) => {
    const url = decodeFilePath(answeredPath(path, htmlHandling));
    return webSockets.some(({ pattern }) => matchSegmentPattern(pattern, url)) ? [path] : [];
  });
}

/** The routes and pages that match a file's URLs and can have middleware of their own. */
function findFileOwners(
  path: string,
  owners: ReadonlyArray<FileOwner>,
  htmlHandling: AssetConfig['html_handling'],
): Array<FileOwner> {
  const answering = owners.filter(({ answersGet }) => answersGet);
  // At the file's own name, and where that redirects.
  const spellings = [path, decodeFilePath(answeredPath(path, htmlHandling))];
  return spellings.flatMap((spelling) => {
    // A page has a slash that the file lacks with `trailingSlash`, and a folder's file has one that
    // the page or route lacks.
    const unslashed = spelling.replace(/(.)\/$/, '$1');
    const owner = answering.find(({ pattern }) =>
      pattern.endsWith('/')
        ? matchSegmentPattern(pattern, `${unslashed}/`)
        : [spelling, unslashed].some((url) => matchSegmentPattern(pattern, url)),
    );
    return owner?.ownMiddleware ? [owner] : [];
  });
}

/**
 * One line for each route or page whose handler comes out of a helper, such as `withAuth(handler)`, or
 * from another file, when a file is at its URLs. The file is sent in the handler's place, so a check
 * inside the helper doesn't cover it.
 */
export function findUncheckedFiles(
  files: ReadonlyArray<Pick<AppFile, 'path' | 'source' | 'fingerprinted'>>,
  owners: ReadonlyArray<FileOwner>,
  htmlHandling?: AssetConfig['html_handling'],
): Array<string> {
  const found = new Map<string, Array<string>>();
  for (const { path, source, fingerprinted } of files) {
    for (const owner of fingerprinted ? [] : findFileOwners(path, owners, htmlHandling)) {
      const sources = found.get(owner.source) ?? [];
      if (owner.ownMiddleware === 'unknown' && !sources.includes(source)) {
        found.set(owner.source, [...sources, source]);
      }
    }
  }
  return [...found].map(([owner, [first, ...others]]) => {
    const names = others.length > 0 ? `${first} and ${others.length} more are` : `${first} is`;
    return `${names} sent before the handler of ${owner} runs, and the build can't tell what that handler checks. Pass a check to \`defineHandler(check, handler)\`, or put it in \`middleware/\`. Then it runs for the file too.`;
  });
}

/**
 * The paths of each middleware that runs before a stored page: the files in `middleware/`, and the
 * pages and routes whose own middleware does, or may, where the build can't tell. A platform's router
 * has a page's copy, and lets the app decide about it on these paths.
 */
export function listPageMiddleware({
  middleware,
  pages,
  routes,
  directoryMiddleware,
}: Pick<ScanResult, 'middleware' | 'pages' | 'routes' | 'directoryMiddleware'>): Array<
  Array<string>
> {
  const guarded = [
    ...routes.filter(
      ({ filePath, ownMiddleware }) =>
        ownMiddleware !== undefined || (directoryMiddleware?.chains[filePath]?.length ?? 0) > 0,
    ),
    ...pages.pages.filter(({ ownMiddleware }) => ownMiddleware !== undefined),
  ].map(({ pattern }) => pattern);
  return [
    ...middleware.map(({ paths = EVERY_PATH }) => [...paths]),
    // A page with `trailingSlash` answers at the URL with the slash.
    ...(guarded.length > 0 ? [guarded.flatMap((pattern) => [pattern, `${pattern}/`])] : []),
  ];
}
