import {
  anyMiddlewareMatcher,
  decodeFilePath,
  findDeployFile,
  FINGERPRINTED_CACHE_CONTROL,
  hasFilePath,
  isInFolder,
  leavesOutFolder,
  matchPattern,
  matchSegmentPattern,
  PUBLIC_FILE_CACHE_CONTROL,
} from '@void/edge';
import type {
  AssetConfig,
  DeployFileList,
  DeployFileMatch,
  FilePolicy,
  MiddlewarePathList,
} from '@void/edge';
import type { Context, MiddlewareHandler } from 'hono';
import type { StatusCode } from 'hono/utils/http-status';
import { getPath } from 'hono/utils/url';
import type { AssetBinding } from '../env/bindings.ts';
import { executeComposedHandler, getHandlerComposition } from '../handler/composition.ts';
import type { CloudContext } from '../handler/index.ts';
import type { RoutingContext, RoutingRule, RoutingRuntime } from './index.ts';
import { FILE_IN_VITE, isModuleImport, isPageResource } from './page-resource.ts';
import { markServedFile, markStaticAsset } from './static-asset-marker.ts';
import { fetchStaticAsset, isWebSocketUpgrade } from './worker.ts';
import type { RuntimeEnvironment } from './worker.ts';

/** What the build tells the app about its files. `void-files.js` in the server output holds it. */
export type AppFileList = DeployFileList &
  Readonly<{
    /**
     * The folder that holds the client build's scripts, with the patterns of the routes and pages
     * inside it. A Worker's list leaves out the fingerprinted files there, which can be many.
     */
    buildFolder?: Readonly<{ path: string; patterns: ReadonlyArray<string> }>;
    /** Cloudflare's `html_handling`, when the app sets it. */
    htmlHandling?: AssetConfig['html_handling'];
    /**
     * Files that a route or page with a parameter matches too, and whose own middleware runs before
     * the file is sent.
     */
    routed?: ReadonlyArray<string>;
    /**
     * Files that only the app asks for, on servers that read the client folder themselves: HTML
     * whose page answers, such as a prerendered `404.html`, and the build's manifest.
     */
    internal?: ReadonlyArray<string>;
    /** The `404.html` files, when the app answers a missing path with the nearest one. */
    notFoundPages?: ReadonlyArray<string>;
    /** Files in that folder that a deploy leaves out. */
    ignored?: ReadonlyArray<string>;
    /** File names in that folder that differ from the path, such as `/a%3Fb.html` for `/a?b.html`. */
    portableNames?: Readonly<Record<string, string>>;
  }>;

const FINGERPRINTED_POLICY: FilePolicy = [['cache-control', FINGERPRINTED_CACHE_CONTROL]];
const STABLE_URL_POLICY: FilePolicy = [['cache-control', PUBLIC_FILE_CACHE_CONTROL]];

/** Whether an answer is a file, and not a redirect to its own spelling or a failed range. */
const sendsFile = ({ status }: Response): boolean => [200, 206, 304].includes(status);

/** Adds a file's headers. */
function withFilePolicy(response: Response, policy: FilePolicy): Response {
  const file = new Response(response.body, response);
  for (const [name, value] of policy) {
    file.headers.set(name, value);
  }
  return file;
}

const ROUTED_FILE_KEY = '__voidRoutedFile';

/**
 * The answer with the file at this request's URL, when the route or page that matches it has
 * to run its own middleware first. It sends the file in place of what its handler would return.
 */
export function takeRoutedFile(c: Context): (() => Promise<Response>) | undefined {
  const answer = c.get(ROUTED_FILE_KEY) as (() => Promise<Response | undefined>) | undefined;
  c.set(ROUTED_FILE_KEY, undefined);
  return answer && (async () => (await answer()) ?? c.text('Not Found', 404));
}

/** Whether a route or page has to send the file at this request's URL. */
export const hasRoutedFile = (c: Context): boolean => c.get(ROUTED_FILE_KEY) !== undefined;

/** Sends a file through the middleware that `defineHandler()` gave the route or page at its URL. */
export function sendRoutedFile(
  c: Context,
  handler: unknown,
  sendFile: () => Promise<Response>,
): Promise<Response> {
  const middlewares = getHandlerComposition(handler)?.middlewares ?? [];
  return executeComposedHandler(c as CloudContext, middlewares, sendFile);
}

export type AppFiles = Readonly<{
  /** In dev, whether a page loads a file that only Vite knows, such as an image. */
  isPageResource: (request: Request) => boolean;
  /** Sends such a file, or runs the page that matches if Vite has none. Runs after the routes. */
  pageResources: (routing: RoutingRuntime) => MiddlewareHandler;
  /**
   * In dev, skips middleware for a module of Vite if its `paths` leave out the build's folder. A build
   * puts the modules there, so a sign-in check doesn't stop the scripts of the sign-in page.
   */
  exceptModules: (paths: MiddlewarePathList, middleware: MiddlewareHandler) => MiddlewareHandler;
  /** Whether a file, or a missing file of the build, answers this request before any route or page. */
  answers: (request: Request) => boolean;
  /**
   * Whether a path is for a file in the build's folder, whether or not it exists. Only a route or
   * page that is itself in the folder answers there, so not one that matches every path.
   */
  isBuildFile: (pathname: string) => boolean;
  /** Whether middleware of a route or page has to run before the file at this path is sent. */
  isRouted: (pathname: string) => boolean;
  /** The policy of the listed file that a path leads to, also when it redirects there. */
  policy: (pathname: string) => FilePolicy | undefined;
  /** Runs after `middleware/` and before every route and page. */
  handler: (routing: RoutingRuntime) => MiddlewareHandler;
}>;

const assetsOf = (c: Context): AssetBinding | undefined =>
  (c.env as RuntimeEnvironment | undefined)?.ASSETS;

const readsFile = ({ method }: Request): boolean => method === 'GET' || method === 'HEAD';

/**
 * Decides which requests are for files, from the build's list alone. In dev the list has the names
 * in `public/`, and a page can also load the app's own modules, which only Vite knows.
 */
export function createAppFiles(list: AppFileList, options: { dev?: boolean } = {}): AppFiles {
  const { buildFolder, htmlHandling } = list;
  const routed = new Set(list.routed);
  const find = (pathname: string) => findDeployFile(list.files, pathname, htmlHandling);
  const isBuildFile = (pathname: string): boolean => {
    const path = decodeFilePath(pathname);
    return (
      buildFolder !== undefined &&
      isInFolder(path, buildFolder.path) &&
      !buildFolder.patterns.some((pattern) => matchSegmentPattern(pattern, path))
    );
  };
  const fileName = (match: DeployFileMatch): string | undefined => {
    const own = 'redirect' in match ? find(match.redirect) : match;
    return own && 'name' in own ? own.name : undefined;
  };
  const nameOf = (pathname: string): string | undefined => {
    const match = find(pathname);
    return match && fileName(match);
  };
  const policy = (pathname: string): FilePolicy | undefined => {
    const name = nameOf(pathname);
    return name === undefined ? undefined : list.policies[list.files[name]];
  };
  const isRouted = (pathname: string): boolean => {
    const name = nameOf(pathname);
    return name !== undefined && routed.has(name);
  };
  const answers = (request: Request): boolean => {
    const { pathname } = new URL(request.url);
    return (
      !isWebSocketUpgrade(request) &&
      (policy(pathname) !== undefined ||
        isBuildFile(pathname) ||
        (options.dev === true && isModuleImport(request)))
    );
  };
  /** The file's answer, or undefined when the app has to answer after all. */
  const answerFile = async (
    c: Context,
    routing: RoutingRuntime,
    assets: AssetBinding,
  ): Promise<Response | undefined> => {
    const request = c.req.raw;
    const { pathname, search } = new URL(request.url);
    const match = find(pathname);
    if (options.dev && match && 'redirect' in match && !routing.sendsNamedFile(c)) {
      return c.redirect(match.redirect + search, 307);
    }
    // Vite only knows a file by its name on disk.
    const name = options.dev && match ? fileName(match) : undefined;
    const response = await fetchRequestedFile(assets, c, routing, name);
    if (response.statusText === FILE_IN_VITE) {
      return response;
    }
    // The binding of an SPA answers a missing path with its shell, and HTML is always listed.
    const shell = !match && response.headers.get('content-type')?.startsWith('text/html');
    if (response.status !== 404 && !shell) {
      // From the context, so headers that middleware set before `next()` stay.
      const { body, status } = response;
      const headers = new Headers(response.headers);
      // From a header rule, which the app applies after middleware.
      headers.delete('Set-Cookie');
      const answer = c.newResponse(body, { status: status as StatusCode, headers });
      if (!sendsFile(response)) {
        return answer;
      }
      const asked = (c as RoutingContext).originalUrl?.()?.pathname ?? pathname;
      // The next deploy can have another file at a URL without the fingerprint.
      const own = hasFilePath(asked, decodeFilePath(pathname))
        ? (policy(pathname) ?? FINGERPRINTED_POLICY)
        : STABLE_URL_POLICY;
      const file = withFilePolicy(
        answer,
        options.dev ? [] : own.filter(([header]) => header !== 'set-cookie'),
      );
      const type = file.headers.get('content-type');
      if (type && /^text\/[^;]+$/.test(type)) {
        // Vite leaves it out, and every deploy adds it.
        file.headers.set('Content-Type', `${type}; charset=utf-8`);
      }
      const path = match && 'redirect' in match ? match.redirect : pathname;
      return markStaticAsset(c, file, response, path);
    }
    await response.body?.cancel();
    if (!isBuildFile(pathname)) {
      return undefined;
    }
    return routing.markMissingFile(c, c.text('Not Found', 404, { 'Cache-Control': 'no-store' }));
  };
  /** Asks Vite, so that middleware runs if a route or a public file answers. */
  const isInVite = async (c: Context): Promise<boolean> => {
    const { url, headers } = c.req.raw;
    const assets = assetsOf(c);
    if (!assets || !isModuleImport(c.req.raw) || policy(new URL(url).pathname)) {
      return false;
    }
    const response = await fetchStaticAsset(assets, new Request(url, { method: 'HEAD', headers }));
    return (
      response.statusText === FILE_IN_VITE ||
      (response.ok && !response.headers.get('content-type')?.startsWith('text/html'))
    );
  };
  return {
    answers,
    isPageResource: (request) => options.dev === true && isPageResource(request),
    pageResources: (routing) => async (c, next) => {
      const assets = assetsOf(c);
      // The page sends a routed file itself, after its own middleware.
      if (!assets || hasRoutedFile(c) || !isPageResource(c.req.raw)) {
        return next();
      }
      return (await answerFile(c, routing, assets)) ?? next();
    },
    exceptModules: (paths, middleware) =>
      buildFolder && paths.includes('/**') && leavesOutFolder(paths, buildFolder.path)
        ? async (c, next) => ((await isInVite(c)) ? next() : middleware(c, next))
        : middleware,
    isBuildFile,
    isRouted,
    policy,
    handler: (routing) => async (c, next) => {
      const request = c.req.raw;
      const { pathname } = new URL(request.url);
      const assets = assetsOf(c);
      const built = isBuildFile(pathname) && !isWebSocketUpgrade(request);
      if (!assets || !(built || answers(request))) {
        return next();
      }
      const match = find(pathname);
      if (match && !readsFile(request)) {
        // As Cloudflare answers before it starts the app.
        return c.body(null, 405);
      }
      if (isRouted(pathname) && match && 'redirect' in match && pathname.includes('//')) {
        // No route matches such a URL, so no check runs. A redirect would say that the file exists.
        return next();
      }
      if (isRouted(pathname)) {
        c.set(ROUTED_FILE_KEY, () => answerFile(c, routing, assets));
        return next();
      }
      return (await answerFile(c, routing, assets)) ?? next();
    },
  };
}

/**
 * Answers a listed file without the app, on servers with no layer in front of it. Null when the app
 * has to see the request first: middleware or a routing rule covers its path.
 */
export function createFileServer(
  files: AppFiles,
  options: {
    /** The `paths` of each file in `middleware/`. */
    middleware: ReadonlyArray<MiddlewarePathList>;
    rules?: Array<Pick<RoutingRule, 'source'>>;
  },
): (request: Request, assets: AssetBinding) => Promise<Response | null> {
  const { middleware, rules = [] } = options;
  const runsMiddleware = anyMiddlewareMatcher(middleware);
  return async (request, assets) => {
    const { pathname } = new URL(request.url);
    const policy = files.answers(request) ? files.policy(pathname) : undefined;
    if (
      policy === undefined ||
      files.isRouted(pathname) ||
      runsMiddleware(getPath(request)) ||
      rules.some((rule) => matchPattern(rule.source, pathname))
    ) {
      return null;
    }
    const response = await assets.fetch(fileRequest(request, 'manual'));
    if (sendsFile(response)) {
      markServedFile(request, response);
      return withFilePolicy(response, policy);
    }
    // The app gives a redirect or a refusal the headers that rules set for its path.
    await response.body?.cancel();
    return null;
  };
}

/** Asks for a file without the request's body, which none reads. A server's own request may be a wrapper. */
function fileRequest(
  { url, method, headers }: Request,
  redirect: RequestRedirect,
  name?: string,
): Request {
  const target = new URL(url);
  if (name !== undefined) {
    target.pathname = name.replaceAll('%', '%25');
  }
  return new Request(target, { method, headers, redirect });
}

/** Asks the binding for the file at the request's path, or for one by its `name` on disk. */
export function fetchRequestedFile(
  assets: AssetBinding,
  c: Context,
  routing: RoutingRuntime,
  name?: string,
): Promise<Response> {
  return fetchStaticAsset(
    assets,
    fileRequest(
      c.req.raw,
      // Cloudflare redirects `/about.html` to `/about`.
      name !== undefined || routing.sendsNamedFile(c) ? 'follow' : 'manual',
      name,
    ),
  );
}
