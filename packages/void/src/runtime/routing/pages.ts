import { Context } from 'hono';
import type { MiddlewareHandler, Next } from 'hono';
import type { matchedRoutes as honoMatchedRoutes } from 'hono/route';
import {
  PRESERVED_QUERY_HEADER,
  markActionKey,
  searchWithoutPreservedQuery,
} from '../../pages/action-key.ts';
import { requestNonce } from '../../pages/nonce.ts';
import {
  handlesPageLoaderNotFound,
  ownsLoaderNotFoundBoundary,
} from '../../pages/not-found-context.ts';
import { handlePageGet, handlePageMutation, recoverPageFailure } from '../../pages/protocol.ts';
import { installPageRequestKind, isPageDataRequest } from '../../pages/request-kind.ts';
import { decodePagePath } from '../../pages/url.ts';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import type { AssetBinding } from '../env/bindings.ts';
import type { ClientAssetTags } from './assets.ts';
import { markPageResponse } from './cache-policy-source.ts';
import type { ErrorRenderer } from './errors.ts';
import type { RoutingContext, RoutingRule, RoutingRuntime } from './index.ts';
import { markStaticAsset } from './static-asset-marker.ts';
import { applyAssetCachePolicy, createAssetCachePolicy, fetchStaticAsset } from './worker.ts';
import type { RuntimeEnvironment } from './worker.ts';

type PageGetArguments = Parameters<typeof handlePageGet>;
type PageModule = {
  loader?: PageGetArguments[0];
  head?: PageGetArguments[1];
  action?: Parameters<typeof handlePageMutation>[0];
  actions?: Record<string, Parameters<typeof handlePageMutation>[0]>;
  /** The page publishes its loader's validated query to the browser. */
  exposeQuery?: boolean;
  query?: StandardSchemaV1;
};
export type PageRouteOptions = {
  load?: () => Promise<PageModule>;
  head?: PageGetArguments[1];
  componentId: string;
  render: PageGetArguments[4];
  assets: PageGetArguments[5];
  headConfig: PageGetArguments[6] | null;
  renderOptions: PageGetArguments[7];
  middlewareBoundaries?: NonNullable<PageGetArguments[7]>['boundaries'];
  /** Loads the `.server` companion of a boundary component, by plan id. */
  boundaryHeads?: NonNullable<NonNullable<PageGetArguments[7]>['boundaries']>['loadHeads'];
  namedActions?: boolean;
  trailingSlash?: boolean;
  catchAllParam?: string;
  /** Set on a page that matches through a parameter, which can also match the build's files. */
  buildFiles?: BuildFileUrls;
};

/** Which URLs belong to the build's files, and not to a page with a parameter. */
type BuildFileUrls = {
  /** The assets folder, as `/assets/`. Unset for a page inside it. */
  assetsPath?: string;
  /** The dev server, where Vite serves the app's modules under their own paths. */
  dev: boolean;
};
/** Render options with the boundary head loaders, which the JSON-serialized options cannot carry. */
function withBoundaryHeads(
  options: PageRouteOptions,
  boundaries = options.renderOptions?.boundaries,
): PageGetArguments[7] {
  return {
    ...options.renderOptions,
    ...(boundaries && {
      boundaries: options.boundaryHeads
        ? { ...boundaries, loadHeads: options.boundaryHeads }
        : boundaries,
    }),
  };
}
/**
 * Whether a page route hands the request to the Pages fallback instead of
 * rendering: with `trailingSlash`, only a URL that ends in a slash renders the
 * page. A catch-all route also matches the URL without one, which the fallback
 * then redirects. A URL of the build's files is never the page's.
 */
function passesToFallback(c: Context, options: PageRouteOptions): boolean {
  return (
    (options.trailingSlash === true && !c.req.path.endsWith('/')) ||
    isBuildFileRequest(c, options.buildFiles)
  );
}

function isBuildFileRequest(c: Context, urls: BuildFileUrls | undefined): boolean {
  if (!urls || !isFilePath(c.req.path)) {
    return false;
  }
  if (urls.assetsPath && c.req.path.startsWith(urls.assetsPath)) {
    return true;
  }
  // In dev, a module, style or image that a page loads. The browser names the kind, except on
  // plain HTTP to another host, where only the referring page tells it from a direct request.
  const kind = c.req.header('Sec-Fetch-Dest');
  return (
    urls.dev &&
    (c.req.method === 'GET' || c.req.method === 'HEAD') &&
    (kind ? kind !== 'empty' : c.req.header('Referer') !== undefined) &&
    !c.req.header('Accept')?.includes('text/html') &&
    !isPageDataRequest(c)
  );
}

/** Whether to leave a build file's URL to the file. In dev, the page answers when there is none. */
async function leavesToFile(c: Context, urls: BuildFileUrls): Promise<boolean> {
  const { ASSETS: assets } = c.env as {
    ASSETS?: AssetBinding & { isViteFile?: (request: Request) => Promise<boolean> };
  };
  if (!urls.dev || !assets || (urls.assetsPath && c.req.path.startsWith(urls.assetsPath))) {
    return true;
  }
  const response = await assets.fetch(c.req.raw);
  await response.body?.cancel();
  // On Node, Vite serves the project's files after the app. A Cloudflare binding has a stub for any name.
  const isViteFile = Object.hasOwn(assets, 'isViteFile') ? assets.isViteFile : undefined;
  return response.status !== 404 || (await isViteFile?.(c.req.raw)) === true;
}

// Hono's trie matcher cannot match a named catch-all followed by a literal slash.
// Register that route without the slash, then enforce the public URL and exclude
// the final separator from the parameter before invoking application code.
function preparePageRequest(c: Context, options: PageRouteOptions): boolean {
  markPageResponse(c);
  if (passesToFallback(c, options)) {
    return false;
  }
  if (options.trailingSlash && options.catchAllParam) {
    const params = c.req.param();
    params[options.catchAllParam] = params[options.catchAllParam].slice(0, -1);
    c.req.param = ((key?: string) => (key ? params[key] : { ...params })) as typeof c.req.param;
  }
  return true;
}
function actionNameOf(request: Request): string | undefined {
  // The copied page query is data for the action and loader, not an action selector.
  const search = searchWithoutPreservedQuery(
    new URL(request.url).search,
    request.headers.get(PRESERVED_QUERY_HEADER),
  );
  return new URLSearchParams(search).keys().next().value;
}
type MatchedRoutes = typeof honoMatchedRoutes;
type RouteHandler = ReturnType<MatchedRoutes>[number]['handler'];

const routeHandlers = new WeakMap<RouteHandler, true | ((c: Context) => boolean)>();
const namedActionHandlers = new WeakSet<RouteHandler>();
/** Handlers that render a page, page loaders and page actions, with their options. */
const pageHandlers = new WeakMap<RouteHandler, PageRouteOptions>();
const pageGetOptions = new WeakMap<RouteHandler, PageRouteOptions>();
/** Records a handler that answers a route, so the marker can tell it from middleware. */
export function markRouteHandler<T extends RouteHandler>(
  handler: T,
  matches?: (c: Context) => boolean,
): T {
  routeHandlers.set(handler, matches ?? true);
  return handler;
}

function isRouteHandler(handler: RouteHandler, c: Context): boolean {
  const matches = routeHandlers.get(handler);
  return matches === true || matches?.(c) === true;
}

/**
 * The route handler Hono runs for `c` from the matched handler at `from` on, by default after the
 * one it is running now, or `undefined` when only middleware and the not-found handler are left.
 * Read from Hono's own match, so it is the handler that answers unless middleware answers first.
 */
export function answeringRouteHandler(
  matchedRoutes: MatchedRoutes,
  c: Context,
  from: number = c.req.routeIndex + 1,
): RouteHandler | undefined {
  return matchedRoutes(c)
    .slice(from)
    .find((route) => isRouteHandler(route.handler, c))?.handler;
}

/** Hono catches middleware throws itself, before the page endpoint can run. */
export function createPageErrorHandler(
  matchedRoutes: MatchedRoutes,
  fallback: ErrorRenderer['onError'],
): ErrorRenderer['onError'] {
  const recovering = new WeakSet<Context>();
  return async (error, c) => {
    if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || recovering.has(c)) {
      return fallback(error, c);
    }
    // Use the first endpoint, not a broad Pages pattern that follows an API route.
    const routes = matchedRoutes(c);
    const endpointIndex = routes.findIndex((route) => isRouteHandler(route.handler, c));
    const options =
      endpointIndex < 0 ? undefined : pageGetOptions.get(routes[endpointIndex].handler);
    // The endpoint already tried its nearest boundary; do not retry it as a middleware failure.
    if (c.req.routeIndex >= endpointIndex) {
      return fallback(error, c);
    }
    if (!options || passesToFallback(c, options)) {
      return fallback(error, c);
    }
    recovering.add(c);
    const routeIndex = c.req.routeIndex;
    try {
      // Params are scoped to Hono's current route, which is still the failed middleware.
      c.req.routeIndex = endpointIndex;
      const response = await recoverPageFailure(
        error,
        c,
        options.render,
        options.assets,
        options.headConfig ?? undefined,
        withBoundaryHeads(options, options.middlewareBoundaries ?? { errors: [] }),
      );
      // oxlint-disable-next-line typescript/return-await -- Keep failures from the fallback outside boundary recovery and restore the route index immediately.
      return response ?? fallback(error, c);
    } catch (failure) {
      // oxlint-disable-next-line typescript/return-await -- Keep failures from the fallback outside boundary recovery and restore the route index immediately.
      return fallback(
        failure instanceof Error
          ? failure
          : new Error('Unable to render Pages error boundary', { cause: failure }),
        c,
      );
    } finally {
      c.req.routeIndex = routeIndex;
    }
  };
}
/**
 * Looks ahead to the route that will answer a request, before auth and user
 * middleware run, and answers from it:
 *
 * - `c.isPageRequest()`, and with it `c.isClientNavigation()` and
 *   `c.isPrefetch()`: whether a page's loader or action answers, or, when no
 *   route matches, the root not-found page. `notFoundPage` is the Pages
 *   fallback's routing in an app with one, so both decide alike.
 * - The action key, which it marks only when a page with named actions is the
 *   route that answers, not when a broad page pattern also matches, so a
 *   c.redirect() in later middleware leaves the key out too.
 *
 * `matchedRoutes` comes from 'hono/route' of the same Hono copy as the app: it
 * reads the request through a Symbol that each copy defines for itself.
 */
export function createPageRouteMarker(
  matchedRoutes: MatchedRoutes,
  options: { notFoundPage: false | PagesFallbackRouting },
): MiddlewareHandler {
  const { notFoundPage } = options;
  return async (c, next) => {
    // Routes after this one. Later middleware sits further along the matched routes.
    const from = c.req.routeIndex + 1;
    let answer: RouteHandler | null | undefined;
    // The route handler that answers, or null when the fallback does: no route
    // matched, or a page route passes the request on.
    const answering = (): RouteHandler | null => {
      if (answer === undefined) {
        const handler = answeringRouteHandler(matchedRoutes, c, from) ?? null;
        const pageOptions = handler && pageHandlers.get(handler);
        answer = pageOptions && passesToFallback(c, pageOptions) ? null : handler;
      }
      return answer;
    };
    let page: boolean | undefined;
    installPageRequestKind(c, () => {
      if (page === undefined) {
        const handler = answering();
        page = handler
          ? pageHandlers.has(handler)
          : notFoundPage !== false && answerUnmatched(c, notFoundPage, true) === 'page';
      }
      return page;
    });
    if (actionNameOf(c.req.raw)) {
      const handler = answering();
      if (handler && namedActionHandlers.has(handler)) {
        markActionKey(c.req.raw);
      }
    }
    await next();
  };
}
function exposedPageQuery(mod: PageModule) {
  const query = mod.query;
  const exposeQuery =
    mod.exposeQuery === true && typeof query?.['~standard']?.validate === 'function';
  return { exposeQuery, querySchema: exposeQuery ? query : undefined };
}

export function createPageGetHandler(
  options: PageRouteOptions,
): (c: Context, next?: Next) => Promise<Response> {
  const handler = markRouteHandler(async (context: Context, next?: Next) => {
    const { buildFiles } = options;
    const asksForFile = next !== undefined && isBuildFileRequest(context, buildFiles);
    if (asksForFile && buildFiles && (await leavesToFile(context, buildFiles))) {
      // Unlike `c.notFound()`, this leaves an ordinary miss, which a platform can recover.
      await next();
      return context.res;
    }
    // With `trailingSlash`, the fallback first redirects to the page's own URL.
    if (asksForFile && !options.trailingSlash) {
      markPageResponse(context);
    } else if (!preparePageRequest(context, options)) {
      return context.notFound();
    }
    let mod: PageModule;
    try {
      mod = options.load ? await options.load() : { head: options.head };
    } catch (error) {
      mod = {
        loader: () => {
          throw error;
        },
      };
    }
    try {
      return await handlePageGet(
        mod.loader,
        mod.head,
        context as PageGetArguments[2],
        options.componentId,
        options.render,
        options.assets,
        options.headConfig ?? undefined,
        { ...withBoundaryHeads(options), ...exposedPageQuery(mod) },
      );
    } catch (error) {
      const response = await recoverPageFailure(
        error,
        context,
        options.render,
        options.assets,
        options.headConfig ?? undefined,
        withBoundaryHeads(options),
      );
      if (response) {
        return response;
      }
      throw error;
    }
  });
  pageGetOptions.set(handler, options);
  pageHandlers.set(handler, options);
  return handler;
}

/** Build-only rendering bypasses application middleware and serializes no request data. */
export function createStaticNotFound(
  options: PageRouteOptions,
): (request: Request, env: Record<string, unknown>) => Promise<Response> {
  const handle = createPageGetHandler({
    ...options,
    renderOptions: { ...options.renderOptions, renderMode: 'server' },
    render: (page, assets, url, request) =>
      options.render(
        { ...page, documentOnly: true },
        { ...assets, body: '', preloads: '' },
        url,
        request,
      ),
  });
  return (request, env) => handle(new Context(new Request(new URL('/404', request.url)), { env }));
}
export function createPageMutationHandler(
  options: PageRouteOptions,
): (c: Context) => Promise<Response> {
  const mutationHandler = async (context: Context) => {
    if (!preparePageRequest(context, options)) {
      return context.notFound();
    }
    const mod = options.load ? await options.load() : {};
    const actionName = options.namedActions ? actionNameOf(context.req.raw) : undefined;
    // The name comes from the query string, so only own function properties
    // count; `?constructor` or `?valueOf` must not reach Object.prototype.
    const name = actionName || 'default';
    const named = mod.actions;
    const candidate = named && Object.hasOwn(named, name) ? named[name] : undefined;
    const handler = options.namedActions
      ? typeof candidate === 'function'
        ? candidate
        : undefined
      : mod.action;
    if (options.namedActions && !handler) {
      return new Response('Unknown action' + (actionName ? ': ' + actionName : ''), {
        status: 404,
      });
    }
    if (actionName) {
      markActionKey(context.req.raw);
    }
    return handlePageMutation(
      handler,
      mod.loader,
      mod.head,
      context as PageGetArguments[2],
      options.componentId,
      options.render,
      options.assets,
      options.headConfig ?? undefined,
      { ...withBoundaryHeads(options), ...exposedPageQuery(mod) },
    );
  };
  if (options.namedActions) {
    namedActionHandlers.add(mutationHandler);
  }
  pageHandlers.set(mutationHandler, options);
  return markRouteHandler(mutationHandler);
}

const isApiPath = (path: string) => path === '/api' || path.startsWith('/api/');
const isFilePath = (path: string) =>
  path.includes('/.') || path.slice(path.lastIndexOf('/') + 1).includes('.');

/** What the Pages fallback consults before it renders the not-found page. */
export type PagesFallbackRouting = {
  routing: RoutingRuntime;
  fallbackRules?: Array<RoutingRule>;
  trailingSlash?: boolean;
  buildFiles?: BuildFileUrls;
  /** Page patterns, which redirect to a trailing slash when `trailingSlash` is set. */
  pagePatterns?: Array<RegExp>;
};

/**
 * How the Pages fallback answers a request no route matched, in its order:
 *
 * - `not-found`: a plain 404 for an API path or a method other than GET or HEAD.
 * - `page-slash`: a redirect that adds the slash to a page URL, unless a static file there answers.
 * - `rule`: a fallback rule's rewrite or redirect.
 * - `file`: the custom 404 for a file path.
 * - `slash`: a redirect that adds or drops the trailing slash.
 * - `page`: the root not-found page.
 * - `custom`: the custom 404.
 *
 * A static file at the URL answers before every answer but `not-found`; only
 * the fallback can fetch it.
 */
type UnmatchedAnswer = 'not-found' | 'page-slash' | 'rule' | 'file' | 'slash' | 'page' | 'custom';

/**
 * The one list of the Pages fallback's answers. The fallback acts on it after
 * its static file check, and the page route marker reads it to tell whether
 * the not-found page answers. The two agree unless a handler calls
 * `c.notFound()` after the marker, which skips the fallback rules and the added slash.
 */
function answerUnmatched(
  c: Context,
  fallback: PagesFallbackRouting,
  notFoundPage: boolean,
  leavesFile = false,
): UnmatchedAnswer {
  const { method, path } = c.req;
  if (isApiPath(path) || (method !== 'GET' && method !== 'HEAD')) {
    return 'not-found';
  }
  // Dynamic page patterns also match real files, which must keep their URLs.
  if (
    fallback.trailingSlash &&
    !path.endsWith('/') &&
    !leavesFile &&
    fallback.pagePatterns?.some((pattern) => pattern.test(decodePagePath(`${path}/`)))
  ) {
    return 'page-slash';
  }
  if (fallback.fallbackRules && fallback.routing.answersWithFallback(c, fallback.fallbackRules)) {
    return 'rule';
  }
  if (isFilePath(path)) {
    return 'file';
  }
  // With `trailingSlash`, a page would have answered 'page-slash' above. The slash URL of a
  // route's own 404 is then only a miss, which a fallback rule could answer.
  const redirects = fallback.trailingSlash
    ? !path.endsWith('/') && !fallback.routing.isHandlerNotFound(c)
    : path.endsWith('/');
  if (path !== '/' && redirects) {
    return 'slash';
  }
  return notFoundPage && isPageDocumentRequest(c) ? 'page' : 'custom';
}

function isPageDocumentRequest(c: Context): boolean {
  const destination = c.req.header('Sec-Fetch-Dest');
  const accept = c.req.header('Accept');
  return (
    isPageDataRequest(c) ||
    ((!destination || destination === 'document' || destination === 'empty') &&
      (!accept || accept.includes('text/html') || accept.includes('*/*')))
  );
}

export async function renderDirectoryNotFound(
  c: Context,
  errors: ErrorRenderer,
  pageNotFound?: (c: Context) => Promise<Response>,
): Promise<Response> {
  const path = c.req.path;
  if (path === '/api' || path.startsWith('/api/') || !['GET', 'HEAD'].includes(c.req.method)) {
    return c.text('Not Found', 404);
  }
  const filePath = path.includes('/.') || path.slice(path.lastIndexOf('/') + 1).includes('.');
  if (pageNotFound && !filePath && isPageDocumentRequest(c)) {
    const response = await pageNotFound(c);
    if (response.status === 404) {
      return response;
    }
    return errors.createResponse(c.req.raw, 404, 'Not Found', undefined, requestNonce(c));
  }
  return errors.serveCustomPage(c, 404, 'Not Found');
}

async function cacheStaticAsset(
  c: Context,
  response: Response,
  cachePolicy: ReturnType<typeof createAssetCachePolicy>,
): Promise<Response> {
  const request = c.req.raw;
  const originalPathname = (c as RoutingContext).originalUrl?.()?.pathname;
  return markStaticAsset(
    c,
    originalPathname !== undefined && originalPathname !== new URL(request.url).pathname
      ? applyAssetCachePolicy(request, response)
      : await cachePolicy(request, c.env as RuntimeEnvironment, response),
  );
}

/**
 * Cloudflare redirects `/index.html` to `/` and `/about.html` to `/about`. A rule that names such a
 * file gets the file instead, so the visitor's URL stays. Other rewrites keep the redirect, so that
 * middleware for `/about` decides about a file that the visitor picked.
 */
function fetchRequestedAsset(
  assets: AssetBinding,
  c: Context,
  routing: RoutingRuntime,
): Promise<Response> {
  const request = c.req.raw;
  const servesHtmlFile = c.req.path.endsWith('.html') && routing.isNamedByRule(c);
  return fetchStaticAsset(
    assets,
    servesHtmlFile ? new Request(request, { redirect: 'follow' }) : request,
  );
}

export function createPagesFallback(
  options: PagesFallbackRouting & {
    pageNotFound?: (c: Context) => Promise<Response>;
    errors: ErrorRenderer;
    assetsDir?: string;
  },
): (c: Context) => Promise<Response> {
  const cachePolicy = createAssetCachePolicy(options.assetsDir);
  return async (c) => {
    // The loader's own boundary owns this 404; skip root rendering and asset fallbacks.
    if (ownsLoaderNotFoundBoundary(c)) {
      return c.newResponse(null, 404);
    }
    const { buildFiles } = options;
    const leavesFile =
      buildFiles && isBuildFileRequest(c, buildFiles) && (await leavesToFile(c, buildFiles));
    const answer = answerUnmatched(c, options, options.pageNotFound !== undefined, leavesFile);
    if (answer === 'not-found') {
      return c.text('Not Found', 404);
    }
    const assets = (c.env as RuntimeEnvironment | undefined)?.ASSETS;
    // A loader that called `c.notFound()` already claimed this URL. Serving a
    // static file that happens to share the path would turn its bytes into the
    // loader's return value, so answer from the not-found path instead.
    const assetResponse: Response = handlesPageLoaderNotFound(c)
      ? new Response('Not Found', { status: 404 })
      : assets && typeof assets.fetch === 'function'
        ? await fetchRequestedAsset(assets, c, options.routing)
        : options.routing.markNoMatch(c.req.raw, new Response('Not Found', { status: 404 }));
    if (answer === 'page-slash') {
      // Directory indexes may be served without a redirect by the asset binding.
      let directoryIndex = false;
      if (
        assetResponse.status === 200 &&
        assetResponse.headers.get('Content-Type')?.split(';')[0] === 'text/html' &&
        assets
      ) {
        const url = new URL(c.req.url);
        url.pathname += '/';
        // Node adapters can expose Request wrappers whose native getters cannot
        // be read as RequestInit. Copy only what this GET/HEAD probe needs.
        const index = await assets.fetch(
          new Request(url, {
            method: c.req.method,
            headers: c.req.raw.headers,
            redirect: c.req.raw.redirect,
            signal: c.req.raw.signal,
          }),
        );
        directoryIndex = index.status === 200;
        await index.body?.cancel();
      }
      if (assetResponse.status === 404 || directoryIndex) {
        await assetResponse.body?.cancel();
        const url = new URL(c.req.url);
        url.pathname += '/';
        return Response.redirect(url.href, 301);
      }
    }
    if (assetResponse.status !== 404) {
      return cacheStaticAsset(c, assetResponse, cachePolicy);
    }
    if (answer === 'rule' && options.fallbackRules) {
      const fallback = await options.routing.applyFallback(c, options.fallbackRules);
      if (fallback) {
        return fallback;
      }
    }
    if (answer === 'file') {
      return options.errors.serveCustomPage(c, 404, 'Not Found');
    }
    if (answer === 'slash') {
      const path = c.req.path;
      const url = new URL(c.req.url);
      url.pathname = options.trailingSlash ? `${path}/` : path.slice(0, -1);
      return Response.redirect(url.href, 301);
    }
    return options.routing.markNoMatch(
      c.req.raw,
      await (answer === 'page' && options.pageNotFound
        ? options.pageNotFound(c)
        : options.errors.serveCustomPage(c, 404, 'Not Found')),
    );
  };
}

type SsrModule = {
  render?: (c: Context, assets: ClientAssetTags) => Response | Promise<Response>;
  default?: (c: Context, assets: unknown) => Promise<Response>;
};
export function createSsrFallback(options: {
  routing: RoutingRuntime;
  nodeTarget?: boolean;
  fallbackRules?: Array<RoutingRule>;
  load: () => Promise<SsrModule>;
  assets: (
    request: Request,
    env: Context['env'],
    componentId: undefined,
    nonce: string | undefined,
  ) => Promise<ClientAssetTags>;
  assetsDir?: string;
}): (c: Context) => Promise<Response> {
  const cachePolicy = createAssetCachePolicy(options.assetsDir);
  const fetchAssets = async (c: Context): Promise<Response> => {
    const binding = (c.env as RuntimeEnvironment | undefined)?.ASSETS;
    const { method } = c.req;
    // Files answer only GET and HEAD, and the route may have read the body of other requests.
    const ownNotFound =
      options.routing.isHandlerNotFound(c) && method !== 'GET' && method !== 'HEAD';
    if (!binding || typeof binding.fetch !== 'function' || ownNotFound) {
      return options.routing.markNoMatch(c.req.raw, new Response('Not Found', { status: 404 }));
    }
    const response: Response = await fetchRequestedAsset(binding, c, options.routing);
    return response.status === 404
      ? options.routing.markNoMatch(c.req.raw, new Response('Not Found', { status: 404 }))
      : cacheStaticAsset(c, response, cachePolicy);
  };
  return async (c) => {
    if (options.nodeTarget && options.fallbackRules) {
      const fallback = await options.routing.applyFallback(c, options.fallbackRules);
      if (fallback) {
        return fallback;
      }
    }
    const path = c.req.path;
    const destination = c.req.header('sec-fetch-dest');
    if (
      path === '/api' ||
      path.startsWith('/api/') ||
      /\/[^/]+\.[^/]+$/.test(path) ||
      (destination && destination !== 'document' && destination !== 'empty')
    ) {
      const response = await fetchAssets(c);
      if (!options.nodeTarget && options.fallbackRules && response.status === 404) {
        const fallback = await options.routing.applyFallback(c, options.fallbackRules);
        if (fallback) {
          return fallback;
        }
      }
      return response;
    }
    const mod = await options.load();
    const render = typeof mod.render === 'function' ? mod.render : mod.default;
    if (typeof render !== 'function') {
      throw new Error('ssr: Invalid entry. Export render(c, assetTags).');
    }
    return options.routing.preserveNotFound(
      await render(c, await options.assets(c.req.raw, c.env, undefined, requestNonce(c))),
    );
  };
}
export function createAssetNotFound(options: {
  routing: RoutingRuntime;
  nodeTarget?: boolean;
  fallbackRules?: Array<RoutingRule>;
  assetsDir?: string;
}): (c: Context) => Promise<Response> {
  const cachePolicy = createAssetCachePolicy(options.assetsDir);
  return async (c) => {
    const { method, path } = c.req;
    // In an SPA, the binding answers a missing path with index.html, which must not replace an
    // API's own 404. Outside `/api`, a route such as `/[slug]` also matches the app's files.
    const mayBeFile =
      !options.routing.isHandlerNotFound(c) ||
      (!isApiPath(path) && (method === 'GET' || method === 'HEAD'));
    if (!options.nodeTarget && mayBeFile) {
      const assets = (c.env as RuntimeEnvironment | undefined)?.ASSETS;
      if (assets && typeof assets.fetch === 'function') {
        const response: Response = await fetchRequestedAsset(assets, c, options.routing);
        if (response.status !== 404) {
          return cacheStaticAsset(c, response, cachePolicy);
        }
      }
    }
    const fallback = options.fallbackRules
      ? await options.routing.applyFallback(c, options.fallbackRules)
      : undefined;
    return fallback ?? options.routing.markNoMatch(c.req.raw, c.newResponse('Not Found', 404));
  };
}
