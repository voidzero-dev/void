import { join } from 'pathslash';
import { globSync } from 'tinyglobby';
import type { JobDefinition } from '../crons/scan.ts';
import { voidWarn } from '../log.ts';
import { scanPages } from '../pages/scan.ts';
import type { PageScanResult } from '../pages/types.ts';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import type { QueueDefinition } from '../queues/scan.ts';
import { listRouteFiles } from '../shared/convention-files.ts';
import { detectRouteExports } from './detect-exports.ts';
import type { EmailHandlersScan } from './email.ts';
import {
  hasUnnamedCatchAll,
  isPrerenderedRoute,
  isRouteEnabledForEnvironment,
  parseRouteFilename,
} from './parse-filename.ts';
import type { RouteDefinition, RouteEnvironment } from './parse-filename.ts';
import { compareRouteSpecificity } from './route-order.ts';
import { isWebSocketPatternFile } from './websocket.ts';
import type { WebSocketRouteDefinition } from './websocket.ts';

/** Route prerender warnings already reported; dev servers rescan on file changes. */
const warnedRouteSettings = new Set<string>();

function warnRouteSettings(routesDir: string, warnings: ReadonlyArray<string>): void {
  for (const warning of warnings) {
    const key = `${routesDir}\0${warning}`;
    if (!warnedRouteSettings.has(key)) {
      warnedRouteSettings.add(key);
      voidWarn(warning);
    }
  }
}

export type ScanResult = {
  routes: Array<RouteDefinition>;
  websockets?: Array<WebSocketRouteDefinition>;
  middleware: Array<MiddlewareDefinition>;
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
  const pages = await scanPages(root, {
    trailingSlash: options.trailingSlash,
    output: options.output,
    paths,
    checkRoutes: options.checkPageRoutes,
    environment: options.environment,
  });
  const routes = inventory.routes
    .map((route) => {
      const detected = detectRouteExports(join(paths.routesDir, route.filePath), route.filePath);
      const { methods, hasGetPrerenderPaths } = detected;
      const warnings = [...detected.warnings];
      // Hono runs the GET handler for HEAD requests and has no way to register a HEAD one.
      if (methods.includes('HEAD')) {
        throw new Error(
          `routes: '${route.filePath}' exports HEAD. HEAD requests are answered by the GET handler; remove the HEAD export.`,
        );
      }
      const isDynamic = route.params.length > 0 || route.catchAll;
      if (detected.prerender === true) {
        if (!methods.includes('GET')) {
          warnings.push(
            `routes: '${route.filePath}' sets \`prerender = true\` without a \`GET\` export; only \`GET\` routes can be prerendered.`,
          );
        } else if (hasUnnamedCatchAll(route)) {
          warnings.push(
            `routes: '${route.filePath}' sets \`prerender = true\` on an unnamed catch-all (\`[...]\`), which cannot be prerendered. Rename it to a named catch-all such as \`[...slug]\` and export \`getPrerenderPaths()\`.`,
          );
        } else if (isDynamic && !hasGetPrerenderPaths) {
          warnings.push(
            `routes: '${route.filePath}' sets \`prerender = true\` on a dynamic route without exporting \`getPrerenderPaths()\`, so no URLs will be prerendered.`,
          );
        }
      } else if (
        detected.prerender === undefined &&
        !detected.prerenderIgnored &&
        hasGetPrerenderPaths
      ) {
        warnings.push(
          `routes: '${route.filePath}' exports \`getPrerenderPaths()\` without \`export const prerender = true\`, so it will not be prerendered.`,
        );
      }
      warnRouteSettings(paths.routesDir, warnings);
      return {
        ...route,
        methods,
        prerender: detected.prerender === true,
        hasGetPrerenderPaths,
      };
    })
    .sort(compareRouteSpecificity);
  return { ...inventory, routes, pages };
}

export function scanMiddlewareSync(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
): Array<MiddlewareDefinition> {
  return parseMiddlewareDefinitions(globSync('**/*.{ts,mts,js,mjs}', { cwd: paths.middlewareDir }));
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

/**
 * Synchronously check whether any production route exports `export const prerender = true`
 * (and `GET`, plus `getPrerenderPaths` for dynamic routes). Used by the prerender plugin
 * and deploy orchestrators to decide whether `output: "server"` needs a build-time prerender pass.
 */
export function hasPrerenderedRoutesSync(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
  environment: RouteEnvironment = 'prod',
): boolean {
  for (const route of scanRoutePatternsSync(root, paths, environment)) {
    const detected = detectRouteExports(join(paths.routesDir, route.filePath), route.filePath);
    if (
      isPrerenderedRoute({
        ...route,
        methods: detected.methods,
        prerender: detected.prerender === true,
        hasGetPrerenderPaths: detected.hasGetPrerenderPaths,
      })
    ) {
      return true;
    }
  }
  return false;
}
