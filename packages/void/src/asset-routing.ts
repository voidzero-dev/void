import type { AssetConfig } from './cli/types.ts';
import type { NotFoundHandling } from './config.ts';
import type { RouteDefinition } from './router/parse-filename.ts';

export type AssetRoutingInputs = {
  isSsr: boolean;
  hasPages: boolean;
  hasApiRoutes?: boolean;
  hasDocumentRoutes: boolean;
  hasMiddleware: boolean;
  /** True only when a websocket route is outside /api and can own document paths. */
  hasWebSockets?: boolean;
  authEnabled?: boolean;
  liveEnabled?: boolean;
  /** `routing.notFound` from the Void config, in place of what the app's files suggest. */
  notFound?: NotFoundHandling;
  /**
   * Whether no Void platform is in front of this Worker. It then answers every path that isn't a
   * file, so the shell and the 404 page get the same headers and answer the same requests as on
   * every other target. The build works out which paths need it before their file.
   */
  native?: boolean;
};

export type AssetRoutingPolicy = {
  assetConfig: AssetConfig;
  workerSpaFallback: boolean;
};

function isApiRoutePattern(pattern: string): boolean {
  return pattern === '/api' || pattern.startsWith('/api/');
}

export function hasDocumentRoutes(routes: Array<Pick<RouteDefinition, 'pattern'>>): boolean {
  return routes.some((route) => !isApiRoutePattern(route.pattern));
}

export function hasApiRoutes(routes: Array<Pick<RouteDefinition, 'pattern'>>): boolean {
  return routes.some((route) => isApiRoutePattern(route.pattern));
}

/**
 * Returns true when browser document navigations must reach the worker before
 * a static asset fallback can serve HTML.
 */
export function workerOwnsHtmlRouting(inputs: AssetRoutingInputs): boolean {
  return (
    inputs.isSsr ||
    inputs.hasPages ||
    inputs.hasDocumentRoutes ||
    inputs.hasMiddleware ||
    inputs.hasWebSockets === true ||
    inputs.liveEnabled === true
  );
}

export function resolveAssetConfig(inputs: AssetRoutingInputs): AssetConfig {
  return resolveAssetRoutingPolicy(inputs).assetConfig;
}

// Void's reserved internal namespace (`/__void/ready`, `/__void/migrate/*`,
// etc.). These must reach the worker before CF Static Assets can serve the SPA
// shell — otherwise `not_found_handling: 'single-page-application'` returns
// index.html for GET /__void/migrate/capabilities and migration capability
// negotiation fails at deploy time. The worker-first (`/**`) branch already
// covers it; both SPA-fallback branches must list it explicitly, since a SPA
// can advertise migrations without API/auth routes (e.g. a cron/queue-only app
// with D1 migrations still emits manifest.migrations).
export const VOID_INTERNAL_WORKER_FIRST: ReadonlyArray<string> = ['/__void', '/__void/*'];

export function resolveAssetRoutingPolicy(inputs: AssetRoutingInputs): AssetRoutingPolicy {
  if (inputs.native || workerOwnsHtmlRouting(inputs)) {
    return {
      // The build replaces the list with the paths that need the app before their file.
      assetConfig: { not_found_handling: 'none', run_worker_first: ['/**'] },
      workerSpaFallback:
        inputs.notFound === 'single-page-application' ||
        (inputs.notFound === undefined && !inputs.isSsr && !inputs.hasPages),
    };
  }
  // A platform answers a missing path of such an app itself, without starting it.
  const hasApi = inputs.hasApiRoutes === true || inputs.authEnabled === true;
  return {
    assetConfig: {
      not_found_handling: inputs.notFound ?? 'single-page-application',
      run_worker_first: [...(hasApi ? ['/api', '/api/*'] : []), ...VOID_INTERNAL_WORKER_FIRST],
    },
    workerSpaFallback: false,
  };
}
