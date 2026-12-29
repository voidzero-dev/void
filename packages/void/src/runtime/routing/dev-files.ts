import { leavesOutFolder } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import type { Context, MiddlewareHandler } from 'hono';
import type { matchedRoutes as honoMatchedRoutes } from 'hono/route';
import { createAppFiles, hasFile, hasRoutedFile } from './files.ts';
import type { AppFileList, AppFiles } from './files.ts';
import type { RoutingRuntime } from './index.ts';
import { isModuleImport, isPageResource } from './page-resource.ts';
import { isAnsweredByPage } from './pages.ts';
import type { RuntimeEnvironment } from './worker.ts';
import { fetchStaticAsset } from './worker.ts';

/** The app's files in dev, where a page also loads modules, which only Vite knows. */
export type DevAppFiles = AppFiles &
  Readonly<{
    /** Decides about a file that a page loads if neither the list nor a route has it. */
    pageResources: (
      routing: RoutingRuntime,
      matchedRoutes: typeof honoMatchedRoutes,
    ) => MiddlewareHandler;
    /**
     * Skips middleware for a module of Vite if its `paths` leave out the build's folder. A build puts
     * the modules there, so a sign-in check doesn't stop the scripts of the sign-in page.
     */
    exceptModules: (paths: MiddlewarePathList, middleware: MiddlewareHandler) => MiddlewareHandler;
  }>;

/** Only the dev entry imports this, so a build has none of it. */
export function createDevAppFiles(list: AppFileList): DevAppFiles {
  const files = createAppFiles(list, { isModuleImport, isPageResource });
  /** Asks Vite, so that middleware runs if a route or a public file answers. */
  const isInVite = async (c: Context): Promise<boolean> => {
    const { url } = c.req.raw;
    const assets = (c.env as RuntimeEnvironment | undefined)?.ASSETS;
    if (!assets || !isModuleImport(c.req.raw) || files.policy(new URL(url).pathname)) {
      return false;
    }
    // Whether Vite has the module doesn't depend on what the browser already has of it.
    const headers = new Headers(c.req.raw.headers);
    for (const name of ['If-None-Match', 'If-Modified-Since', 'Range']) {
      headers.delete(name);
    }
    return hasFile(
      await fetchStaticAsset(assets, new Request(url, { method: 'HEAD', headers })),
      false,
    );
  };
  return {
    ...files,
    pageResources: (routing, matchedRoutes) => async (c, next) => {
      // The page sends a routed file itself, after its own middleware.
      if (hasRoutedFile(c)) {
        return next();
      }
      if (isModuleImport(c.req.raw)) {
        // `c.isPageRequest()` said that no page answers, before anything asked Vite.
        return isAnsweredByPage(matchedRoutes, c) ? c.notFound() : next();
      }
      return (isPageResource(c.req.raw) && (await files.fetchFile(c, routing))) || next();
    },
    exceptModules: (paths, middleware) =>
      list.buildFolder && paths.includes('/**') && leavesOutFolder(paths, list.buildFolder.path)
        ? async (c, next) => ((await isInVite(c)) ? next() : middleware(c, next))
        : middleware,
  };
}
