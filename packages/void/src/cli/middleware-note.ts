import { existsSync } from 'node:fs';
import {
  EVERY_PATH,
  anyMiddlewareMatcher,
  deployFileUrls,
  findSharedPaths,
  isApiPath,
  matchSegmentPattern,
  middlewarePathMatcher,
} from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import { resolvePageTtl } from '@void/isr/core';
import { listPublicFiles } from '../app-files.ts';
import { readClientBuildFiles } from '../client-asset-manifest.ts';
import type { VoidConfig } from '../config.ts';
import { collectPages, collectRevalidate } from '../isr-config.ts';
import type { ScanResult } from '../router/scan.ts';
import { listPageMiddleware } from '../shared/built-middleware.ts';
import type { BuiltMiddleware } from '../shared/built-middleware.ts';

/** A page or HTTP route with paths whose answers are stored. */
type StoredRoute = Readonly<{
  pattern: string;
  kind: 'page' | 'route';
  /** Whether an answer at this path is stored for it. */
  isStored: (path: string) => boolean;
  /** Whether an answer is stored for a path that all of these patterns match too. */
  isStoredFor: (patterns: ReadonlyArray<string>, covers: (path: string) => boolean) => boolean;
}>;

/** The pages and routes whose answers are stored for at least one path. */
export function listStoredRoutes(
  { pages, routes }: Pick<ScanResult, 'pages' | 'routes'>,
  config: VoidConfig,
): Array<StoredRoute> {
  const { isr, revalidate } = config.routing ?? {};
  if (isr === false) {
    return [];
  }
  const rules = collectRevalidate(config, pages);
  const perPath = typeof revalidate === 'object' ? revalidate : undefined;
  const ruled = {
    page: Object.keys(perPath ?? {}),
    // A page's own `revalidate` can store a route at one of its paths.
    route: typeof rules === 'object' ? Object.keys(rules) : [],
  };
  const pageTtls = collectPages(pages, revalidate);
  // In the order that the app tries them.
  const owners = [
    ...routes.flatMap(({ methods, pattern }) =>
      methods.length === 0 || methods.includes('GET') ? [{ pattern, kind: 'route' as const }] : [],
    ),
    ...pages.pages.map(({ pattern }) => ({ pattern, kind: 'page' as const })),
  ];
  const beyondAll = '/:segment'.repeat(
    Math.max(0, ...owners.map(({ pattern }) => pattern.split('/').length)),
  );
  return owners.flatMap((owner) => {
    const isStored = (path: string): boolean =>
      owners.find(({ pattern }) => matchSegmentPattern(pattern, path)) === owner &&
      // Only a rule that names a route such as `/feed.xml` stores it. A page for any path stores none.
      (!/\.[^/]+$/.test(path) ||
        (owner.kind === 'page' ? !/[*{]/.test(owner.pattern) : ruled.route.includes(path))) &&
      resolvePageTtl(pageTtls, rules, perPath, path) > 0;
    const stored: StoredRoute = {
      ...owner,
      isStored,
      isStoredFor: (patterns, covers) => {
        const isFound = (all: ReadonlyArray<string>): boolean =>
          findSharedPaths(all).some((path) => covers(path) && isStored(path));
        const shared = [owner.pattern, ...patterns];
        return (
          isFound(shared) ||
          // Shorter paths can all belong to others.
          isFound([...shared, beyondAll]) ||
          (findSharedPaths(shared).length > 0 &&
            ruled[owner.kind].some((rule) => isFound([...shared, rule])))
        );
      },
    };
    // A page with a nonce of its own renders for every visitor.
    const isLive = owner.kind === 'page' ? config.csp !== undefined : isApiPath(owner.pattern);
    return !isLive && stored.isStoredFor([], () => true) ? [stored] : [];
  });
}

/** Whether middleware with these `paths` runs for a path of a page or route that is stored. */
function coversStored(paths: MiddlewarePathList, route: StoredRoute): boolean {
  const covers = middlewarePathMatcher(paths);
  return paths.some((path) => {
    const folder = path.replace(/\/\*\*$/, '');
    const patterns = folder === path ? [path] : [folder || '/', `${folder}/*`];
    return (
      !path.startsWith('!') && patterns.some((pattern) => route.isStoredFor([pattern], covers))
    );
  });
}

const count = (many: number, what: string): string => `${many} ${what}${many === 1 ? '' : 's'}`;
const countStored = (routes: ReadonlyArray<StoredRoute>): Array<string> =>
  (['page', 'route'] as const).flatMap((kind) => {
    const many = routes.filter((route) => route.kind === kind).length;
    return many > 0 ? [count(many, `stored ${kind}`)] : [];
  });
const renderPaths = (paths: MiddlewarePathList): string =>
  `export const paths = [${paths.map((path) => `'${path}'`).join(', ')}]`;

/**
 * What a deploy says about middleware that runs for built files or stored answers. Neither needs the app
 * otherwise, and the build's files are easy to leave out. Undefined when no middleware covers any.
 */
export function describeMiddlewareStarts(options: {
  middleware: ReadonlyArray<Readonly<{ file: string; paths?: MiddlewarePathList }>>;
  builtFiles: ReadonlyArray<string>;
  /** The folder that holds the build's files, such as `/assets/`. Undefined for the root. */
  buildFolder: string | undefined;
  stored: ReadonlyArray<StoredRoute>;
}): string | undefined {
  const { buildFolder, builtFiles } = options;
  const covering = options.middleware.flatMap(({ file, paths = EVERY_PATH }) => {
    const covers = middlewarePathMatcher(paths);
    const files = builtFiles.filter(covers);
    const stored = options.stored.filter((route) => coversStored(paths, route));
    return files.length + stored.length > 0 ? [{ file, paths, files, stored }] : [];
  });
  if (covering.length === 0) {
    return undefined;
  }
  const files = new Set(covering.flatMap((entry) => entry.files)).size;
  const stored = new Set(covering.flatMap((entry) => entry.stored));
  const what = new Intl.ListFormat('en-GB').format([
    ...(files > 0 ? [count(files, 'built file')] : []),
    ...countStored([...stored]),
  ]);
  const names = covering.map(({ file }) => file);
  const subject =
    names.length === 1
      ? `${names[0]} also runs`
      : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} also run`;
  const lines = [
    `${subject} for ${what}, and ${files + stored.size === 1 ? 'it starts' : 'each one starts'} the app.`,
  ];
  const fixes = covering.flatMap((entry) => {
    const inFolder = (path: string) =>
      buildFolder !== undefined && `${path}/`.startsWith(buildFolder);
    // Middleware that is about the build's folder is there on purpose.
    const isBroad = entry.paths.some((path) => !path.startsWith('!') && !inFolder(path));
    return buildFolder !== undefined && entry.files.length > 0 && isBroad
      ? [{ file: entry.file, paths: renderPaths([...entry.paths, `!${buildFolder}**`]) }]
      : [];
  });
  if (fixes.length === 1) {
    lines.push(
      `To skip the built files${covering.length > 1 ? ` in ${fixes[0].file}` : ''}: ${fixes[0].paths}`,
    );
  } else if (fixes.length > 1) {
    lines.push(
      'To skip the built files:',
      ...fixes.map(({ file, paths }) => `  ${file}: ${paths}`),
    );
  }
  return lines.join('\n');
}

/** The same for the build that is deployed. */
export function noteMiddlewareStarts(options: {
  middleware: BuiltMiddleware;
  scan: Pick<ScanResult, 'pages' | 'routes'>;
  config: VoidConfig;
  clientDir: string;
  /** Not on a platform from before that. See `warnSkippedMiddleware`. */
  runsForStoredPages: boolean;
}): string | undefined {
  const { clientDir, config, middleware, runsForStoredPages, scan } = options;
  const { buildFolder, fingerprinted = [] } = readClientBuildFiles(clientDir);
  return describeMiddlewareStarts({
    middleware: middleware.files,
    builtFiles: [...fingerprinted],
    buildFolder,
    stored: runsForStoredPages ? listStoredRoutes(scan, config) : [],
  });
}

/** For an older build, which doesn't list its middleware. A file in `middleware/` can have covered any path. */
function middlewareInSource({
  directoryMiddleware,
  middleware,
  pages,
  routes,
}: Pick<ScanResult, 'pages' | 'routes' | 'middleware' | 'directoryMiddleware'>): BuiltMiddleware {
  return {
    files: middleware.length > 0 ? [{ file: 'middleware/' }] : [],
    guarded: [
      ...routes.filter(
        ({ filePath, ownMiddleware }) => ownMiddleware || directoryMiddleware?.chains[filePath],
      ),
      ...pages.pages.filter(({ ownMiddleware }) => ownMiddleware),
    ].map(({ pattern }) => pattern),
  };
}

/** Warns when the platform or the build is from before stored pages went through the app's middleware. */
export function warnSkippedMiddleware(options: {
  /** Undefined when an older Void made the build. */
  middleware: BuiltMiddleware | undefined;
  scan: Pick<ScanResult, 'pages' | 'routes' | 'middleware' | 'directoryMiddleware'>;
  config: VoidConfig;
  clientDir: string;
  /** Whether the platform is new enough. */
  runsForStoredPages: boolean;
}): string | undefined {
  const { clientDir, config, middleware, runsForStoredPages, scan } = options;
  if (middleware && runsForStoredPages) {
    return undefined;
  }
  const running = middleware ?? middlewareInSource(scan);
  const stored = listStoredRoutes(scan, config);
  const skipped = stored.filter(
    (route) =>
      running.guarded.includes(route.pattern) ||
      running.files.some(({ paths = EVERY_PATH }) => coversStored(paths, route)),
  );
  const covers = anyMiddlewareMatcher(listPageMiddleware(running));
  const { fingerprinted } = readClientBuildFiles(clientDir);
  const files = existsSync(clientDir) ? listPublicFiles(clientDir) : [];
  const urlOf = deployFileUrls(files, config.cloudflare?.assets?.html_handling);
  // A platform stores what the app sends at a page's path, also when that is a file.
  const skippedFiles = files.filter((file) => {
    const url = urlOf(file);
    return !fingerprinted?.has(file) && covers(url) && stored.some((route) => route.isStored(url));
  });
  if (skipped.length + skippedFiles.length === 0) {
    return undefined;
  }
  const what = new Intl.ListFormat('en-GB').format([
    ...countStored(skipped),
    ...(skippedFiles.length > 0 ? [count(skippedFiles.length, 'public file')] : []),
  ]);
  return middleware
    ? `deploy: This Void platform sends ${what} without running middleware, checks included. ` +
        'Ask its administrator to upgrade with `void platform upgrade`, or set `revalidate` to 0 for pages and routes that need a check, or that have files at their paths that do.'
    : `deploy: An older Void made this build, so the platform sends ${what} without running middleware, checks included. ` +
        'Run `void deploy` without `--skip-build`.';
}
