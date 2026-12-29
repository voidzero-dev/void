import {
  EVERY_PATH,
  findSharedPaths,
  isApiPath,
  matchSegmentPattern,
  middlewarePathMatcher,
} from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import { resolvePageTtl } from '@void/isr/core';
import { readClientBuildFiles } from '../client-asset-manifest.ts';
import type { VoidConfig } from '../config.ts';
import { collectPages, collectRevalidate } from '../isr-config.ts';
import type { ScanResult } from '../router/scan.ts';
import type { BuiltMiddleware } from '../shared/built-middleware.ts';

/** A page or HTTP route with paths whose answers are stored. */
type StoredRoute = Readonly<{
  pattern: string;
  kind: 'page' | 'route';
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
  return owners.flatMap((owner) => {
    const isStored = (path: string): boolean =>
      owners.find(({ pattern }) => matchSegmentPattern(pattern, path)) === owner &&
      // Only a rule that names a route such as `/feed.xml` stores it.
      (owner.kind === 'page' || !/\.[^/]+$/.test(path) || ruled.route.includes(path)) &&
      resolvePageTtl(pageTtls, rules, perPath, path) > 0;
    const stored: StoredRoute = {
      ...owner,
      isStoredFor: (patterns, covers) => {
        const isFound = (all: ReadonlyArray<string>): boolean =>
          findSharedPaths(all).some((path) => covers(path) && isStored(path));
        const shared = [owner.pattern, ...patterns];
        return (
          isFound(shared) ||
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

/** A platform from before stored pages went through the app sends them without its middleware. */
export function warnSkippedMiddleware(options: {
  middleware: BuiltMiddleware;
  scan: Pick<ScanResult, 'pages' | 'routes'>;
  config: VoidConfig;
}): string | undefined {
  const { files, guarded } = options.middleware;
  const skipped = listStoredRoutes(options.scan, options.config).filter(
    (route) =>
      guarded.includes(route.pattern) ||
      files.some(({ paths = EVERY_PATH }) => coversStored(paths, route)),
  );
  return skipped.length > 0
    ? `deploy: This Void platform sends ${countStored(skipped).join(' and ')} without running middleware, checks included. ` +
        'Ask its administrator to upgrade with `void platform upgrade`, or set `revalidate` to 0 for pages and routes that need a check.'
    : undefined;
}
