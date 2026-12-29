import { middlewarePathMatcher } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import type { Context } from 'hono';
import type { RoutingContext } from './index.ts';
import { hasRuntimeCredential } from './void-header-boundary.ts';

/**
 * Whether the dev server sent this request for one of Vite's modules, so that Vite answers it once the
 * app's middleware has run. A rewrite asks for something else.
 */
export const isViteModule = (c: Context): boolean =>
  hasRuntimeCredential('vite-module') && (c as RoutingContext).isRewritten?.() !== true;

/**
 * Whether the `paths` of a middleware file name a path, such as `/src/**`, and don't just cover it with
 * `/**`. Such middleware runs for Vite's modules too.
 */
export const namedPathMatcher = (paths: MiddlewarePathList): ((path: string) => boolean) =>
  middlewarePathMatcher(paths.filter((entry) => entry !== '/**'));
