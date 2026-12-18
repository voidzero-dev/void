import { join } from 'pathslash';
import type { JobDefinition } from '../crons/scan.ts';
import type { PageScanResult } from '../pages/types.ts';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import { readProjectPages } from '../project/pages.ts';
import { hasDotSegment, listSourceFiles } from '../project/source-tree.ts';
import type { QueueDefinition } from '../queues/scan.ts';
import { listRouteFiles } from '../shared/convention-files.ts';
import { isDeclarationFile, SCRIPT_EXTENSIONS } from '../shared/file-extensions.ts';
import { detectHttpExports } from './detect-exports.ts';
import type { DirectoryMiddlewareScan } from './directory-middleware.ts';
import type { EmailHandlersScan } from './email.ts';
import { isRouteEnabledForEnvironment, parseRouteFilename } from './parse-filename.ts';
import type { RouteDefinition, RouteEnvironment } from './parse-filename.ts';
import { compareRouteSpecificity } from './route-order.ts';
import { isWebSocketPatternFile } from './websocket.ts';
import type { WebSocketRouteDefinition } from './websocket.ts';

export type ScanResult = {
  routes: Array<RouteDefinition>;
  websockets?: Array<WebSocketRouteDefinition>;
  middleware: Array<MiddlewareDefinition>;
  directoryMiddleware?: DirectoryMiddlewareScan;
  jobs: Array<JobDefinition>;
  queues: Array<QueueDefinition>;
  pages: PageScanResult;
  email?: EmailHandlersScan;
};

export type MiddlewareDefinition = {
  /** Numeric order prefix (e.g. 1 for "01.logger.ts") */
  order: number;
  /** Original filename */
  filePath: string;
};

function parseMiddlewareDefinitions(files: Array<string>): Array<MiddlewareDefinition> {
  return files
    .flatMap((f) => {
      if (f.startsWith('_')) {
        return [];
      }
      const basename = f.slice(f.lastIndexOf('/') + 1);
      const match = basename.match(/^(\d+)\./);
      return [
        {
          order: match ? Number.parseInt(match[1], 10) : Infinity,
          filePath: f,
        },
      ];
    })
    .sort((a, b) => a.order - b.order);
}

/** Add pages and HTTP methods to the inventories already resolved for this application phase. */
export async function scanRoutes(
  root: string,
  options: {
    trailingSlash?: boolean;
    output?: 'server' | 'static';
    paths: ProjectPaths;
    inventory: Omit<ScanResult, 'pages'>;
    checkPageRoutes?: boolean;
    /** Keep only pages for this environment. Unset keeps every page. */
    environment?: RouteEnvironment;
  },
): Promise<ScanResult> {
  const { paths, inventory } = options;
  const pages = await readProjectPages(root, {
    trailingSlash: options.trailingSlash,
    output: options.output,
    pagesDir: paths.pagesDir,
    checkRoutes: options.checkPageRoutes,
    environment: options.environment,
  });
  const routes = inventory.routes
    .map((route) => {
      const methods = detectHttpExports(join(paths.routesDir, route.filePath));
      // Hono runs the GET handler for HEAD requests and has no way to register a HEAD one.
      if (methods.includes('HEAD')) {
        throw new Error(
          `routes: '${route.filePath}' exports HEAD. HEAD requests are answered by the GET handler; remove the HEAD export.`,
        );
      }
      return { ...route, methods };
    })
    .sort(compareRouteSpecificity);
  return { ...inventory, routes, pages };
}

export function scanMiddlewareSync(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
): Array<MiddlewareDefinition> {
  return parseMiddlewareDefinitions(
    listSourceFiles(paths.middlewareDir).filter(
      (file) =>
        !hasDotSegment(file) &&
        !isDeclarationFile(file) &&
        SCRIPT_EXTENSIONS.some((extension) => file.endsWith(`.${extension}`)),
    ),
  );
}

export function scanRoutePatternsSync(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
  environment?: RouteEnvironment,
): Array<RouteDefinition> {
  return listRouteFiles(paths.routesDir)
    .filter((f) => !isWebSocketPatternFile(f))
    .map((f) => parseRouteFilename(f))
    .filter((route) => isRouteEnabledForEnvironment(route, environment))
    .sort(compareRouteSpecificity);
}
