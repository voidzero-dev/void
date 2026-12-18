import { toSlash } from 'pathslash';
import { readConfig } from '../config.ts';
import { scanPages } from '../pages/scan.ts';
import type { PageScanResult } from '../pages/types.ts';
import { isPathInside } from '../path-inside.ts';
import { readProjectPaths } from '../project-paths.ts';
import type { RouteEnvironment } from '../router/parse-filename.ts';
import { isWatchedSource } from './source-tree.ts';

export type ProjectPagesOptions = {
  pagesDir?: string | undefined;
  trailingSlash?: boolean | undefined;
  output?: 'server' | 'static' | undefined;
  /** Check Void Pages conventions. Off when another framework owns pages/. */
  checkRoutes?: boolean | undefined;
  /** Keep only pages for this environment. Unset keeps every page. */
  environment?: RouteEnvironment | undefined;
};

/** Scans of watched pages directories, by directory and then by options. */
const scans = new Map<string, Map<string, Promise<PageScanResult>>>();

/**
 * The project's pages. While a dev server watches `pages/`, the routing plugin, the adapter's
 * pages and islands plugins and the CSS links all share one scan per set of options, which the
 * project drops when a file under `pages/` is added, changed or removed. Elsewhere each call scans.
 * Callers must not change the result.
 */
export function readProjectPages(
  root: string,
  options: ProjectPagesOptions = {},
): Promise<PageScanResult> {
  const pagesDir = toSlash(options.pagesDir ?? readProjectPaths(root).pagesDir);
  const scanOptions = {
    ...options,
    pagesDir,
    trailingSlash: options.trailingSlash ?? readConfig(root).routing?.trailingSlash,
  };
  if (!isWatchedSource(pagesDir)) {
    return scanPages(root, scanOptions);
  }
  let byOptions = scans.get(pagesDir);
  if (!byOptions) {
    byOptions = new Map();
    scans.set(pagesDir, byOptions);
  }
  // Options that scan alike share a scan: only a static output and a skipped check change it.
  const key = JSON.stringify([
    scanOptions.trailingSlash === true,
    scanOptions.output === 'static',
    scanOptions.checkRoutes !== false,
    scanOptions.environment ?? null,
  ]);
  let scan = byOptions.get(key);
  if (!scan) {
    const pending = scanPages(root, scanOptions);
    scan = pending;
    byOptions.set(key, pending);
    // A failed scan is reported by its caller and runs again on the next read.
    pending.catch(() => {
      if (byOptions.get(key) === pending) {
        byOptions.delete(key);
      }
    });
  }
  return scan;
}

/** Drop the scans of each pages directory that holds `path`. */
export function invalidateProjectPages(path: string): void {
  for (const pagesDir of scans.keys()) {
    if (isPathInside(pagesDir, path) || isPathInside(path, pagesDir)) {
      scans.delete(pagesDir);
    }
  }
}
