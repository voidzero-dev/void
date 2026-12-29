import { middlewarePathMatcher } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import type { MiddlewareHandler } from 'hono';
import { isViteModule } from './void-header-boundary.ts';

/**
 * Whether the `paths` of a middleware file name a path, such as `/src/**`, and don't just cover it with
 * `/**`. Such middleware runs for Vite's modules too.
 */
export const namedPathMatcher = (paths: MiddlewarePathList): ((path: string) => boolean) =>
  middlewarePathMatcher(paths.filter((entry) => entry !== '/**'));

/** Leaves out middleware for Vite's modules, except for one that its `paths` name. */
export function exceptViteModules(
  handler: MiddlewareHandler,
  paths: MiddlewarePathList = [],
): MiddlewareHandler {
  const isNamed = namedPathMatcher(paths);
  return (c, next) => (isViteModule(c.req.raw) && !isNamed(c.req.path) ? next() : handler(c, next));
}
