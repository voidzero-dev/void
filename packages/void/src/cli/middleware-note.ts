import { EVERY_PATH, middlewarePathMatcher } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import { resolvePageTtl } from '@void/isr/core';
import { findBuildFolder } from '../app-files.ts';
import { readFingerprintedFiles } from '../client-asset-manifest.ts';
import type { VoidConfig } from '../config.ts';
import { collectPages } from '../isr-config.ts';
import type { ScanResult } from '../router/scan.ts';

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

/** The same for an app that was just built. `source` names a file in `middleware/`. */
export function noteMiddlewareStarts(options: {
  scan: Pick<ScanResult, 'middleware' | 'pages'>;
  config: VoidConfig;
  clientDir: string;
  source: (path: string) => string;
}): string | undefined {
  const { clientDir, config, scan, source } = options;
  const builtFiles = [...readFingerprintedFiles(clientDir)];
  return describeMiddlewareStarts({
    middleware: scan.middleware.map(({ filePath, paths }) => ({
      file: source(`middleware/${filePath}`),
      ...(paths && { paths }),
    })),
    builtFiles,
    buildFolder: findBuildFolder(
      builtFiles.map((path) => ({ path, source: path, fingerprinted: true })),
    ),
    storedPages: listStoredPages(scan.pages, config),
  });
}
