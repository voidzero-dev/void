import { anyMiddlewareMatcher, EVERY_PATH, middlewarePathMatcher } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import { resolvePageTtl } from '@void/isr/core';
import { findBuildFolder } from '../app-files.ts';
import { readFingerprintedFiles } from '../client-asset-manifest.ts';
import type { VoidConfig } from '../config.ts';
import { collectPages } from '../isr-config.ts';
import type { ScanResult } from '../router/scan.ts';
import { listPageMiddleware } from '../shared/built-middleware.ts';
import type { BuiltMiddleware } from '../shared/built-middleware.ts';

/** The patterns of the pages that are stored after they render. */
function listStoredPages(pages: ScanResult['pages'], config: VoidConfig): Array<string> {
  // A page with a nonce of its own renders for every visitor.
  if (config.csp) {
    return [];
  }
  const { isr, revalidate } = config.routing ?? {};
  const perPath = typeof revalidate === 'object' ? revalidate : undefined;
  return (collectPages(pages, revalidate, isr !== false) ?? []).flatMap((page) =>
    isr !== false && resolvePageTtl([page], undefined, perPath, examplePath(page.pattern)) > 0
      ? [page.pattern]
      : [],
  );
}

/** A path that a page pattern matches. */
const examplePath = (pattern: string): string =>
  pattern.replaceAll(/:([A-Za-z0-9_]+)(?:\{[^}]*\})?|\[([^\]]+)\]/g, 'x');

const count = (many: number, what: string): string => `${many} ${what}${many === 1 ? '' : 's'}`;
const renderPaths = (paths: MiddlewarePathList): string =>
  `export const paths = [${paths.map((path) => `'${path}'`).join(', ')}]`;

/**
 * What a deploy says about middleware that runs for built files or stored pages. Neither needs the app
 * otherwise, and the build's files are easy to leave out. Undefined when no middleware covers any.
 */
export function describeMiddlewareStarts(options: {
  middleware: ReadonlyArray<Readonly<{ file: string; paths?: MiddlewarePathList }>>;
  builtFiles: ReadonlyArray<string>;
  /** The folder that holds the build's files, such as `/assets/`. Undefined for the root. */
  buildFolder: string | undefined;
  storedPages: ReadonlyArray<string>;
}): string | undefined {
  const { buildFolder, builtFiles, storedPages } = options;
  const covering = options.middleware.flatMap(({ file, paths = EVERY_PATH }) => {
    const covers = middlewarePathMatcher(paths);
    const files = builtFiles.filter(covers);
    const pages = storedPages.filter((pattern) => covers(examplePath(pattern)));
    return files.length + pages.length > 0 ? [{ file, paths, files, pages }] : [];
  });
  if (covering.length === 0) {
    return undefined;
  }
  const files = new Set(covering.flatMap((entry) => entry.files)).size;
  const pages = new Set(covering.flatMap((entry) => entry.pages)).size;
  const what = [
    ...(files > 0 ? [count(files, 'built file')] : []),
    ...(pages > 0 ? [count(pages, 'stored page')] : []),
  ].join(' and ');
  const names = covering.map(({ file }) => file);
  const subject =
    names.length === 1
      ? `${names[0]} also runs`
      : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} also run`;
  const lines = [
    `${subject} for ${what}, and ${files + pages === 1 ? 'it starts' : 'each one starts'} the app.`,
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
  pages: ScanResult['pages'];
  config: VoidConfig;
  clientDir: string;
  /** Not on a platform from before that. See `warnSkippedMiddleware`. */
  runsForStoredPages: boolean;
}): string | undefined {
  const { clientDir, config, middleware, pages, runsForStoredPages } = options;
  const builtFiles = [...readFingerprintedFiles(clientDir)];
  return describeMiddlewareStarts({
    middleware: middleware.files,
    builtFiles,
    buildFolder: findBuildFolder(
      builtFiles.map((path) => ({ path, source: path, fingerprinted: true })),
    ),
    storedPages: runsForStoredPages ? listStoredPages(pages, config) : [],
  });
}

/** A platform from before stored pages went through the app sends them without its middleware. */
export function warnSkippedMiddleware(options: {
  middleware: BuiltMiddleware;
  pages: ScanResult['pages'];
  config: VoidConfig;
}): string | undefined {
  const covers = anyMiddlewareMatcher(listPageMiddleware(options.middleware));
  const skipped = listStoredPages(options.pages, options.config).filter((pattern) =>
    covers(examplePath(pattern)),
  ).length;
  return skipped > 0
    ? `deploy: This Void platform sends ${count(skipped, 'stored page')} without running middleware, checks included. ` +
        'Ask its administrator to upgrade with `void platform upgrade`, or set `revalidate = 0` on pages that need a check.'
    : undefined;
}
