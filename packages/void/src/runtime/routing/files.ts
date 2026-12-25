import {
  decodeFilePath,
  findDeployFile,
  FINGERPRINTED_CACHE_CONTROL,
  isInFolder,
  matchPattern,
  matchSegmentPattern,
  PUBLIC_FILE_CACHE_CONTROL,
} from '@void/edge';
import type { DeployFileList, DeployFileMatch, FilePolicy } from '@void/edge';
import type { Context, MiddlewareHandler } from 'hono';
import { getPath } from 'hono/utils/url';
import type { AssetBinding } from '../env/bindings.ts';
import type { RoutingContext, RoutingRule, RoutingRuntime } from './index.ts';
import { FILE_IN_VITE, isPageResource } from './page-resource.ts';
import { markStaticAsset } from './static-asset-marker.ts';
import { fetchStaticAsset } from './worker.ts';
import type { RuntimeEnvironment } from './worker.ts';

/** What the build tells the app about its files. `void-files.js` in the server output holds it. */
export type AppFileList = DeployFileList &
  Readonly<{
    /**
     * The folder that holds the client build's scripts, with the patterns of the routes and pages
     * inside it. A Worker's list leaves out the fingerprinted files there, which can be many.
     */
    buildFolder?: Readonly<{ path: string; patterns: ReadonlyArray<string> }>;
    /**
     * Files that only the app asks for, on servers that read the client folder themselves: HTML
     * whose page answers, such as a prerendered `404.html`, and the build's manifest.
     */
    internal?: ReadonlyArray<string>;
    /** The `404.html` files, when the app answers a missing path with the nearest one. */
    notFoundPages?: ReadonlyArray<string>;
    /** Files in that folder that a deploy leaves out. */
    ignored?: ReadonlyArray<string>;
  }>;

/** Requests for a file of the build that doesn't exist, which no page and no other file answers. */
export const missingFiles: WeakSet<Request> = new WeakSet();

const FINGERPRINTED_POLICY: FilePolicy = [['cache-control', FINGERPRINTED_CACHE_CONTROL]];
const REWRITTEN_POLICY: FilePolicy = [['cache-control', PUBLIC_FILE_CACHE_CONTROL]];

/** Whether a middleware's `paths` cover a path, however the request spells the characters in it. */
export function middlewarePathMatcher(patterns: ReadonlyArray<string>): (path: string) => boolean {
  const matchers = patterns.map((pattern) => {
    if (pattern === '/**') {
      return () => true;
    }
    if (pattern.endsWith('/**')) {
      const prefix = pattern.slice(0, -3);
      const depth = prefix.split('/').length;
      return (path: string) => matchSegmentPattern(prefix, path.split('/', depth).join('/'));
    }
    return (path: string) => matchSegmentPattern(pattern, path);
  });
  return (path) =>
    [path, decodeFilePath(path)].some((spelling) => matchers.some((match) => match(spelling)));
}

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

export type AppFiles = Readonly<{
  /** Whether a file, or a missing file of the build, answers this request before any route or page. */
  answers: (request: Request) => boolean;
  /**
   * Whether a path is for a file in the build's folder, whether or not it exists. Only a route or
   * page that is itself in the folder answers there, so not one that matches every path.
   */
  isBuildFile: (pathname: string) => boolean;
  /** The policy of the listed file that a path leads to, also when it redirects there. */
  policy: (pathname: string) => FilePolicy | undefined;
  /** Runs after `middleware/` and before every route and page. */
  handler: (routing: RoutingRuntime) => MiddlewareHandler;
}>;

const readsFile = ({ method }: Request): boolean => method === 'GET' || method === 'HEAD';

/**
 * Decides which requests are for files, from the build's list alone. In dev the list has the names
 * in `public/`, and a page can also load the app's own modules, which only Vite knows.
 */
export function createAppFiles(
  list: AppFileList,
  options: {
    dev?: boolean;
    /** The app sets Cloudflare's `html_handling`, so only the binding knows where HTML answers. */
    htmlHandling?: boolean;
  } = {},
): AppFiles {
  const { buildFolder } = list;
  const isBuildFile = (pathname: string): boolean => {
    const path = decodeFilePath(pathname);
    // A page's URL can have one more slash, which it answers or redirects.
    const page = path.replace(/\/$/, '');
    return (
      buildFolder !== undefined &&
      isInFolder(path, buildFolder.path) &&
      !buildFolder.patterns.some((pattern) =>
        [page, `${page}/`].some((spelling) => matchSegmentPattern(pattern, spelling)),
      )
    );
  };
  const fileName = (match: DeployFileMatch): string | undefined => {
    const own = 'redirect' in match ? findDeployFile(list.files, match.redirect) : match;
    return own && 'name' in own ? own.name : undefined;
  };
  const policy = (pathname: string): FilePolicy | undefined => {
    const match = findDeployFile(list.files, pathname);
    const name = match && fileName(match);
    return name === undefined ? undefined : list.policies[list.files[name]];
  };
  const answers = (request: Request): boolean => {
    const { pathname } = new URL(request.url);
    return (
      !request.headers.has('upgrade') &&
      (policy(pathname) !== undefined ||
        isBuildFile(pathname) ||
        (options.dev === true && isPageResource(request)))
    );
  };
  return {
    answers,
    isBuildFile,
    policy,
    handler: (routing) => async (c, next) => {
      const request = c.req.raw;
      const { pathname } = new URL(request.url);
      const assets = (c.env as RuntimeEnvironment | undefined)?.ASSETS;
      const built = isBuildFile(pathname) && !request.headers.has('upgrade');
      if (!assets || !(built || answers(request))) {
        return next();
      }
      const match = findDeployFile(list.files, pathname);
      if (match && !readsFile(request)) {
        // As Cloudflare answers before it starts the app.
        return c.body(null, 405);
      }
      const redirects = match && 'redirect' in match && !servesHtmlFile(c, routing);
      if (options.dev && redirects && !options.htmlHandling) {
        return c.redirect(match.redirect + new URL(request.url).search, 307);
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
        if (!sendsFile(response)) {
          return new Response(response.body, response);
        }
        const original = (c as RoutingContext).originalUrl?.()?.pathname;
        const rewritten = original !== undefined && original !== pathname;
        // Only the file's own name has the fingerprint, not the URL it was rewritten from.
        const own = rewritten ? REWRITTEN_POLICY : (policy(pathname) ?? FINGERPRINTED_POLICY);
        const file = withFilePolicy(response, options.dev ? [] : own);
        const type = file.headers.get('content-type');
        if (type && /^text\/[^;]+$/.test(type)) {
          // Vite leaves it out, and every deploy adds it.
          file.headers.set('Content-Type', `${type}; charset=utf-8`);
        }
        return markStaticAsset(c, file);
      }
      await response.body?.cancel();
      if (!built) {
        return next();
      }
      missingFiles.add(request);
      return routing.markMiss(c, c.text('Not Found', 404, { 'Cache-Control': 'no-store' }));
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
    /** Every path that `middleware/` covers. Null when a file there has no `paths`. */
    middlewarePaths: Array<string> | null;
    rules?: Array<Pick<RoutingRule, 'source'>>;
  },
): (request: Request, assets: AssetBinding) => Promise<Response | null> {
  const { middlewarePaths, rules = [] } = options;
  const runsMiddleware = middlewarePaths ? middlewarePathMatcher(middlewarePaths) : () => true;
  return async (request, assets) => {
    const { pathname } = new URL(request.url);
    const policy = files.answers(request) ? files.policy(pathname) : undefined;
    if (
      policy === undefined ||
      runsMiddleware(getPath(request)) ||
      rules.some((rule) => matchPattern(rule.source, pathname))
    ) {
      return null;
    }
    const response = await assets.fetch(fileRequest(request, 'manual'));
    if (sendsFile(response)) {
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

/**
 * Cloudflare redirects `/index.html` to `/` and `/about.html` to `/about`. A rule that names such a
 * file gets the file instead, so the visitor's URL stays. Other rewrites keep the redirect, so that
 * middleware for `/about` decides about a file that the visitor picked.
 */
function servesHtmlFile(c: Context, routing: RoutingRuntime): boolean {
  return c.req.path.endsWith('.html') && routing.isNamedByRule(c);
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
      name !== undefined || servesHtmlFile(c, routing) ? 'follow' : 'manual',
      name,
    ),
  );
}
