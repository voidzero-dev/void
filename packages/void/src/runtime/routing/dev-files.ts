import { leavesOutFolder } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import type { Context, MiddlewareHandler } from 'hono';
import type { AssetBinding } from '../env/bindings.ts';
import { createAppFiles, hasFile, hasRoutedFile } from './files.ts';
import type { AppFileList, AppFiles } from './files.ts';
import type { RoutingRuntime } from './index.ts';
import { isModuleImport, isPageResource } from './page-resource.ts';
import { fetchStaticAsset, isWebSocketUpgrade } from './worker.ts';
import type { RuntimeEnvironment } from './worker.ts';

/** The app's files in dev, where a page also loads modules, which only Vite knows. */
export type DevAppFiles = AppFiles &
  Readonly<{
    /** Sends a file that a page loads if neither the list nor a route has it. Runs before every page. */
    pageResources: (routing: RoutingRuntime) => MiddlewareHandler;
    /**
     * Skips middleware for a module of Vite if its `paths` leave out the build's folder. A build puts
     * the modules there, so a sign-in check doesn't stop the scripts of the sign-in page.
     */
    exceptModules: (paths: MiddlewarePathList, middleware: MiddlewareHandler) => MiddlewareHandler;
  }>;

async function isInVite({ url, headers: sent }: Request, assets: AssetBinding): Promise<boolean> {
  // Whether Vite has the file doesn't depend on what the browser already has of it.
  const headers = new Headers(sent);
  for (const name of ['If-None-Match', 'If-Modified-Since', 'Range']) {
    headers.delete(name);
  }
  const request = new Request(url, { method: 'HEAD', headers, redirect: 'manual' });
  return hasFile(await fetchStaticAsset(assets, request), false);
}

/** Only the dev entry imports this, so a build has none of it. */
export function createDevAppFiles(list: AppFileList): DevAppFiles {
  const files = createAppFiles(list, { isModuleImport });
  const asked = new WeakMap<Request, Promise<boolean>>();
  const vite: NonNullable<AppFiles['vite']> = {
    mayHave: (request) => {
      const { pathname } = new URL(request.url);
      return (
        (isModuleImport(request) || isPageResource(request)) &&
        !isWebSocketUpgrade(request) &&
        !files.policy(pathname) &&
        !files.isBuildFile(pathname)
      );
    },
    has: (request, assets) => {
      // The page's route and every middleware file with such `paths` need to know.
      const answer = asked.get(request) ?? isInVite(request, assets);
      asked.set(request, answer);
      return answer;
    },
  };
  /** Not for a route or a public file that answers, so that middleware runs. */
  const isModule = async (c: Context): Promise<boolean> => {
    const assets = (c.env as RuntimeEnvironment | undefined)?.ASSETS;
    const request = c.req.raw;
    return (
      assets !== undefined &&
      isModuleImport(request) &&
      vite.mayHave(request) &&
      (await vite.has(request, assets))
    );
  };
  return {
    ...files,
    vite,
    pageResources: (routing) => async (c, next) => {
      // The page sends a routed file itself, after its own middleware. A module was sent before the
      // routes.
      if (hasRoutedFile(c) || isModuleImport(c.req.raw) || !isPageResource(c.req.raw)) {
        return next();
      }
      return (await files.fetchFile(c, routing)) ?? next();
    },
    exceptModules: (paths, middleware) =>
      list.buildFolder && paths.includes('/**') && leavesOutFolder(paths, list.buildFolder.path)
        ? async (c, next) => ((await isModule(c)) ? next() : middleware(c, next))
        : middleware,
  };
}
