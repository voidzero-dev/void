import { AsyncLocalStorage } from 'node:async_hooks';
import {
  allowsHeaderRule,
  compilePattern,
  replaceCachePolicy,
  hasProtectedPageActionContentType,
  isApiPath,
  matchPatternCaptures,
  mergeQueryIntoLocation,
  middlewarePathMatcher,
  namedFileUrl,
  protectPageActionResultCache,
  resolveHeaderRules,
  resolveRewrite,
  sendsNamedFile,
  substituteParams,
  VoidHeader,
} from '@void/edge';
import type { AssetConfig } from '@void/edge';
import type { Context, ErrorHandler, Hono, MiddlewareHandler, Next, NotFoundHandler } from 'hono';
import type { TypedResponse } from 'hono';
import type { RedirectStatusCode } from 'hono/utils/http-status';
import type { RouteDestination, RouteUrlInput } from 'void/routes';
import {
  PRESERVED_QUERY_HEADER,
  actionKeySegment,
  hasActionKey,
  markActionKey,
  queryKey,
  searchWithoutActionKey,
  searchWithoutPreservedQuery,
} from '../../pages/action-key.ts';
import { replaceContextMethod, watchResponse } from '../../pages/context-method.ts';
import { requestNonce } from '../../pages/nonce.ts';
import { logPageError } from '../../pages/page-error-log.ts';
import { pagesRedirectResponse } from '../../pages/redirect.ts';
import { installRequestKindDefaults } from '../../pages/request-kind.ts';
import {
  SHARED_CACHE_HEADERS,
  authDependentRequests,
  requestSessionCookies,
  withSessionCookie,
} from '../auth/response.ts';
import { keepWithoutPolicy } from '../csp/opt-out.ts';
import {
  executeDefinedHandler,
  getHandlerComposition,
  runStorableHandler,
} from '../handler/composition.ts';
import type { HandlerLeaf } from '../handler/composition.ts';
import { VoidAssetRewriteError } from '../handler/index.ts';
import type { CloudContext } from '../handler/index.ts';
import { getRequestScope, openRequest } from '../request-scope.ts';
import { ASSET_EXTENSIONS } from './assets.ts';
import { markRouteResponse, markRuleCachePolicy } from './cache-policy-source.ts';
import { markRouteHandler } from './pages.ts';
import { toUrlString } from './route-url.ts';
import { stripSegmentParams } from './segment-params.ts';
import type { SegmentParams } from './segment-params.ts';
import {
  dropReplacedFileHeaders,
  servedFilePath,
  isUnchangedStaticAsset,
  keepRewrittenAsset,
  keepServedFile,
  updateStaticAsset,
} from './static-asset-marker.ts';
import {
  enterVoidRuntime,
  readDispatchOriginalUrl,
  recordRuntimeCredentials,
  stripUntrustedVoidResponseHeaders,
} from './void-header-boundary.ts';
import { missedUrls, unanswered } from './worker.ts';
// Imported only by a worker entry with `callers`: the native `VoidAppCall` entrypoint, and on
// `void dev` the check of calls from other dev servers.
export { serveAppCall } from '../app-call/admit.ts';
export { enterDevAppCall } from '../app-call/dev-entry.ts';
export { appCallRouteGate, grantAppCalls, grantAppSockets } from '../app-call/route-gate.ts';
export { appCallEntry } from '../app-call/entry.ts';
import type { AppCallEntry, DevAppCallEntry } from '../app-call/entry.ts';
import { isRoutingRuleExempt } from './rule-exemption.ts';
export { createErrorRenderer } from './errors.ts';
import { sendRoutedFile, takeRoutedFile } from './files.ts';
import { onPipeThrough } from './followed-body.ts';
import { keepPageStore, keepRenderedPage } from './page-store.ts';
export { createAppFiles, createFileServer } from './files.ts';

/**
 * @internal Run `fn` as a Node target's request, unless one is open. Node targets have no
 * Worker entry around the app, so the app opens each request, including prerender path
 * discovery, which runs outside the routed app.
 */
export function withNodeRequest<T>(fn: () => T): T {
  return getRequestScope() ? fn() : openRequest(fn, true);
}

/**
 * @internal A Node target's request, from the built server or the dev server: the runtime's entry
 * (record 0103), then `app` inside a request scope that records the credentials it proved.
 */
export async function serveNodeRequest(
  app: { fetch(request: Request, env: Record<string, unknown>): Response | Promise<Response> },
  request: Request,
  env: Record<string, unknown>,
  devAuth: string | undefined,
  appCalls?: AppCallEntry,
  devAppCall?: DevAppCallEntry,
): Promise<Response> {
  const entered = appCalls?.enter(request, env, devAppCall, !!devAuth);
  if (entered instanceof Response) {
    return entered;
  }
  const appCall = entered?.scope ?? null;
  const entry = enterVoidRuntime(entered?.request ?? request, env, {
    devAuth,
    stripAsserted: true,
  });
  return withNodeRequest(async () => {
    recordRuntimeCredentials(entry.credentials);
    if (appCall) {
      appCalls?.record(appCall);
    }
    const response = await app.fetch(entry.request, env);
    // The server asks about its own request, and the app may have had a copy.
    keepServedFile(entry.request, request);
    const missing = unanswered.get(entry.request);
    if (missing) {
      unanswered.set(request, missing);
      missedUrls.set(request, missedUrls.get(entry.request) ?? request.url);
    }
    const stripped = stripUntrustedVoidResponseHeaders(response, env);
    return appCalls?.answer(appCall, stripped, request) ?? stripped;
  });
}
// Generated routes take Hono from here. Importing it by file path instead gives a dev Worker a
// second copy beside the one this runtime imports, loaded as one request for each Hono file.
export { Hono } from 'hono';
export { matchedRoutes } from 'hono/route';

export function scopeMiddleware(
  middleware: MiddlewareHandler,
  patterns: Array<string>,
): MiddlewareHandler {
  const matches = middlewarePathMatcher(patterns);
  return (c, next) => (matches(c.req.path) ? middleware(c, next) : next());
}

export type RoutingRule = {
  source: string;
  destination: string;
  status: number;
  host?: string;
  force?: boolean;
  origin?: string;
};
export type RoutingHeaderRule = { pattern: string; headers: Array<[string, string]> };
export type RequestContextStore = { request: Request; executionCtx?: Context['executionCtx'] };
export type RoutingContext = Context & {
  redirect: <T extends RedirectStatusCode = 302>(
    location: RouteUrlInput,
    status?: T,
  ) => Response & TypedResponse<undefined, T, 'redirect'>;
  rewrite: (path: string | RouteDestination) => Promise<Response>;
  originalUrl: () => URL | null;
  isRewritten: () => boolean;
  isPageRequest: () => boolean;
  isClientNavigation: () => boolean;
  isPrefetch: () => boolean;
};
type DirectoryGuard = (c: Context, next: Next) => Response | void | Promise<Response | void>;
export type RoutingRuntime = {
  requestContext: AsyncLocalStorage<RequestContextStore>;
  contextMiddleware: MiddlewareHandler;
  /** `keepsNotFound`: whether the asset fallback leaves the app's intentional 404s alone. */
  trackNotFound: (handler?: NotFoundHandler) => NotFoundHandler;
  preserveNotFound: (response: Response) => Response;
  /** Whether a route, loader or middleware called `c.notFound()` for this request. */
  isHandlerNotFound: (context: Context) => boolean;
  /** Says that no fallback rule answers this request, on a platform either. */
  refuseFallback: (context: Context) => void;
  /** Whether a routing rule sends the HTML file at this path under its own name. */
  sendsNamedFile: (context: Context) => boolean;
  requestMiddleware: MiddlewareHandler;
  routingMiddleware: (rules: Array<RoutingRule>) => MiddlewareHandler;
  headerMiddleware: (rules: Array<RoutingHeaderRule>, phase?: 'auth-error') => MiddlewareHandler;
  applyFallback: (context: Context, rules: Array<RoutingRule>) => Promise<Response | undefined>;
  /** Whether `applyFallback` would answer this request with one of `rules`. */
  answersWithFallback: (context: Context, rules: Array<RoutingRule>) => boolean;
  /** Marks the 404 for a missing file of the build. A platform can find it in another deployment. */
  markMissingFile: (context: Context, response: Response) => Response;
  onError: (handler: ErrorHandler) => void;
  directoryMiddleware: (
    guards: ReadonlyArray<readonly [file: string, handler: DirectoryGuard]>,
    terminal: (c: Context) => Response | Promise<Response>,
    notFound: NotFoundHandler,
  ) => (c: Context) => Promise<Response>;
};

const directoryDenials = new WeakSet<Request>();
export const isDirectoryDenial = (request: Request): boolean => directoryDenials.has(request);

type NotFoundOrigin =
  | 'miss'
  | 'rewritten-miss'
  | 'missing-file'
  | 'rewritten-missing-file'
  | 'guard'
  | 'endpoint';

// Match Hono's default response for apps that do not install a Pages error handler.
const defaultDirectoryError: ErrorHandler = (error, c) => {
  if ('getResponse' in error) {
    const response = error.getResponse();
    return c.newResponse(response.body, response);
  }
  logPageError(c.req.raw, 500, error);
  return c.text('Internal Server Error', 500);
};

/** One state owner per generated app: recursive dispatch shares rewrite and fallback guards. */
export function createRoutingRuntime(
  app: Hono,
  options: {
    dev?: boolean;
    nodeTarget?: boolean;
    managedDispatch?: boolean;
    /** Cloudflare's `html_handling`, when the app sets it. */
    htmlHandling?: AssetConfig['html_handling'];
    /** The fallback rules that a platform applies, for `leavesToFallback`. */
    platformFallbackRules?: Array<RoutingRule>;
    blockedAssetExtensions?: Array<string>;
    middlewareDiagnostic?: string;
    /** Fixed text around params in segments such as `~[username]`, by Hono path. */
    segmentParams?: SegmentParams;
  } = {},
): RoutingRuntime {
  const originalUrls = new WeakMap<Request, URL>();
  // The nonce of a request that is rewritten, for the run at its destination. `secureHeaders` keeps
  // a nonce that is already set, so both runs send a policy that allows the page's scripts.
  const rewrittenNonces = new WeakMap<Request, string>();
  const fallbackHandled = new WeakSet<Request>();
  // Outer requests a fallback answered. The fallback already applied the
  // destination's header rules, as edge routing and platform dispatch do.
  const fallbackServed = new WeakSet<Request>();
  // Contexts whose inner header pass ran after next(). A handler that throws
  // past it, such as notFound, leaves the context out.
  const headerApplied = new WeakSet<Context>();
  const explicitNotFound = new WeakSet<Context>();
  // Requests a handler answered with `c.notFound()`, and an app with pages to a path below `/api` or
  // another method. Fallback rules leave those 404s alone.
  const handlerNotFound = new WeakSet<Request>();
  const namedFileRequests = new WeakSet<Request>();
  /** The path whose header rules a request's answer gets, also when middleware refuses it. */
  const headerRulePath = (c: Context): string => {
    const { pathname } = new URL(c.req.url);
    return (
      servedFilePath(c) ??
      (namedFileRequests.has(c.req.raw) ? namedFileUrl(pathname, options.htmlHandling) : pathname)
    );
  };
  /**
   * Requests that this app rewrote. A platform applies header and fallback rules to every other one, and
   * can't know the paths of these. Their contexts too, since middleware can replace `c.req.raw`.
   */
  const rewrittenHere = new WeakSet<Request | Context>();
  const leavesRulesToPlatform = (c: Context): boolean =>
    options.managedDispatch === true && !rewrittenHere.has(c);
  let middlewareDiagnostic = options.middlewareDiagnostic;
  const intentionalResponses = new WeakSet<Response>();
  const responseOrigins = new WeakMap<Context, WeakMap<Response, NotFoundOrigin>>();
  const bodyOrigins = new WeakMap<Context, WeakMap<ReadableStream, NotFoundOrigin>>();
  const responseContext = new AsyncLocalStorage<Context>();
  const trackedCopies = new WeakSet<Response | ReadableStream>();
  const compressedHeadCandidates = new WeakSet<Response>();
  const guardErrors = new WeakMap<Context, Error>();
  let onError = defaultDirectoryError;
  const trackBody = (c: Context, body: ReadableStream | null, origin: NotFoundOrigin): void => {
    if (!body) {
      return;
    }
    let bodies = bodyOrigins.get(c);
    if (!bodies) {
      bodies = new WeakMap();
      bodyOrigins.set(c, bodies);
    }
    if (bodies.has(body)) {
      return;
    }
    bodies.set(body, origin);
    // Compression can transform the same body into a new stream.
    if (!trackedCopies.has(body)) {
      trackedCopies.add(body);
      onPipeThrough(body, (piped) => {
        const current = responseContext.getStore();
        const source = current && bodyOrigins.get(current)?.get(body);
        if (current && source) {
          trackBody(current, piped, source);
        }
      });
    }
  };
  const markOrigin = (c: Context, response: Response, origin: NotFoundOrigin): void => {
    let responses = responseOrigins.get(c);
    if (!responses) {
      responses = new WeakMap();
      responseOrigins.set(c, responses);
    }
    if (responses.has(response)) {
      return;
    }
    responses.set(response, origin);
    trackBody(c, response.body, origin);
    trackResponseCopies(c);
    // Fetch's clone tees the body, so neither clone shares its former stream.
    if (Object.isExtensible(response) && !trackedCopies.has(response)) {
      trackedCopies.add(response);
      // oxlint-disable-next-line typescript/unbound-method -- Call the original with its receiver.
      const clone = response.clone;
      Object.defineProperty(response, 'clone', {
        configurable: true,
        writable: true,
        value(this: Response) {
          const copy = clone.call(this);
          const current = responseContext.getStore();
          const source = current && responseOrigins.get(current)?.get(this);
          if (current && source) {
            trackBody(current, this.body, source);
            markOrigin(current, copy, source);
          }
          return copy;
        },
      });
    }
  };
  const originOf = (c: Context, response: Response): NotFoundOrigin | undefined => {
    if (
      compressedHeadCandidates.has(response) &&
      /^(gzip|deflate)$/.test(response.headers.get('Content-Encoding') ?? '')
    ) {
      return 'guard';
    }
    return (
      responseOrigins.get(c)?.get(response) ??
      (response.body ? bodyOrigins.get(c)?.get(response.body) : undefined)
    );
  };
  const tracksResponseCopies = new WeakSet<Context>();
  const trackResponseCopies = (c: Context): void => {
    if (tracksResponseCopies.has(c)) {
      return;
    }
    tracksResponseCopies.add(c);
    // Carry provenance through Hono assignment and header edits.
    watchResponse(c, (response, before) => {
      if (!response) {
        return;
      }
      const fromError = c.error && guardErrors.get(c) === c.error;
      if (fromError) {
        guardErrors.delete(c);
      }
      const origin = fromError && response.status === 404 ? 'guard' : originOf(c, response);
      if (origin) {
        markOrigin(c, c.res, origin);
      } else if (
        c.req.method === 'HEAD' &&
        response.status === 404 &&
        !response.body &&
        before?.body &&
        originOf(c, before) === 'guard' &&
        !before.headers.has('Content-Encoding')
      ) {
        // Hono compress() assigns a bodyless copy, then sets Content-Encoding on it.
        // An independent replacement with the same original headers stays unmarked.
        compressedHeadCandidates.add(c.res);
      }
    });
    const header = c.header.bind(c);
    replaceContextMethod(c, 'header', (...args) => {
      const before = c.finalized ? c.res : undefined;
      header(...args);
      if (before && c.res !== before) {
        const origin = originOf(c, before);
        if (origin) {
          markOrigin(c, c.res, origin);
        }
      }
    });
  };
  const warnedPatterns = new Set<string>();
  const requestContext = new AsyncLocalStorage<RequestContextStore>();
  const assetExtensions = options.blockedAssetExtensions ?? ASSET_EXTENSIONS;
  const assetExtensionRE = assetExtensions.length
    ? new RegExp(`\\.(${assetExtensions.join('|')})$`, 'i')
    : /(?!)/;
  const annotate = (response: Response, trace: string): Response => {
    if (!options.dev) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.set('X-Void-Routing', trace);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
      // workerd only builds a 101 that carries its socket.
      webSocket: response.webSocket,
    });
  };
  /** The URL that nothing has, where a rewrite of this request led. */
  const rewrittenMisses = new WeakMap<Context, string>();
  const dispatch = async (request: Request, c: Context, trace: string): Promise<Response> => {
    const nonce = requestNonce(c);
    if (nonce) {
      rewrittenNonces.set(request, nonce);
    }
    rewrittenHere.add(request);
    // The rewritten request sends a session this request resolved or started, as the browser
    // will next, so every lookup there finds it, including direct Better Auth API calls.
    const session = requestSessionCookies.get(c.req.raw);
    if (session) {
      request.headers.set('cookie', withSessionCookie(request.headers.get('cookie'), session));
    }
    const response = annotate(
      await (options.nodeTarget
        ? app.fetch(request, c.env)
        : app.fetch(request, c.env, c.executionCtx)),
      trace,
    );
    keepRewrittenAsset(c, request, response);
    keepRenderedPage(c, request, response);
    keepWithoutPolicy(c, request, response);
    if (authDependentRequests.has(request)) {
      // The enclosing response may depend on auth even if middleware clones or replaces it.
      authDependentRequests.add(c.req.raw);
    }
    if (response.status === 404) {
      const missing = unanswered.get(request);
      if (missing) {
        rewrittenMisses.set(c, missedUrls.get(request) ?? request.url);
        markOrigin(c, response, missing === 'file' ? 'rewritten-missing-file' : 'rewritten-miss');
      } else {
        intentionalResponses.add(response);
        markOrigin(c, response, isDirectoryDenial(request) ? 'guard' : 'endpoint');
      }
    }
    return response;
  };
  const rememberOriginal = (request: Request, c: Context): void => {
    originalUrls.set(request, originalUrls.get(c.req.raw) ?? new URL(c.req.url));
  };
  const warn = (pattern: string, error: unknown): void => {
    if (warnedPatterns.has(pattern)) {
      return;
    }
    warnedPatterns.add(pattern);
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[void] skipping routing rule with invalid source ${JSON.stringify(pattern)}: ${detail}`,
    );
  };
  // The first rule for this URL. Every matching rule answers, with a rewrite or a redirect.
  const matchRule = (rules: Array<RoutingRule>, url: URL, report: boolean) => {
    for (const rule of rules) {
      if (rule.host && rule.host !== url.hostname) {
        continue;
      }
      try {
        compilePattern(rule.source);
      } catch (error) {
        if (report) {
          warn(rule.source, error);
        }
        continue;
      }
      const params = matchPatternCaptures(rule.source, url.pathname);
      if (params) {
        return { rule, params };
      }
    }
    return undefined;
  };
  /**
   * Whether a platform has a fallback rule for a path that this app has nothing at. An older one applies
   * it only to a 404, so the app doesn't send its shell or `404.html` there.
   */
  const leavesToFallback = (c: RoutingContext): boolean => {
    const { method, path } = c.req;
    if ((method !== 'GET' && method !== 'HEAD') || isApiPath(path) || c.isRewritten()) {
      return false;
    }
    const match = matchRule(options.platformFallbackRules ?? [], new URL(c.req.url), false);
    // A rule that leads to the shell gets it from the app.
    return match !== undefined && match.rule.destination !== '/index.html';
  };
  const applyRules = async (
    c: Context,
    rules: Array<RoutingRule>,
    fallback: boolean,
  ): Promise<Response | undefined> => {
    const url = new URL(c.req.url);
    const match = matchRule(rules, url, true);
    if (match) {
      const { rule, params } = match;
      if (rule.status === 200) {
        const rewrite = resolveRewrite(rule, params);
        const { destination, pathname, search } = rewrite;
        const rewriteUrl = new URL(c.req.url);
        rewriteUrl.pathname = pathname;
        if (search) {
          rewriteUrl.search = search;
        }
        const request = new Request(rewriteUrl.toString(), c.req.raw);
        rememberOriginal(request, c);
        keepPageStore(c.req.raw, request, originalUrls.get(request));
        keepActionQuery(c.req.raw, request, search);
        if (sendsNamedFile(rewrite)) {
          namedFileRequests.add(request);
        }
        if (fallback) {
          fallbackHandled.add(request);
          fallbackServed.add(c.req.raw);
        }
        const kind = rule.force === true ? 'rewrite' : 'fallback';
        return dispatch(
          request,
          c,
          `${kind}[${rule.source}] -> ${destination} (${rule.origin || 'unknown'})`,
        );
      }
      const destination = substituteParams(rule.destination, params);
      const location = mergeQueryIntoLocation(destination, url.search);
      return annotate(
        c.redirect(location, rule.status as RedirectStatusCode),
        `redirect[${rule.source}] -> ${destination} ${rule.status} (${rule.origin || 'unknown'})`,
      );
    }
  };
  const contextMiddleware: MiddlewareHandler = async (context, next) => {
    const c = context as RoutingContext;
    // Middleware can replace `c.req.raw`. The server and a rewrite ask about this one.
    const received = c.req.raw;
    if (rewrittenHere.has(received)) {
      rewrittenHere.add(context);
    }
    if (options.segmentParams) {
      stripSegmentParams(c, options.segmentParams);
    }
    directoryDenials.delete(received);
    unanswered.delete(received);
    missedUrls.delete(received);
    const nonce = rewrittenNonces.get(c.req.raw);
    if (nonce) {
      c.set('secureHeadersNonce', nonce);
    }
    const notFound = c.notFound.bind(c);
    // Hono calls its fallback directly when the router runs out of handlers.
    replaceContextMethod(c, 'notFound', () => {
      explicitNotFound.add(c);
      handlerNotFound.add(c.req.raw);
      try {
        return notFound();
      } finally {
        explicitNotFound.delete(c);
      }
    });
    if (options.managedDispatch && !originalUrls.has(c.req.raw)) {
      const original = readDispatchOriginalUrl(c.req.raw);
      if (original) {
        originalUrls.set(c.req.raw, original);
        if (c.req.raw.headers.has(VoidHeader.NamedFile.name)) {
          namedFileRequests.add(c.req.raw);
        }
      }
    }
    c.rewrite = (destination) => {
      const path = toUrlString(destination);
      if (!path.startsWith('/') || path.startsWith('//')) {
        throw new Error(
          'c.rewrite() only accepts internal, path-absolute destinations — they must start with a single "/" (a leading "//" parses as protocol-relative and would proxy cross-origin); use fetch() for external URLs',
        );
      }
      const q = path.indexOf('?');
      const h = path.indexOf('#');
      const first = q === -1 ? h : h === -1 ? q : Math.min(q, h);
      const pathname = first === -1 ? path : path.slice(0, first);
      if (assetExtensionRE.test(pathname)) {
        throw new VoidAssetRewriteError(path);
      }
      const search = q === -1 ? '' : path.slice(q, h === -1 ? path.length : h);
      const url = new URL(c.req.url);
      url.pathname = pathname;
      if (search) {
        url.search = search;
      }
      const request = new Request(url.toString(), c.req.raw);
      rememberOriginal(request, c);
      keepPageStore(c.req.raw, request);
      keepActionQuery(c.req.raw, request, search);
      return dispatch(request, c, `c.rewrite -> ${path} (middleware)`);
    };
    const redirect = context.redirect.bind(context);
    replaceContextMethod(c, 'redirect', (destination, status) => {
      const location = toUrlString(destination);
      // A named action still places its key and keeps the page query. Every
      // other code redirect sends the location it was given. routing.redirects
      // merge the request query before they call this.
      if (location.startsWith('/') && !location.startsWith('//') && hasActionKey(c.req.raw)) {
        return redirect(redirectLocation(c.req.raw, location, status), status);
      }
      return redirect(location, status);
    });
    c.originalUrl = () => originalUrls.get(c.req.raw) ?? null;
    c.isRewritten = () => originalUrls.has(c.req.raw);
    installRequestKindDefaults(c);
    await responseContext.run(c, next);
    dropReplacedFileHeaders(c);
    c.res = pagesRedirectResponse(c.req.raw, c.res);
    protectPageActionResultCache(c.res.headers);
    for (const name of [VoidHeader.NoMatch.name, VoidHeader.AssetMiss.name]) {
      // From another app's answer that this one passed on.
      if (options.managedDispatch && c.res.headers.has(name)) {
        c.res.headers.delete(name);
      }
    }
    if (c.res.headers.has(VoidHeader.IsrCache.name) && c.res.headers.has('Set-Cookie')) {
      // Middleware gave this visitor a cookie, beside a page that anyone may have.
      c.res.headers.set('Cache-Control', 'private, max-age=0, must-revalidate');
    }
    if (c.res.status === 404) {
      const origin = originOf(c, c.res);
      const isMissingFile = origin === 'missing-file' || origin === 'rewritten-missing-file';
      const isMissingPath = origin === 'miss' || origin === 'rewritten-miss';
      if (isMissingFile || isMissingPath) {
        // A deploy can add what is missing, so no rule may make this last.
        replaceCachePolicy(c.res.headers, 'no-store');
        if (!(origin === 'miss' && leavesToFallback(c))) {
          unanswered.set(received, isMissingFile ? 'file' : 'path');
          const url = origin.startsWith('rewritten-') && rewrittenMisses.get(c);
          if (url) {
            missedUrls.set(received, url);
          }
        }
      }
      if (origin === 'guard') {
        directoryDenials.add(received);
      }
      if (options.managedDispatch) {
        // A platform's fallback rules answer for a path that nothing has, as the app's do elsewhere. It
        // looks for a missing file in other deployments, unless middleware sent the request elsewhere.
        const { method, path } = c.req;
        const isRead = method === 'GET' || method === 'HEAD';
        const isFileRequest = isRead && /\/[^/]+\.[^/]+$/.test(path);
        const mayBeFile = (origin === 'missing-file' || origin === 'miss') && !c.isRewritten();
        const isPageRequest = isRead && !isApiPath(path);
        if (origin === 'miss' && !handlerNotFound.has(c.req.raw)) {
          // An older platform applies them to nothing else. Its rule for an SPA's shell has every path.
          c.res.headers.set('X-Void-No-Match', isPageRequest ? '1' : 'other');
        }
        if (isFileRequest && mayBeFile) {
          c.res.headers.set('X-Void-Asset-Miss', '1');
        }
      }
    }
  };
  return {
    requestContext,
    contextMiddleware,
    trackNotFound:
      (handler = (c) => c.text('404 Not Found', 404)) =>
      (c) => {
        const explicit = explicitNotFound.has(c);
        const sendFile = takeRoutedFile(c);
        if (sendFile) {
          // The router found no route or page for this file after all.
          return sendFile();
        }
        const response = handler(c);
        if (explicit) {
          return response instanceof Response
            ? withNotFoundPolicy(response)
            : response.then(withNotFoundPolicy);
        }
        return Promise.resolve(response).then((miss) => {
          if (miss.status === 404 && !intentionalResponses.has(miss)) {
            markOrigin(c, miss, 'miss');
          }
          return miss;
        });
      },
    preserveNotFound: (response) => {
      if (response.status === 404) {
        intentionalResponses.add(response);
      }
      return response;
    },
    markMissingFile: (c, response) => {
      markOrigin(c, response, 'missing-file');
      return response;
    },
    isHandlerNotFound: (c) => handlerNotFound.has(c.req.raw),
    refuseFallback: (c) => {
      handlerNotFound.add(c.req.raw);
    },
    sendsNamedFile: (c) => namedFileRequests.has(c.req.raw),
    onError: (handler) => {
      onError = handler;
      app.onError(handler);
    },
    directoryMiddleware: (guards, terminal, notFound) => {
      for (const [file, handler] of guards) {
        if (typeof handler !== 'function') {
          const message = `routes: '${file}' must have a callable default export.`;
          if (!options.dev) {
            throw new TypeError(message);
          }
          middlewareDiagnostic ??= message;
        }
      }
      return async (c) => {
        const originalNotFound = c.notFound;
        const denyNotFound = async () => withNotFoundPolicy(await notFound(c));
        const restoreNotFound = replaceContextMethod(c, 'notFound', denyNotFound);
        // The writable field now shadows Hono 5's getter until restoreNotFound runs.
        const writable: { notFound: typeof originalNotFound } = c;
        const renderError = async (error: unknown) => {
          if (!(error instanceof Error)) {
            throw error;
          }
          c.error = error;
          writable.notFound = originalNotFound;
          try {
            const response = await onError(error, c);
            if (response.status === 404 && guardErrors.get(c) !== error && !originOf(c, response)) {
              markOrigin(c, response, 'endpoint');
            }
            c.res = response;
          } finally {
            writable.notFound = denyNotFound;
          }
        };
        const run = async (index: number): Promise<void> => {
          const entry = guards[index];
          if (!entry) {
            writable.notFound = originalNotFound;
            try {
              const result = await terminal(c);
              const response = c.finalized ? c.res : result;
              if (response.status === 404 && !originOf(c, response)) {
                markOrigin(c, response, 'endpoint');
              }
              if (!c.finalized) {
                c.res = response;
              }
            } finally {
              writable.notFound = denyNotFound;
            }
            return;
          }
          const [file, handler] = entry;
          const before = c.finalized ? c.res : undefined;
          let nextCalled = false;
          let nextError: unknown;
          try {
            const response = await handler(c, async () => {
              if (nextCalled) {
                throw new Error(`routes: '${file}' called next() more than once.`);
              }
              nextCalled = true;
              try {
                await run(index + 1).catch(renderError);
              } catch (error) {
                nextError = error;
                throw error;
              }
            });
            if (response instanceof Response) {
              // Hono keeps the response once the context is finalized.
              if (!c.finalized) {
                if (response.status === 404 && !originOf(c, response)) {
                  markOrigin(c, response, 'guard');
                }
                c.res = response;
              }
            } else if (!c.finalized || (!nextCalled && c.res === before)) {
              throw new Error(
                `routes: '${file}' must return a response, set c.res, or call next().`,
              );
            }
            if (c.res.status === 404 && !originOf(c, c.res)) {
              markOrigin(c, c.res, 'guard');
            }
          } catch (error) {
            if (error instanceof Error && error !== nextError) {
              guardErrors.set(c, error);
              trackResponseCopies(c);
            }
            throw error;
          }
        };
        try {
          await run(0);
          guardErrors.delete(c);
          return c.res;
        } finally {
          restoreNotFound();
        }
      };
    },
    requestMiddleware: async (c, next) => {
      if (middlewareDiagnostic) {
        return c.text(middlewareDiagnostic, 500, { 'Cache-Control': 'no-store' });
      }
      const run = () =>
        requestContext.run(
          options.nodeTarget
            ? { request: c.req.raw }
            : { request: c.req.raw, executionCtx: c.executionCtx },
          next,
        );
      await (options.nodeTarget ? withNodeRequest(run) : run());
    },
    routingMiddleware: (rules) => async (c, next) => {
      // The gate checked the route this path runs; dispatch applies no rules to app calls either.
      if (originalUrls.has(c.req.raw) || isRoutingRuleExempt()) {
        return next();
      }
      const response = await applyRules(c, rules, false);
      if (response) {
        return response;
      }
      await next();
      if (options.dev && c.res && !c.res.headers.has('X-Void-Routing')) {
        try {
          c.res.headers.set('X-Void-Routing', 'pass-through');
        } catch {
          /* Headers may be immutable. */
        }
      }
    },
    headerMiddleware: (rules, phase) => async (c, next) => {
      if (leavesRulesToPlatform(c)) {
        return next();
      }
      const authErrorsOnly = phase === 'auth-error';
      await next();
      dropReplacedFileHeaders(c);
      if (authErrorsOnly && (!c.error || headerApplied.has(c))) {
        return;
      }
      if (!authErrorsOnly) {
        headerApplied.add(c);
      }
      const protectCache = authErrorsOnly || authDependentRequests.has(c.req.raw);
      if (protectCache) {
        authDependentRequests.add(c.req.raw);
        c.header('Cache-Control', 'no-store');
        c.header('Pragma', 'no-cache');
        for (const name of SHARED_CACHE_HEADERS) {
          if (c.res.headers.has(name)) {
            c.header(name, undefined);
          }
        }
      }
      if (fallbackServed.has(c.req.raw)) {
        return;
      }
      const last = resolveHeaderRules(rules, headerRulePath(c));
      if (last.size === 0) {
        return;
      }
      const asset = isUnchangedStaticAsset(c);
      const own = new Headers(c.res.headers);
      for (const [key, [name, value]] of last) {
        if (key === 'content-type' && hasProtectedPageActionContentType(c.res)) {
          continue;
        }
        if (!allowsHeaderRule(own, name, value)) {
          continue;
        }
        // A Set-Cookie rule adds its cookie and keeps the response's own cookies.
        // After a rewrite the destination's pass may already have added it last.
        if (key === 'set-cookie' && c.res.headers.getSetCookie().at(-1) === value) {
          continue;
        }
        c.header(name, value, { append: key === 'set-cookie' });
        if (key === 'cache-control' && !asset) {
          markRuleCachePolicy(c);
        }
      }
      if (asset) {
        // A configured Cache-Control is the file's policy from here on, so auth
        // still treats the response as a static file and only makes it private.
        updateStaticAsset(c);
      }
    },
    applyFallback: (c, rules) =>
      leavesRulesToPlatform(c) ||
      fallbackHandled.has(c.req.raw) ||
      handlerNotFound.has(c.req.raw) ||
      isRoutingRuleExempt()
        ? Promise.resolve(undefined)
        : applyRules(c, rules, true),
    answersWithFallback: (c, rules) =>
      !leavesRulesToPlatform(c) &&
      !fallbackHandled.has(c.req.raw) &&
      !handlerNotFound.has(c.req.raw) &&
      !isRoutingRuleExempt() &&
      matchRule(rules, new URL(c.req.url), false) !== undefined,
  };
}

/** What `c.notFound()` sends. A later deploy or a new record can add it, so no cache keeps it by default. */
function withNotFoundPolicy(response: Response): Response {
  if (response.status === 404 && !response.headers.has('Cache-Control')) {
    response.headers.set('Cache-Control', 'no-store');
  }
  return response;
}

function redirectLocation(
  request: Request,
  location: string,
  status: RedirectStatusCode | undefined,
): string {
  const url = new URL(request.url);
  // The page query that action() added only re-renders the page in place.
  const search = searchWithoutPreservedQuery(
    url.search,
    request.headers.get(PRESERVED_QUERY_HEADER),
  );
  if (!hasActionKey(request)) {
    return mergeQueryIntoLocation(location, search);
  }
  // The key goes only when the browser follows with a GET: after a 303, or after
  // a 301/302 (the default) to a POST. Other redirects send the same method and
  // body again, and the destination needs the key to pick the action.
  const followsWithGet =
    status === 303 ||
    ((status === undefined || status === 301 || status === 302) && request.method === 'POST');
  if (followsWithGet) {
    return mergeQueryIntoLocation(location, searchWithoutActionKey(search));
  }
  const hash = location.indexOf('#');
  const destinationQuery = location.indexOf('?');
  if (destinationQuery === -1 || (hash !== -1 && hash < destinationQuery)) {
    return mergeQueryIntoLocation(location, search);
  }
  const merged = mergeQueryIntoLocation(location, searchWithoutActionKey(search));
  // On the same page, a key the destination starts with picks the action itself.
  const destinationKey = actionKeySegment(
    location.slice(destinationQuery, hash === -1 ? location.length : hash),
  );
  if (destinationKey && new URL(location, url).pathname === url.pathname) {
    return merged;
  }
  // Elsewhere the key goes first again, ahead of the destination parameters; a
  // value the destination gives the same key wins. A bare "?" still drops the
  // rest of the request query.
  const mergedHash = merged.indexOf('#');
  const base = mergedHash === -1 ? merged : merged.slice(0, mergedHash);
  const fragment = mergedHash === -1 ? '' : merged.slice(mergedHash);
  const q = base.indexOf('?');
  const segments = q === -1 ? [] : base.slice(q + 1).split('&');
  const key = actionKeySegment(search);
  const name = queryKey(key);
  const hasName = (segment: string) => segment !== '' && queryKey(segment) === name;
  // Only the destination's own value replaces the key. The merge then left out
  // the request's values for that name and put the destination's first.
  const own = location
    .slice(destinationQuery + 1, hash === -1 ? location.length : hash)
    .split('&')
    .some(hasName)
    ? segments.findIndex(hasName)
    : -1;
  const first = own === -1 ? key : segments.splice(own, 1)[0];
  const rest = segments.join('&');
  return (
    base.slice(0, q === -1 ? base.length : q) + '?' + first + (rest ? '&' + rest : '') + fragment
  );
}

/** Action metadata follows a rewrite only when it keeps the request query. */
function keepActionQuery(from: Request, to: Request, destinationSearch: string): void {
  if (destinationSearch) {
    to.headers.delete(PRESERVED_QUERY_HEADER);
  } else if (hasActionKey(from)) {
    markActionKey(to);
  }
}

/**
 * Answers a route with a returned value, and the status and headers on `c` as `c.json()` does.
 * Not async, because middleware that doesn't await `next()` would then find no response yet.
 */
function routeResponse(c: Context, value: unknown): Response {
  if (value instanceof Response) {
    return value;
  }
  if (value === null || value === undefined) {
    const empty = c.newResponse(null, 204);
    empty.headers.delete('Content-Type');
    return empty;
  }
  const answer = (body: string, contentType: string) =>
    c.newResponse(body, { headers: { 'Content-Type': contentType } });
  if (typeof value === 'string') {
    return answer(value, 'text/html; charset=utf-8');
  }
  const json = JSON.stringify(value);
  if (json === undefined) {
    // Hono 4's c.json() would answer with an empty body.
    throw new TypeError('Value is not JSON serializable');
  }
  return answer(json, 'application/json');
}

/**
 * Calls a route's handler. A handler with middleware or a validator converts its value without
 * `c`, so its parts run here, one level at a time. A wrapper around one, such as a Proxy, is called.
 */
function callRouteHandler(
  c: CloudContext,
  handler: HandlerLeaf,
  call: HandlerLeaf = (context) => handler(context),
  // oxlint-disable-next-line quality/no-unknown-returns -- App handlers can return arbitrary values for routeResponse to normalize.
): unknown {
  const composition = getHandlerComposition(handler);
  const own = composition?.own;
  if (!own || own.handler !== handler) {
    return call(c);
  }
  // Middleware that doesn't await `next()` answers only if the handler is done by then, so each
  // case waits as often as calling the handler does.
  const answer = async () => routeResponse(c, await callRouteHandler(c, own.leaf));
  if (own.middlewares.length > 0) {
    return (async () => executeDefinedHandler(c, composition, own.middlewares, own.leaf, answer))();
  }
  return getHandlerComposition(own.leaf) ? callRouteHandler(c, own.leaf) : answer();
}

export function createHttpRouteHandler(
  // oxlint-disable-next-line quality/no-unknown-returns -- App handlers can return arbitrary values for routeResponse to normalize.
  load: () => Promise<Record<string, (c: CloudContext) => unknown>>,
  method: string,
): (c: Context) => Promise<Response> {
  return markRouteHandler(async (c: Context) => {
    // Hono merges a Cache-Control that middleware set before `next()` into the
    // handler's response, so it isn't the handler's own. Reading `c.res` here
    // would create Hono's response early and let middleware headers win.
    const inherited = c.newResponse(null).headers.has('cache-control');
    const routes = await load();
    const handler = routes[method];
    const sendFile = takeRoutedFile(c);
    if (sendFile) {
      return sendRoutedFile(c, handler, sendFile);
    }
    const response = await runStorableHandler(c as CloudContext, handler, async () =>
      routeResponse(
        c,
        // Called on the module to keep `this`. A handler's own `call` property rules out `.call()`.
        await callRouteHandler(c as CloudContext, handler, (context) => routes[method](context)),
      ),
    );
    return markRouteResponse(c, response, inherited);
  });
}

export {
  createFileOnlyHandler,
  createPageGetHandler,
  createPageErrorHandler,
  createStaticNotFound,
  createPageMutationHandler,
  createPagesFallback,
  renderDirectoryNotFound,
  createPageRouteMarker,
  markRouteHandler,
} from './pages.ts';

export function createModuleLoader<T>(load: () => Promise<T>, cache = true): () => Promise<T> {
  let module: T | undefined;
  return async () => {
    if (!cache) {
      return load();
    }
    if (!module) {
      module = await load();
    }
    return module;
  };
}
export {
  createAssetFallback,
  isMissingPath,
  missedRequest,
  withMissingPathPages,
  createBindingFilter,
  createWorkerFetch,
  prerenderPathsResponse,
} from './worker.ts';
export { hasRuntimeCredential } from './void-header-boundary.ts';
export { createClientAssetTags, createManifestLoader } from './assets.ts';
export { createSsrFallback, createAssetNotFound } from './pages.ts';
export { buildPrerenderPath } from './prerender-path.ts';
