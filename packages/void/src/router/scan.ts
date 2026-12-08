import { readFileSync } from 'node:fs';
import { join } from 'pathslash';
import { globSync } from 'tinyglobby';
import type { JobDefinition } from '../crons/scan.ts';
import { scanPages } from '../pages/scan.ts';
import type { PageScanResult } from '../pages/types.ts';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import type { QueueDefinition } from '../queues/scan.ts';
import type { AstNode } from '../shared/ast.ts';
import { listRouteFiles } from '../shared/convention-files.ts';
import { DECLARATION_GLOB, SCRIPT_EXTENSIONS } from '../shared/file-extensions.ts';
import {
  readStaticExports,
  staticLiteral,
  unwrapStaticExpression,
} from '../shared/static-exports.ts';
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
  /** Optional path glob rules from `export const matcher = [...]` */
  matcher?: Array<string>;
};

function validateMatcherPattern(pattern: string, filePath: string): string {
  const trimmed = pattern.trim();
  const body = trimmed.startsWith('!') ? trimmed.slice(1) : trimmed;
  if (!trimmed || !body.startsWith('/')) {
    throw new Error(
      `middleware: Invalid matcher pattern '${pattern}' in '${filePath}'. Patterns must start with '/' or '!/'.`,
    );
  }
  return trimmed;
}

function extractMiddlewareMatcher(source: string, filePath: string): Array<string> | undefined {
  const exportsInfo = readStaticExports(filePath, source, new Set(['matcher']));
  if (exportsInfo.unreadable.has('matcher')) {
    throw new Error(
      `middleware: Invalid matcher in '${filePath}'. Export \`export const matcher = [...]\` as a static string or string array.`,
    );
  }
  const initializer = unwrapStaticExpression(exportsInfo.initializers.get('matcher'));
  if (!initializer) {
    return undefined;
  }
  const values =
    initializer.type === 'ArrayExpression'
      ? ((initializer.elements as Array<AstNode | null> | undefined) ?? [])
      : [initializer];
  if (values.length === 0) {
    throw new Error(`middleware: Invalid matcher in '${filePath}'. Matcher array cannot be empty.`);
  }
  return values.map((value) => {
    const literal = staticLiteral(value ?? undefined);
    if (typeof literal !== 'string') {
      throw new Error(
        `middleware: Invalid matcher in '${filePath}'. Matcher entries must be static string literals.`,
      );
    }
    return validateMatcherPattern(literal, filePath);
  });
}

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
  const pages = await scanPages(root, {
    trailingSlash: options.trailingSlash,
    output: options.output,
    paths,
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
    globSync(`**/*.{${SCRIPT_EXTENSIONS.join(',')}}`, {
      cwd: paths.middlewareDir,
      ignore: [DECLARATION_GLOB],
    }),
  ).map((definition) => {
    const source = readFileSync(join(paths.middlewareDir, definition.filePath), 'utf8');
    const matcher = extractMiddlewareMatcher(source, definition.filePath);
    return matcher ? { ...definition, matcher } : definition;
  });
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
