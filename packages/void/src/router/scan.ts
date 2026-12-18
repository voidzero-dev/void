import { join } from 'pathslash';
import type { JobDefinition } from '../crons/scan.ts';
import type { PageScanResult } from '../pages/types.ts';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import { readProjectPages } from '../project/pages.ts';
import { hasDotSegment, listSourceFiles } from '../project/source-tree.ts';
import type { QueueDefinition } from '../queues/scan.ts';
import type { AstNode } from '../shared/ast.ts';
import { listRouteFiles } from '../shared/convention-files.ts';
import { isDeclarationFile, SCRIPT_EXTENSIONS } from '../shared/file-extensions.ts';
import { readModuleExports } from '../shared/module-exports.ts';
import { staticExports, staticLiteral, unwrapStaticExpression } from '../shared/static-exports.ts';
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
      const allowApps = readAllowApps(join(paths.routesDir, route.filePath), route.filePath);
      return { ...route, methods, ...(allowApps && { allowApps }) };
    })
    .sort(compareRouteSpecificity);
  return { ...inventory, routes, pages };
}

const ALLOW_APPS: ReadonlySet<string> = new Set(['allowApps']);

/**
 * A route file's `export const allowApps = ['dashboard']`, read without running it. Void
 * grants app calls from it, so a value the source doesn't show is a build error rather than a
 * silent grant or refusal.
 */
function readAllowApps(absPath: string, filePath: string): ReadonlyArray<string> | undefined {
  const exports = staticExports(readModuleExports(absPath), ALLOW_APPS);
  const initializer = exports.initializers.get('allowApps');
  if (!initializer && !exports.unreadable.has('allowApps')) {
    return undefined;
  }
  const list = unwrapStaticExpression(initializer);
  // Spreads, holes and anything but an array literal read as undefined.
  const names =
    list?.type === 'ArrayExpression'
      ? (list.elements as Array<AstNode | null>).map((element) =>
          staticLiteral(element ?? undefined),
        )
      : [undefined];
  if (!names.every((name): name is string => typeof name === 'string')) {
    throw new Error(
      `routes: allowApps in '${filePath}' must be an array of string literals declared in that file, such as \`export const allowApps = ['dashboard']\`.`,
    );
  }
  return names;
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
