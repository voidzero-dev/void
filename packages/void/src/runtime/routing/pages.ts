import { isApiPath, requestsPage } from '@void/edge';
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
import { runStorableHandler } from '../handler/composition.ts';
import type { CloudContext } from '../handler/index.ts';
import type { ClientAssetTags } from './assets.ts';
import { markPageResponse } from './cache-policy-source.ts';
import type { ErrorRenderer } from './errors.ts';
import { fetchRequestedFile, hasRoutedFile, sendRoutedFile, takeRoutedFile } from './files.ts';
import type { AppFiles } from './files.ts';
import type { RoutingRule, RoutingRuntime } from './index.ts';
import { answerFromPageStore } from './page-store.ts';
import { markStaticAsset } from './static-asset-marker.ts';
import { isBuildRecord } from './worker.ts';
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
 * then redirects.
 */
function passesToFallback(c: Context, options: PageRouteOptions): boolean {
  return options.trailingSlash === true && !c.req.path.endsWith('/');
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

/** Whether the next handler that answers `c` is a page's. */
export function isAnsweredByPage(matchedRoutes: MatchedRoutes, c: Context): boolean {
  const handler = answeringRouteHandler(matchedRoutes, c);
  const options = handler && pageHandlers.get(handler);
  return options !== undefined && !passesToFallback(c, options);
}

/** Hono catches middleware throws itself, before the page endpoint can run. */
export function createPageErrorHandler(
  matchedRoutes: MatchedRoutes,
  fallback: ErrorRenderer['onError'],
  files: Pick<AppFiles, 'answers'>,
): ErrorRenderer['onError'] {
  const recovering = new WeakSet<Context>();
  return async (error, c) => {
    if (
      (c.req.method !== 'GET' && c.req.method !== 'HEAD') ||
      recovering.has(c) ||
      files.answers(c.req.raw)
    ) {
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
  options: {
    notFoundPage: false | PagesFallbackRouting;
    files: Pick<AppFiles, 'answers' | 'isPageResource'>;
  },
): MiddlewareHandler {
  const { notFoundPage, files } = options;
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
      page ??= files.answers(c.req.raw) ? false : undefined;
      if (page === undefined) {
        const handler = answering();
        page = handler
          ? pageHandlers.has(handler) && !files.isPageResource(c.req.raw)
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

export function createPageGetHandler(options: PageRouteOptions): (c: Context) => Promise<Response> {
  const handler = markRouteHandler(async (context: Context) => {
    const sendFile = takeRoutedFile(context);
    if (!sendFile && !preparePageRequest(context, options)) {
      return context.notFound();
    }
    const load = async (): Promise<PageModule> =>
      options.load ? options.load() : { head: options.head };
    try {
      if (sendFile) {
        // Without its module, the page's check can't run, so the file isn't sent either.
        return await sendRoutedFile(context, (await load()).loader, sendFile);
      }
      let isLoaded = true;
      const mod = await load().catch((error: unknown): PageModule => {
        isLoaded = false;
        return {
          loader: () => {
            throw error;
          },
        };
      });
      const run = () =>
        handlePageGet(
          mod.loader,
          mod.head,
          context as PageGetArguments[2],
          options.componentId,
          options.render,
          options.assets,
          options.headConfig ?? undefined,
          { ...withBoundaryHeads(options), ...exposedPageQuery(mod) },
        );
      // Without its module, the page's check can't run, so a stored copy isn't sent either.
      return await (isLoaded
        ? runStorableHandler(context as CloudContext, mod.loader, run)
        : run());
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

/** Sends a file through a page's or route's own middleware, at a URL that only the file answers. */
export function createFileOnlyHandler(
  handler: (c: Context, next: Next) => Response | Promise<Response>,
): MiddlewareHandler {
  return (c, next) => (hasRoutedFile(c) ? Promise.resolve(handler(c, next)) : next());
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

/** What the Pages fallback consults before it renders the not-found page. */
export type PagesFallbackRouting = {
  routing: RoutingRuntime;
  fallbackRules?: Array<RoutingRule>;
  trailingSlash?: boolean;
  /** Page patterns, which redirect to a trailing slash when `trailingSlash` is set. */
  pagePatterns?: Array<RegExp>;
};

/**
 * How the Pages fallback answers a request no route matched, in its order:
 *
 * - `not-found`: a plain 404 for an API path or a method other than GET or HEAD.
 * - `page-slash`: a redirect that adds the slash to a page URL.
 * - `rule`: a fallback rule's rewrite or redirect.
 * - `slash`: a redirect that adds or drops the trailing slash.
 * - `page`: the root not-found page.
 * - `custom`: the custom 404.
 *
 * What the ASSETS binding has at the URL answers before every answer but `not-found`.
 */
type UnmatchedAnswer = 'not-found' | 'page-slash' | 'rule' | 'slash' | 'page' | 'custom';

/**
 * The one list of the Pages fallback's answers. The fallback acts on it, and the page route marker
 * reads it to tell whether the not-found page answers. The two agree unless a handler calls
 * `c.notFound()` after the marker, which skips the fallback rules and the added slash.
 */
function answerUnmatched(
  c: Context,
  fallback: PagesFallbackRouting,
  notFoundPage: boolean,
): UnmatchedAnswer {
  const { method, path } = c.req;
  if (isApiPath(path) || (method !== 'GET' && method !== 'HEAD')) {
    return 'not-found';
  }
  if (
    fallback.trailingSlash &&
    !path.endsWith('/') &&
    fallback.pagePatterns?.some((pattern) => pattern.test(decodePagePath(`${path}/`)))
  ) {
    return 'page-slash';
  }
  if (fallback.fallbackRules && fallback.routing.answersWithFallback(c, fallback.fallbackRules)) {
    return 'rule';
  }
  // With `trailingSlash`, a page would have answered 'page-slash' above. The slash URL of a
  // route's own 404 is then only a miss, which a fallback rule could answer.
  const redirects = fallback.trailingSlash
    ? // A missing `/logo.png` is no page that lacks a slash.
      !/\.[^/]*$/.test(path) && !path.endsWith('/') && !fallback.routing.isHandlerNotFound(c)
    : path.endsWith('/');
  if (path !== '/' && redirects) {
    return 'slash';
  }
  return notFoundPage && isPageDocumentRequest(c) ? 'page' : 'custom';
}

function isPageDocumentRequest(c: Context): boolean {
  return isPageDataRequest(c) || requestsPage(c.req.raw);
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
  if (pageNotFound && isPageDocumentRequest(c)) {
    const response = await pageNotFound(c);
    if (response.status === 404) {
      return response;
    }
    return errors.createResponse(c.req.raw, 404, 'Not Found', undefined, requestNonce(c));
  }
  return errors.serveCustomPage(c, 404, 'Not Found');
}

/**
 * What the ASSETS binding has at a URL that no listed file and no route has: the shell of an app that
 * asks for one with `routing.notFound`, a file added to the output after the build, and in dev a file
 * that only Vite knows. Nothing when app code called `c.notFound()`, which can be a check that refuses
 * the file at this URL.
 */
async function fetchUnlistedFile(c: Context, routing: RoutingRuntime): Promise<Response | null> {
  const assets =
    routing.isHandlerNotFound(c) || isBuildRecord(c.req.path)
      ? undefined
      : (c.env as RuntimeEnvironment | undefined)?.ASSETS;
  const response = assets && (await fetchRequestedFile(assets, c, routing));
  if (!response || response.status === 404) {
    return null;
  }
  const file = new Response(response.body, response);
  // From a header rule, which the app applies after middleware.
  file.headers.delete('Set-Cookie');
  return markStaticAsset(c, file, response);
}

export function createPagesFallback(
  options: PagesFallbackRouting & {
    pageNotFound?: (c: Context) => Promise<Response>;
    errors: ErrorRenderer;
  },
): (c: Context) => Promise<Response> {
  return async (c) => {
    // The loader's own boundary owns this 404; skip root rendering and asset fallbacks.
    if (ownsLoaderNotFoundBoundary(c)) {
      return c.newResponse(null, 404);
    }
    const answer = answerUnmatched(c, options, options.pageNotFound !== undefined);
    if (answer === 'not-found') {
      options.routing.refuseFallback(c);
      return c.text('Not Found', 404);
    }
    // A loader that called `c.notFound()` already claimed this URL. A file's bytes would become
    // the loader's return value, so answer from the not-found path instead.
    const file = handlesPageLoaderNotFound(c) ? null : await fetchUnlistedFile(c, options.routing);
    const html = file?.headers.get('Content-Type')?.split(';')[0] === 'text/html';
    if (answer === 'page-slash' && (!file || html)) {
      await file?.body?.cancel();
      const url = new URL(c.req.url);
      url.pathname += '/';
      return Response.redirect(url.href, 301);
    }
    if (file) {
      return file;
    }
    if (answer === 'rule' && options.fallbackRules) {
      const fallback = await options.routing.applyFallback(c, options.fallbackRules);
      if (fallback) {
        return fallback;
      }
    }
    if (answer === 'slash') {
      const path = c.req.path;
      const url = new URL(c.req.url);
      url.pathname = options.trailingSlash ? `${path}/` : path.slice(0, -1);
      return Response.redirect(url.href, 301);
    }
    return answer === 'page' && options.pageNotFound
      ? options.pageNotFound(c)
      : options.errors.serveCustomPage(c, 404, 'Not Found');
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
}): (c: Context) => Promise<Response> {
  return async (c) => {
    // The entry renders every URL, so a rule has to come before it.
    if (options.fallbackRules) {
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
      (destination && destination !== 'document' && destination !== 'empty')
    ) {
      const file = await fetchUnlistedFile(c, options.routing);
      if (file) {
        return file;
      }
      return new Response('Not Found', { status: 404 });
    }
    const mod = await options.load();
    const render = typeof mod.render === 'function' ? mod.render : mod.default;
    if (typeof render !== 'function') {
      throw new Error('ssr: Invalid entry. Export render(c, assetTags).');
    }
    return answerFromPageStore(c, async () =>
      options.routing.preserveNotFound(
        await render(c, await options.assets(c.req.raw, c.env, undefined, requestNonce(c))),
      ),
    );
  };
}
export function createAssetNotFound(options: {
  routing: RoutingRuntime;
  /** Whether nothing else has files: on Node.js, or because a platform looks for them. */
  hasListedFiles?: boolean;
  fallbackRules?: Array<RoutingRule>;
}): (c: Context) => Promise<Response> {
  return async (c) => {
    if (!options.hasListedFiles) {
      const file = await fetchUnlistedFile(c, options.routing);
      if (file) {
        return file;
      }
    }
    const fallback = options.fallbackRules
      ? await options.routing.applyFallback(c, options.fallbackRules)
      : undefined;
    return fallback ?? c.newResponse('Not Found', 404);
  };
}
