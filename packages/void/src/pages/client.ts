/// <reference lib="dom" />

import type {
  ActionUrl,
  PageQuery,
  ResolveActionBody,
  ResolveActionParams,
  ResolveActionResult,
  RouteOptions,
  RoutePath,
  RouteQuery,
  RouteUrlInput,
} from 'void/routes';
import { toUrlString, interpolateRouteParams } from '../runtime/routing/route-url.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';
import { withoutUnsetOptions } from '../shared/unset-options.ts';
import { withPageQuery } from './action-key.ts';
import {
  VoidActionError,
  isAbortError,
  isCallSiteActionError,
  isVoidActionError,
} from './action-result.ts';
import type { ActionResult } from './action-result.ts';
import {
  allowUnload,
  confirmLeave,
  hasLeaveGuards,
  hasUnsavedChanges,
  isConfirmingLeave,
  onUnsavedChanges,
} from './leave-confirmation.ts';
import type { LeaveConsent } from './leave-confirmation.ts';
import { createRouterPageReader, isSamePagePath, matchRouterPage } from './match.ts';
import type { RouterPage } from './match.ts';
import { createPageNavigationEngine, mayLeaveWithoutAsking } from './navigation-engine.ts';
import type {
  PageData,
  PageNavigationEngineConfig,
  PageNavigationResource,
  PageNavigationResult,
  VisitOptions,
  VoidRouterAdapter as PageNavigationAdapter,
  PrefetchOptions,
} from './navigation-engine.ts';
import { keepsPageInstance } from './page-identity.ts';
import { submitPlainAction } from './plain-action.ts';
import { createPrefetchScheduler, isConstrainedConnection } from './prefetch-scheduler.ts';
import type { SchedulePrefetch } from './prefetch-scheduler.ts';
import type { LinkPrefetchValue } from './prefetch.ts';
import { keepNamedElementScroll } from './scroll-restoration.ts';
import { deserializePageData, ISLAND_FRONTMATTER_ID } from './serialize.ts';
import {
  createHrefCache,
  currentRouterHref,
  currentRouterUrl,
  committedRouteUrl,
  isSameOrigin,
  pageRequestUrl,
  pageRouteUrl,
  pageUrlQuery,
  prerenderedRouteUrl,
  resolveRenderedPageUrl,
} from './url.ts';

export { getValidationErrors, isModifiedEvent, mergeDataIntoHref } from './adapter-helpers.ts';
export {
  createNavigationStore,
  createStaticNavigationStore,
  type NavigationStore,
  type RouterNavigationStore,
} from './navigation-store.ts';
export {
  createLinkIntentPrefetch,
  getLinkStatus,
  handleLinkClick,
  isLinkActive,
  isLinkPending,
  linkActiveAttributes,
  linkPendingAttributes,
  linkPrefetchStrategies,
  linkStatusAttributes,
  linkStatusEquals,
  observeLinkVisible,
  prefetchLink,
  resolveLinkPrefetchUrl,
  setupLinkPrefetch,
  resolveLink,
  getResolvedLinkStatus,
  matchResolvedLink,
  type BaseLinkProps,
  type LinkActiveAttributes,
  type LinkActiveMatch,
  type LinkNavigateEvent,
  type LinkPendingAttributes,
  type LinkPrefetchValue,
  type LinkPrefetchStrategy,
  type LinkStatus,
  type LinkStatusMatch,
  type LinkStatusOptions,
  type ResolvedLink,
} from './link.ts';
export {
  VoidActionError,
  categorizeActionError,
  isAbortError,
  isCallSiteActionError,
  isVoidActionError,
} from './action-result.ts';
export type { ActionErrorHandlingScope, ActionResult } from './action-result.ts';
export { submitIslandAction, type IslandActionResult } from './island-action.ts';
export { isEqualFormValue } from './form-value-equality.ts';
export {
  createFormController,
  editableFormErrors,
  formHasChanges,
  formReplyFromAction,
  submitIslandForm,
  type FormController,
  type FormReply,
  type FormSnapshot,
} from './form-controller.ts';
export {
  cloneFormValue,
  isFormResetOptions,
  parseFormResetArgs,
  type FormResetOptions,
} from './form-reset.ts';
export { interpolateRouteParams, withoutUnsetOptions };
export { toUrlString };
export { createHrefCache, currentRouterUrl };
export {
  createPageNavigationEngine,
  hasFiles,
  isFile,
  objectToFormData,
} from './navigation-engine.ts';
export type {
  PageNavigationEngine,
  PageNavigationResource,
  PageNavigationResult,
  PrefetchOptions,
  VisitOptions,
} from './navigation-engine.ts';
export { pageNonce } from './page-nonce.ts';
export { latestHotPageModule } from './page-hot.ts';
export type { ClientRoutingRule } from './routing-rules.ts';
export { createLeaveGuard, type LeaveConfirmation, type LeaveGuard } from './leave-confirmation.ts';
export {
  createRouterPageReader,
  matchPage,
  matchRouterPage,
  registerPageMatcher,
} from './match.ts';
export type { MatchPageOptions, PageMatch, RouterPage } from './match.ts';

// --- Types ---

export type NavigationStateType = 'idle' | 'loading' | 'submitting';
export type NavigationMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type NavigationState = {
  state: NavigationStateType;
  location: URL | null;
  method: NavigationMethod | null;
  /**
   * The page the destination matched, known before its data loads. Null while
   * idle and for a destination no page matches. Absent from navigation states
   * an app builds itself.
   */
  page?: RouterPage | null;
};

type QueryUpdater<Previous, Result> = [Result] extends [never]
  ? never
  : (previous: Previous) => Result;

type VisitQueryOptions<Options, Previous> = Options extends { query: infer Query }
  ? { query: Query | QueryUpdater<Previous, Query> }
  : Options extends { query?: infer Query }
    ? {
        query?:
          | Exclude<Query, undefined>
          | QueryUpdater<Previous, Exclude<Query, undefined>>
          | undefined;
      }
    : { query?: undefined };

type RouteVisitDestination<P extends RoutePath = RoutePath> = P extends RoutePath
  ? RouteOptions<P> extends infer Options
    ? { pathname: P } & Omit<Options, 'query'> & VisitQueryOptions<Options, PageQuery<P>>
    : never
  : never;

type RouteVisitInput<P extends RoutePath = RoutePath> = RouteUrlInput | RouteVisitDestination<P>;

export type VoidRouter = {
  _hoverDelay: number;
  /** How Links without a `prefetch` prop prefetch. Absent during SSR. */
  _prefetchDefaultStrategy?: LinkPrefetchValue;
  readonly url: URL;
  /** Lets Links share one parsed URL instead of each copying `url`. */
  _currentHref?(): string;
  readonly path: string;
  /** Raw query string values of the current URL, unparsed. */
  readonly query: URLSearchParams;
  /** Parsed query of the rendered page, read by `usePageQuery()`. */
  readonly _pageQuery?: Record<string, unknown>;
  readonly params: Record<string, string>;
  /**
   * The page the router matched for `url`, after `routing.rewrites`. It follows
   * the URL, not what rendered: it is null only when no page matches the URL, and
   * stays set on `_not-found` or `_error` when that page's loader returns a 404
   * or throws.
   */
  readonly page: RouterPage | null;
  visit<P extends RoutePath = RoutePath>(
    url: RouteVisitInput<P>,
    options?: VisitOptions,
  ): Promise<unknown>;
  refresh(options?: VisitOptions): Promise<unknown>;
  prefetch(url: RouteUrlInput, options?: PrefetchOptions): Promise<unknown>;
  flush(url: RouteUrlInput, method?: string): void;
  flushAll(): void;
  /**
   * Whether the page `prefetch` for `href`'s destination is running or ran within its
   * `cacheFor`. Always false during SSR.
   */
  isPrefetched(href: string): boolean;
  /**
   * The signal of the page prefetch the page reading it was rendered from, including a consumed
   * one-shot prefetch. Absent after a full load.
   */
  readonly prefetchSignal?: AbortSignal;
  /** Stable identity shared by this router's facades and prefetch context factories. */
  readonly prefetchScope?: object;
  readonly _schedulePrefetch?: SchedulePrefetch | undefined;
  /** The browser URL relative Links will navigate from, including during a render. */
  readonly _prefetchBase?: (() => string) | undefined;
};

export type PageUpdateOptions = {
  /**
   * Key the page component's element by this. It changes when the page needs a new instance
   * (a different page component or route params, or `preserveState: false`); layouts keep theirs.
   */
  pageKey: string;
  /** The URL the page renders at until the router reports another through `onRouteChange`. */
  url: string;
  /** Drops the cached page data the page came from, for a page whose render failed. */
  discardPageData(this: void): void;
  /**
   * The signal of the page prefetch this page was rendered from. A router facade for the page
   * returns it as `prefetchSignal`, so the page reads its own signal while it renders.
   */
  prefetchSignal: AbortSignal | undefined;
  /**
   * Aborts when a newer visit starts before this render settles, including a visit that never
   * renders a page, such as an action answered with errors, or when the previous page gets
   * unsaved changes. An adapter that still shows the previous page (React, while the transition
   * is pending) drops this one and resolves `false`. Once the page has replaced the previous
   * one, it may ignore the signal.
   */
  superseded: AbortSignal;
  /**
   * The previous page can have unsaved changes. Resolve only once it is gone, even if a Suspense
   * keeps it on screen, so that `superseded` can still drop this page until then.
   */
  untilPreviousGone: boolean;
};

export type VoidRouterAdapter<Component = unknown> = PageNavigationAdapter & {
  /**
   * Renders a page. The visit commits (history, head, scroll) once the returned promise
   * resolves, so resolve it when the page is on screen. Resolve `false` when a newer page
   * replaced this one before it rendered: the visit then ends without committing.
   */
  applyUpdate(
    pageData: PageData,
    component: Component,
    layouts: Array<Component>,
    options: PageUpdateOptions,
  ): void | boolean | Promise<void | boolean>;
  /**
   * Shows that the destination is loading, for a visit whose page data has not arrived by the
   * next frame. A refresh of the page on screen leaves it there. `ready` settles when the data
   * arrives or the visit ends without it. React suspends on it to show the app's navigation
   * fallback.
   */
  showPending?: ((this: void, ready: Promise<void>) => void) | undefined;
};

export type VoidRouterConfig<Component = unknown> = Omit<
  PageNavigationEngineConfig<Component>,
  'adapter'
> & {
  adapter: VoidRouterAdapter<Component>;
  onRouteChange?: VoidRouterCallbacks['onRouteChange'] | undefined;
  onNavigationChange?: VoidRouterCallbacks['onNavigationChange'] | undefined;
};

/**
 * What a generated client entry passes to an adapter's start function: the router's options
 * without the parts the adapter supplies itself.
 */
export type PagesClientConfig<Component = unknown> = Omit<
  VoidRouterConfig<Component>,
  'adapter' | 'onRouteChange' | 'onNavigationChange'
>;

// Method types keep the bivariant parameter check the callbacks had as optional methods, while
// the properties also accept `undefined`.
type VoidRouterCallbacks = {
  onRouteChange(url: string): void;
  onNavigationChange(navigation: NavigationState): void;
};

function currentUrl(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

function getUrlOrigin(): string {
  return typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
}

/** Relative URLs such as `?page=2` resolve against the current page, as in an anchor. */
function getUrlBase(): string {
  return typeof window === 'undefined' ? 'http://localhost/' : getUrlOrigin() + currentUrl();
}

function toUrl(value: string | URL): URL {
  return value instanceof URL ? new URL(value.href) : new URL(value || '/', getUrlBase());
}

function normalizeUrl(value: RouteUrlInput): string {
  const urlString = toUrlString(value);
  if (urlString.startsWith('#')) {
    return urlString;
  }
  const url = toUrl(urlString);
  return isSameOrigin(url, getUrlOrigin()) ? url.pathname + url.search + url.hash : url.href;
}

type QueryUpdaterDestination = {
  pathname: string;
  params?: Record<string, string | number>;
  queryDefaults?: RouteQuery;
  hash?: string;
  query: (previous: Record<string, unknown>) => RouteQuery;
};

function hasQueryUpdater<P extends RoutePath>(
  value: RouteVisitInput<P>,
): value is RouteVisitInput<P> & QueryUpdaterDestination {
  return (
    typeof value === 'object' &&
    value !== null &&
    !('href' in value) &&
    'pathname' in value &&
    typeof (value as { query?: unknown }).query === 'function'
  );
}

/** Resolve a same-page query updater against the page already on screen. */
function resolveVisitInput<P extends RoutePath>(
  value: RouteVisitInput<P>,
  currentQuery: Record<string, unknown>,
  currentUrl: URL,
  currentPagePattern: string | undefined,
): RouteUrlInput {
  if (!hasQueryUpdater(value)) {
    return value as RouteUrlInput;
  }
  const { pathname, params, queryDefaults, hash, query } = value;
  const target = new URL(toUrlString({ pathname, params } as RouteUrlInput), currentUrl);
  if (
    !isSamePagePath(target.pathname, currentUrl.pathname) ||
    (currentPagePattern !== undefined &&
      publicRoutePattern(pathname) !== publicRoutePattern(currentPagePattern))
  ) {
    throw new TypeError('Query updater in router.visit() can only update the current page.');
  }
  const next = query(currentQuery);
  if (typeof next !== 'object' || next === null || Array.isArray(next)) {
    throw new TypeError('Query updater in router.visit() must return an object.');
  }
  const url = new URL(
    toUrlString({ pathname, params, queryDefaults, hash, query: next } as RouteUrlInput),
    currentUrl,
  );
  // Keep the path as it is in the address bar: `/@alice`, not `/%40alice`. Leave out the host,
  // which is another site's when the address bar's path starts with `//`.
  return currentUrl.pathname + url.search + url.hash;
}

function navigationMethod(method: string): NavigationMethod {
  const normalized = method.toUpperCase();
  if (
    normalized === 'POST' ||
    normalized === 'PUT' ||
    normalized === 'PATCH' ||
    normalized === 'DELETE'
  ) {
    return normalized;
  }
  return 'GET';
}

function navigationStateFor(url: string, method: string): NavigationState {
  const normalized = navigationMethod(method);
  const location = toUrl(url);
  return {
    state: normalized === 'GET' ? 'loading' : 'submitting',
    location,
    method: normalized,
    page: matchRouterPage(location, getUrlOrigin()),
  };
}

export function idleNavigationState(): NavigationState {
  return {
    state: 'idle',
    location: null,
    method: null,
    page: null,
  };
}

export function readPageQuery(router: VoidRouter): Record<string, unknown> {
  return router._pageQuery ?? pageUrlQuery(router.url.href);
}

type PageQueryRecord = Record<PropertyKey, unknown>;

/** A stable query view for adapters that read reactive state through a getter. */
export function createLivePageQuery(getQuery: () => PageQueryRecord): PageQueryRecord {
  // Keep the query record out of framework proxies that reserve some property names.
  // oxlint-disable-next-line quality/no-known-value-widening -- The proxy exposes the dynamic keys of the current query.
  return new Proxy<PageQueryRecord>(
    {},
    {
      get: (_, key) => getQuery()[key],
      has: (_, key) => Reflect.has(getQuery(), key),
      ownKeys: () => Reflect.ownKeys(getQuery()),
      getPrototypeOf: () => Reflect.getPrototypeOf(getQuery()),
      getOwnPropertyDescriptor(_, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(getQuery(), key);
        return descriptor && { ...descriptor, configurable: true };
      },
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
      preventExtensions: () => false,
      setPrototypeOf: () => false,
    },
  );
}

export function createRouterFacade(
  router: VoidRouter,
  getCurrentUrl: () => string,
  getCurrentParams: () => Record<string, string> = () => router.params,
  getCurrentQuery: () => Record<string, unknown> = () => readPageQuery(router),
  getPrefetchSignal: () => AbortSignal | undefined = () => router.prefetchSignal,
  // Query updaters start from this page. An event handler can keep the facade of an older
  // render, whose own URL and query are out of date.
  getShownPage: () => { url: string; query: Record<string, unknown> } = () => ({
    url: getCurrentUrl(),
    query: getCurrentQuery(),
  }),
): VoidRouter {
  const readPage = createRouterPageReader();
  const resolveHref = createHrefCache();
  const pageForUrl = (url: URL): RouterPage | null => {
    const current = router.url;
    // A facade can show a separate page during a transition. For the same
    // page, retain the underlying router's match across query and hash updates.
    return url.protocol === current.protocol &&
      url.host === current.host &&
      url.pathname === current.pathname
      ? router.page
      : readPage(url);
  };
  return {
    prefetchScope: router.prefetchScope,
    _schedulePrefetch: router._schedulePrefetch,
    _prefetchBase: router._prefetchBase,
    get prefetchSignal() {
      return getPrefetchSignal();
    },
    get _hoverDelay() {
      return router._hoverDelay;
    },

    get _prefetchDefaultStrategy() {
      return router._prefetchDefaultStrategy;
    },

    get _pageQuery() {
      return getCurrentQuery();
    },

    get url() {
      return resolveRenderedPageUrl(getCurrentUrl() || '/', router.url);
    },

    _currentHref() {
      return resolveHref(getCurrentUrl() || '/', currentRouterHref(router));
    },

    get path() {
      return this.url.pathname;
    },

    get query() {
      return this.url.searchParams;
    },

    get params() {
      return getCurrentParams();
    },

    get page() {
      return pageForUrl(this.url);
    },

    visit<P extends RoutePath = RoutePath>(url: RouteVisitInput<P>, options: VisitOptions = {}) {
      const shown = getShownPage();
      const shownUrl = new URL(shown.url || '/', router.url);
      return router.visit(
        resolveVisitInput(url, shown.query, shownUrl, pageForUrl(shownUrl)?.pattern),
        options,
      );
    },

    refresh(options = {}) {
      return router.refresh(options);
    },

    prefetch(url, options = {}) {
      return router.prefetch(url, options);
    },

    flush(url, method = 'GET') {
      router.flush(url, method);
    },

    flushAll() {
      router.flushAll();
    },

    isPrefetched(href) {
      return router.isPrefetched(href);
    },
  };
}

export function createSsrRouter(
  url = '/',
  params: Record<string, string> = {},
  requestUrl?: string,
  pageQuery: Record<string, unknown> = pageUrlQuery(url),
): VoidRouter {
  const readPage = createRouterPageReader();
  const resolveHref = createHrefCache();
  const router = {
    _hoverDelay: 75,
    get url() {
      return resolveRenderedPageUrl(url || '/', requestUrl ?? getUrlBase());
    },
    _currentHref() {
      return resolveHref(url || '/', requestUrl ?? getUrlBase());
    },
    get path() {
      return this.url.pathname;
    },
    get query() {
      return this.url.searchParams;
    },
    get _pageQuery() {
      return pageQuery;
    },
    get params() {
      return params;
    },
    get page() {
      return readPage(this.url);
    },
    visit() {
      throw new Error('Void Router: visit() is not available during SSR.');
    },
    refresh() {
      throw new Error('Void Router: refresh() is not available during SSR.');
    },
    prefetch() {
      throw new Error('Void Router: prefetch() is not available during SSR.');
    },
    flush() {
      throw new Error('Void Router: flush() is not available during SSR.');
    },
    flushAll() {
      throw new Error('Void Router: flushAll() is not available during SSR.');
    },
    isPrefetched() {
      return false;
    },
  };

  return router;
}

// --- SSR proxy ---

export const ssrProxy: VoidRouter = createSsrRouter();

/** Refetch the current page in place: same history entry, URL hash, state and scroll. */
export function refreshPage(
  router: Pick<VoidRouter, 'visit'>,
  options: VisitOptions = {},
): Promise<unknown> {
  const { pathname, search, hash } = window.location;
  return router.visit(pageRequestUrl(pathname + search + hash), {
    preserveScroll: true,
    replace: true,
    ...withoutUnsetOptions(options),
    _refresh: true,
  });
}

export async function submitAction<TResult = unknown>(
  router: VoidRouter,
  url: string,
  options: VisitOptions,
  errorOptions?: { throwOnError?: boolean | undefined },
): Promise<ActionResult<PageData | undefined, TResult>> {
  // An action on the page it runs on re-renders that page, so its loader sees the
  // page query and the URL, scroll and history entry stay as they are.
  const page = withPageQuery(url, window.location);
  if (page.preserved) {
    url = page.url;
    options = { ...options, _preservedQuery: page.preserved };
  }
  // A "reload: false" action answers with its result alone. Asking for it costs
  // nothing on servers that re-render instead: they ignore the request.
  let published: { result: TResult } | undefined;
  try {
    const pageData = await router.visit(url, {
      ...options,
      _onActionResult: (result) => {
        published = { result: result as TResult };
      },
    });
    if (
      typeof pageData === 'object' &&
      pageData !== null &&
      'errors' in pageData &&
      pageData.errors
    ) {
      return {
        ok: false,
        error: new VoidActionError({
          body: { errors: pageData.errors as Record<string, string> },
          status: 422,
          statusText: 'Unprocessable Content',
          url,
        }),
      };
    }
    return { ok: true, pageData: pageData as PageData, ...published };
  } catch (error) {
    if (
      isCallSiteActionError(error) ||
      (errorOptions?.throwOnError === false && isVoidActionError(error))
    ) {
      return { ok: false, error };
    }
    throw error;
  }
}

type ActionMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

type HasParams<U extends string> = [ResolveActionParams<U>] extends [never] ? false : true;

type ActionOptions<U extends string> = {
  data?: ResolveActionBody<U> | undefined;
  method?: ActionMethod | undefined;
  preserveScroll?: boolean | undefined;
  /**
   * `false` sends the call as a plain request, outside the router. Calls made this way run
   * side by side instead of aborting each other, and the URL, history, scroll position and
   * page on screen stay as they are. A page, a redirect or a stream the action answers with
   * is dropped, so use it with `reload: false` actions. Defaults to `true`.
   */
  navigate?: boolean | undefined;
} & (HasParams<U> extends true ? { params: ResolveActionParams<U> } : { params?: undefined });

export type ActionClient = {
  setActionRouter(this: void, router: VoidRouter): void;
  action<U extends ActionUrl & string>(
    this: void,
    url: U,
    ...args: HasParams<U> extends true ? [options: ActionOptions<U>] : [options?: ActionOptions<U>]
  ): Promise<ActionResult<PageData | undefined, ResolveActionResult<U>>>;
};

/** Creates an action client with its own router for each framework adapter. */
export function createActionClient(
  defaults: Pick<VisitOptions, '_resolveOnShell'> = {},
): ActionClient {
  let _router: VoidRouter | null = null;

  /** Called during app initialization to store the router instance */
  function setActionRouter(router: VoidRouter): void {
    _router = router;
  }

  /** Programmatic page action call with a router update */
  async function action<U extends ActionUrl & string>(
    url: U,
    ...args: HasParams<U> extends true ? [options: ActionOptions<U>] : [options?: ActionOptions<U>]
  ): Promise<ActionResult<PageData | undefined, ResolveActionResult<U>>> {
    if (!_router) {
      throw new Error('action(): called before router initialization.');
    }

    const options = args[0];
    const data = options?.data;
    const method = options?.method || 'POST';

    const resolvedUrl = interpolateRouteParams(
      url,
      options?.params as Record<string, string> | undefined,
    );
    if (options?.navigate === false) {
      return submitPlainAction<ResolveActionResult<U>>(resolvedUrl, { method, data });
    }
    return submitAction<ResolveActionResult<U>>(_router, resolvedUrl, {
      method,
      data,
      preserveScroll: options?.preserveScroll,
      ...defaults,
    });
  }

  return { action, setActionRouter };
}

// --- createVoidRouter factory ---

/**
 * `resolveOn: 'data'` settles a visit once its page data arrives. The page still renders and
 * commits; a failure after that is reported, since the caller has its result.
 */
function resolveOnData<Component>(
  resource: PageNavigationResource<Component>,
  rendered: Promise<PageData | undefined>,
): Promise<PageData | undefined> {
  let dataSettled = false;
  rendered.catch((error: unknown) => {
    if (dataSettled && !isAbortError(error)) {
      reportError(error);
    }
  });
  return resource.shell.then(
    (result) => {
      dataSettled = true;
      return result?.pageData;
    },
    (error: unknown) => {
      if (
        resource.method.toUpperCase() === 'GET' &&
        !resource.options._resolveOnShell &&
        isAbortError(error)
      ) {
        return undefined;
      }
      throw error;
    },
  );
}

export async function createVoidRouter<Component = unknown>(
  config: VoidRouterConfig<Component>,
): Promise<{
  router: VoidRouter;
  initialPageData: PageData;
  initialComponent: Component;
  initialLayouts: Array<Component>;
  initialPageKey: string;
  /** The URL the first render uses, which matches prerendered HTML. */
  initialRouteUrl: string;
  start(this: void): void;
  /** Publish the browser query after hydration renders, before page mount hooks run. */
  syncInitialUrl(this: void): void;
  commitInitialRender(this: void): void;
  /** Stop navigation if the adapter loses its root before a visit renders. */
  failNavigation(this: void, error: unknown): void;
}> {
  const engine = await createPageNavigationEngine(config);
  const prefetchScheduler = createPrefetchScheduler(
    engine.prefetch,
    (url) =>
      url !== window.location.pathname + window.location.search && !isConstrainedConnection(),
  );
  const { adapter } = config;
  const initialPageData = engine.initialPageData;
  let routeUrl = committedRouteUrl(initialPageData.url, currentUrl());
  // Only server-rendered HTML needs the URL it was built for. A page rendered in the browser
  // (`ssr = false`, or a recovered error boundary) starts at the browser URL.
  const serverRendered = document.getElementById('app')?.getAttribute('data-void-ssr') !== 'false';
  const initialRouteUrl =
    (serverRendered ? prerenderedRouteUrl(initialPageData.url, currentUrl()) : null) ?? routeUrl;
  let routeParams = initialPageData.params ?? {};
  let routeQuery = initialPageData.query ?? {};
  let activeNavigation: PageNavigationResource<Component> | null = null;
  let terminal: { error: unknown } | null = null;
  // The page in the address bar, and the page on screen with its instance key. They differ
  // while a visit has rendered but not committed, and after its commit fails. A page is on
  // screen once the adapter reports it shown, so a visit that never renders keys nothing.
  type RenderedPage = PageNavigationResult<Component> & { key: string };
  let pageKeyGeneration = 0;
  let committedPage: PageNavigationResult<Component> = {
    pageData: initialPageData,
    component: engine.initialComponent,
    layouts: engine.initialLayouts,
  };
  let shownPage: RenderedPage = { ...committedPage, key: String(pageKeyGeneration) };
  // Set when the page on screen is one whose commit failed; the last visit to settle puts
  // the committed page back.
  let failedRender: { preserveState: boolean | undefined } | null = null;
  // The render a newer visit supersedes, until its applyUpdate settles.
  let rendering: {
    controller: AbortController;
    resource: PageNavigationResource<Component> | undefined;
  } | null = null;
  // The route state of the page on screen, while the next page renders with its own.
  let settledRouteUrl = routeUrl;
  const isSettledPath = (url: string) =>
    resolveRenderedPageUrl(url, getUrlBase()).pathname ===
    resolveRenderedPageUrl(settledRouteUrl, getUrlBase()).pathname;
  /**
   * Whether a refresh loads the page on screen. While Back or Forward is loading, it loads the page
   * of their history entry, which can have the same address as the page on screen.
   */
  const refreshesShownPage = (url: string) => !engine.addressIsAhead() && isSettledPath(url);
  const setRouteState = (
    url: string,
    params: Record<string, string> = routeParams,
    query: Record<string, unknown> = routeQuery,
  ) => {
    routeUrl = url;
    settledRouteUrl = url;
    routeParams = params;
    routeQuery = query;
    config.onRouteChange?.(url);
  };
  const setNavigation = (navigation: NavigationState) => {
    config.onNavigationChange?.(navigation);
  };

  /** Renders a page in place of the one on screen; resolves false if it never rendered. */
  async function renderPage(
    page: PageNavigationResult<Component>,
    url: string,
    preserveState: boolean | undefined,
    resource?: PageNavigationResource<Component>,
  ): Promise<boolean> {
    const key = keepsPageInstance(shownPage.pageData, page.pageData, preserveState)
      ? shownPage.key
      : String(++pageKeyGeneration);
    failedRender = null;
    const render = { controller: new AbortController(), resource };
    rendering = render;
    const discardPageData = resource ? discardVisit(resource) : () => {};
    let shown;
    try {
      if (terminal) {
        throw terminal.error;
      }
      shown = await adapter.applyUpdate(page.pageData, page.component, page.layouts, {
        pageKey: key,
        url,
        discardPageData,
        prefetchSignal: page.prefetchSignal,
        superseded: render.controller.signal,
        untilPreviousGone: hasLeaveGuards(),
      });
    } catch (error) {
      discardPageData();
      throw error;
    } finally {
      if (rendering === render) {
        rendering = null;
      }
    }
    if (shown === false) {
      return false;
    }
    shownPage = { ...page, key };
    return true;
  }

  function discardVisit(resource: PageNavigationResource<Component>): () => void {
    return () => {
      resource.dispose();
      engine.flush(resource.fetchUrl);
      // A redirect also cached the page under its destination.
      if (resource.destination.fetchUrl !== resource.fetchUrl) {
        engine.flush(resource.destination.fetchUrl);
      }
    };
  }

  /**
   * Whether a visit would replace the page while it has unsaved changes. The server can still
   * answer with another page, so the visit checks again before it renders.
   */
  function mustAskBefore(target: string, options: VisitOptions): boolean {
    if (
      options.shallow ||
      mayLeaveWithoutAsking(options) ||
      !hasUnsavedChanges(options._leaveConsent)
    ) {
      return false;
    }
    const url = resolveRenderedPageUrl(target, getUrlBase());
    if (options._openDocument || !isSameOrigin(url, getUrlOrigin())) {
      return true;
    }
    // Middleware can serve a page the browser can't match, so the page's own path counts too.
    if (options.preserveState !== false && isSettledPath(target)) {
      return false;
    }
    // Going back to ask first would put the page Back moved to in this page's entry, so its
    // refresh asks before rendering.
    if (options._refresh && !refreshesShownPage(target)) {
      return false;
    }
    const match = engine.matchPage(url.pathname + url.search);
    return !(
      match &&
      keepsPageInstance(
        shownPage.pageData,
        { component: match.id, params: match.params },
        options.preserveState,
      )
    );
  }

  /** The latest way out replaces a visit that is still loading, but never a save. */
  function dropLoadingVisit(): void {
    if (activeNavigation && !activeNavigation.options._onActionResult) {
      rendering?.controller.abort();
      activeNavigation.abort();
    }
  }

  /**
   * The one place anything asks before the page goes away: visits, Back and Forward, refreshes
   * and links the browser follows itself. Asks about what `consent` doesn't cover, and resolves
   * with consent for everything. Puts the address back when the page stays.
   */
  async function askToLeave(
    consent?: LeaveConsent,
    resource?: PageNavigationResource<Component>,
  ): Promise<LeaveConsent | null> {
    const answer = await confirmLeave(consent);
    if (typeof answer !== 'string') {
      return answer;
    }
    // Without an answer, another visit that is running settles the address. If none is, only
    // the component that asked went away.
    const replaced = activeNavigation !== null && activeNavigation !== resource;
    if (answer === 'stay' || !replaced) {
      await engine.returnToShownEntry();
    }
    return null;
  }

  /** Asks before a visit starts, or before the browser follows a link. */
  async function askBeforeVisit(consent?: LeaveConsent): Promise<LeaveConsent | null> {
    // The page may stay, so let its own refresh finish.
    const loading = activeNavigation;
    if (!loading?.options._refresh || !refreshesShownPage(loading.fetchUrl)) {
      dropLoadingVisit();
    }
    await engine.returnToShownEntry();
    return askToLeave(consent);
  }

  /** Asks before a loaded page replaces the one on screen. Resolves null if it must not. */
  async function askBeforeReplacing(
    resource: PageNavigationResource<Component>,
    given: LeaveConsent | undefined,
  ): Promise<LeaveConsent | null> {
    // An open question belongs to another visit, which also settles the address.
    const consent = isConfirmingLeave() ? null : await askToLeave(given, resource);
    if (!consent) {
      resource.dispose();
      return null;
    }
    // Other visits and the app can move the address bar while the question is open, so
    // where it is now decides how this one ends.
    const { entry } = resource;
    if (entry && engine.moveToEntry(entry, resource.url, consent)) {
      resource.dispose();
      return null;
    }
    if (activeNavigation !== resource) {
      // A visit that kept the page, such as a background refresh, ended this one meanwhile.
      // Load the page it led to. Its own request may have been a POST, which must not repeat.
      const { fetchUrl, hash } = resource.destination;
      const { method: _method, data: _data, ...options } = resource.options;
      await router.visit(pageRequestUrl(fetchUrl + hash), { ...options, _leaveConsent: consent });
      return null;
    }
    return consent;
  }

  async function applyNavigationResource(
    resource: PageNavigationResource<Component>,
  ): Promise<PageData | undefined> {
    activeNavigation = resource;
    rendering?.controller.abort();
    setNavigation(navigationStateFor(resource.fetchUrl + resource.hash, resource.method));
    const { showPending } = adapter;
    if (showPending && !(resource.options._refresh && refreshesShownPage(resource.fetchUrl))) {
      let shellSettled = false;
      const ready = resource.shell.then(
        () => {
          shellSettled = true;
        },
        () => {
          shellSettled = true;
        },
      );
      // A cached shell settles before the next paint; show nothing for that visit.
      requestAnimationFrame(() => {
        if (!shellSettled && activeNavigation === resource) {
          showPending(ready);
        }
      });
    }
    try {
      const result = await resource.shell;
      if (!result) {
        return undefined;
      }

      const { pageData } = result;
      const preserveState = resource.options.preserveState;
      // A retained form handles its own validation. A replacement page needs the
      // response errors because the submitting form unmounts.
      const page =
        resource.options._onActionResult &&
        pageData.errors &&
        keepsPageInstance(shownPage.pageData, pageData, preserveState)
          ? { ...result, pageData: { ...pageData, errors: null } }
          : result;
      const url = pageRouteUrl(pageData.url, resource.destination);
      let consent = resource.options._leaveConsent;
      const mustAsk = () =>
        !mayLeaveWithoutAsking(resource.options) &&
        !keepsPageInstance(shownPage.pageData, pageData, preserveState) &&
        hasUnsavedChanges(consent);
      let interrupted = false;

      const renderAndCommit = async (): Promise<boolean> => {
        routeUrl = url;
        routeParams = pageData.params ?? {};
        routeQuery = pageData.query ?? {};
        // The commit decides whether an action keeps scroll, but by then the elements are gone.
        const { preserveScroll = resource.method !== 'GET' } = resource.options;
        const keepElementScroll = preserveScroll ? keepNamedElementScroll() : undefined;
        if (!(await renderPage(page, url, preserveState, resource))) {
          return false;
        }
        const rendered = shownPage;
        try {
          return await resource.commit(keepElementScroll);
        } catch (error) {
          if (shownPage === rendered) {
            failedRender = { preserveState };
          }
          throw error;
        }
      };

      const showPage = async (): Promise<boolean> => {
        const useTransition = resource.options.viewTransition ?? config.viewTransitions;
        if (!useTransition || !document.startViewTransition) {
          return renderAndCommit();
        }
        // The callback runs on a later frame. A newer visit started by then renders instead.
        // The new state is captured once the visit has committed its head and scroll.
        let transitionCommitted = false;
        const transition = document.startViewTransition(async () => {
          if (activeNavigation === resource && !interrupted) {
            transitionCommitted = await renderAndCommit();
          }
        });
        await transition.updateCallbackDone;
        return transitionCommitted;
      };

      // The page on screen stays editable until the next one replaces it: a view transition
      // starts on a later frame, and a Suspense can keep it while the next page waits. An edit
      // until then takes the next page back, and it renders again once they choose to leave.
      let committed = false;
      do {
        if (mustAsk()) {
          const given = await askBeforeReplacing(resource, consent);
          if (!given) {
            return undefined;
          }
          consent = given;
        }
        interrupted = false;
        const stopWatching = onUnsavedChanges(() => {
          if (mustAsk()) {
            interrupted = true;
            rendering?.controller.abort();
          }
        });
        try {
          committed = await showPage();
        } finally {
          stopWatching();
        }
        if (!committed && interrupted) {
          const { params, query } = shownPage.pageData;
          setRouteState(settledRouteUrl, params ?? {}, query ?? {});
        }
      } while (!committed && interrupted && activeNavigation === resource);

      // A newer visit can commit while this page is being applied; its URL stays.
      if (!committed) {
        throw new DOMException('Navigation aborted', 'AbortError');
      }
      committedPage = page;
      if (activeNavigation === resource) {
        setRouteState(
          committedRouteUrl(pageData.url, currentUrl()),
          pageData.params ?? {},
          pageData.query,
        );
      }
      return pageData;
    } catch (error) {
      if (
        resource.method.toUpperCase() === 'GET' &&
        !resource.options._resolveOnShell &&
        isAbortError(error)
      ) {
        return undefined;
      }
      throw error;
    } finally {
      // A same-page hash visit can settle before this one, so no visit may be active.
      const ownsNavigation = activeNavigation === resource;
      if (ownsNavigation || activeNavigation === null) {
        let restored = false;
        if (failedRender && shownPage.pageData !== committedPage.pageData) {
          const { preserveState } = failedRender;
          failedRender = null;
          restored = true;
          const page = committedPage;
          try {
            await renderPage(
              page,
              committedRouteUrl(page.pageData.url, currentUrl()),
              preserveState,
            );
          } catch (error) {
            // The visit already rejects with the history error; keep that one.
            reportError(error);
          }
        }
        const committedUrl = committedRouteUrl(committedPage.pageData.url, currentUrl());
        // A newer visit may have started while the committed page was applied.
        const settled = ownsNavigation && activeNavigation === resource;
        if (settled) {
          activeNavigation = null;
        }
        if (settled || (restored && activeNavigation === null)) {
          // A superseded render may have exposed its params before it was dropped.
          setRouteState(
            committedUrl,
            committedPage.pageData.params ?? {},
            committedPage.pageData.query ?? {},
          );
        }
        if (settled) {
          setNavigation(idleNavigationState());
        }
      }
    }
  }

  async function applyImmediateResource(
    resource: PageNavigationResource<Component>,
  ): Promise<undefined> {
    // A hash or shallow visit renders nothing, so it leaves a loading visit alone: the pending
    // indicator, its view transition and its commit all belong to that visit.
    await resource.shell;
    if (resource.clientOnlyUrl) {
      setRouteState(committedRouteUrl(shownPage.pageData.url, resource.clientOnlyUrl));
    }
    return undefined;
  }

  const readPage = createRouterPageReader();
  const resolveHref = createHrefCache();
  const router: VoidRouter = {
    get prefetchSignal() {
      return shownPage.prefetchSignal;
    },
    prefetchScope: engine.prefetchScope,
    _schedulePrefetch: prefetchScheduler.schedule,
    _prefetchBase() {
      // Only an incoming render precedes its history write. Hydration and rollback
      // use the address bar, which can differ from the canonical page URL.
      const destination = rendering?.resource?.destination;
      return destination ? getUrlOrigin() + destination.fetchUrl : getUrlBase();
    },
    _hoverDelay: engine._hoverDelay,
    _prefetchDefaultStrategy: engine._prefetchDefaultStrategy,

    get url() {
      return resolveRenderedPageUrl(routeUrl || '/', getUrlBase());
    },

    _currentHref() {
      return resolveHref(routeUrl || '/', getUrlBase());
    },

    get path() {
      return this.url.pathname;
    },

    get query() {
      return this.url.searchParams;
    },

    get params() {
      return routeParams;
    },

    get page() {
      return readPage(this.url);
    },

    get _pageQuery() {
      return routeQuery;
    },

    visit<P extends RoutePath = RoutePath>(url: RouteVisitInput<P>, options: VisitOptions = {}) {
      if (terminal) {
        return Promise.reject(terminal.error);
      }
      const target = normalizeUrl(
        resolveVisitInput(url, routeQuery, router.url, router.page?.pattern),
      );
      if (mustAskBefore(target, options)) {
        return askBeforeVisit(options._leaveConsent).then((consent) =>
          consent
            ? router.visit(pageRequestUrl(target), { ...options, _leaveConsent: consent })
            : undefined,
        );
      }
      if (options._openDocument) {
        allowUnload();
        options._openDocument();
        return Promise.resolve(undefined);
      }
      const resource = engine.prepareVisit(target, options);
      if (resource.immediate) {
        return applyImmediateResource(resource);
      }
      const resumePrefetch = prefetchScheduler.pause();
      const rendered = applyNavigationResource(resource).finally(resumePrefetch);
      const visit =
        resource.options.resolveOn === 'data' || resource.options._resolveOnShell
          ? resolveOnData(resource, rendered)
          : rendered;
      // GET visits normally swallow aborts. A failed root must reject both render
      // and data waiters with the original error instead.
      return visit.finally(() => {
        if (terminal) {
          throw terminal.error;
        }
      });
    },

    refresh(options = {}) {
      return refreshPage(router, options);
    },

    prefetch(url, options = {}) {
      return engine.prefetch(normalizeUrl(url), options);
    },

    flush(url, method = 'GET') {
      engine.flush(normalizeUrl(url), method);
    },

    flushAll() {
      engine.flushAll();
    },

    isPrefetched(href) {
      return engine.isPrefetched(href);
    },
  };

  engine.setPopStateHandler((url, options) => {
    void router.visit(pageRequestUrl(url), options);
  });
  engine.setTraversalGuard({
    mustAsk: (url) => mustAskBefore(url, {}),
    askToLeave: () => askToLeave(),
    onHeld: dropLoadingVisit,
    onReturned() {
      // A visit dropped on the way back settled while the address bar showed its destination.
      const { url, params, query } = committedPage.pageData;
      setRouteState(committedRouteUrl(url, currentUrl()), params ?? {}, query ?? {});
    },
  });

  let initialUrlPending = initialRouteUrl !== routeUrl;
  function syncInitialUrl() {
    if (initialUrlPending) {
      initialUrlPending = false;
      config.onRouteChange?.(routeUrl);
    }
  }

  return {
    router,
    initialPageData,
    initialComponent: engine.initialComponent,
    initialLayouts: engine.initialLayouts,
    initialPageKey: shownPage.key,
    initialRouteUrl,
    start: engine.start,
    failNavigation(error) {
      terminal = { error };
      activeNavigation?.abort();
    },
    syncInitialUrl,
    commitInitialRender() {
      engine.commitInitialRender();
      syncInitialUrl();
    },
  };
}

// --- Island hydration ---

export function scheduleHydration(
  el: Element,
  loader: () => Promise<unknown>,
  props: Record<string, unknown>,
  strategy: string,
  hydrateFn: (el: Element, mod: unknown, props: Record<string, unknown>) => void | Promise<void>,
): void {
  const hydrate = () => loader().then((mod) => hydrateFn(el, mod, props));

  if (strategy === 'load') {
    void hydrate();
  } else if (strategy === 'visible') {
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) {
        observer.disconnect();
        void hydrate();
      }
    });
    observer.observe(el);
  } else if (strategy === 'idle') {
    const schedule =
      window.requestIdleCallback?.bind(window) ?? ((cb: () => void) => setTimeout(cb, 1));
    schedule(() => hydrate());
  } else if (strategy.startsWith('media:')) {
    const query = strategy.slice(6);
    const mql = matchMedia(query);
    const check = () => {
      if (mql.matches) {
        mql.removeEventListener('change', check);
        void hydrate();
      }
    };
    mql.addEventListener('change', check);
    check();
  }
}

export function initIslands(
  islands: Record<string, () => Promise<unknown>>,
  hydrateFn: (
    el: Element,
    mod: unknown,
    props: Record<string, unknown>,
    frontmatter: Record<string, unknown>,
  ) => void | Promise<void>,
): void {
  // Islands hydrate as separate roots, so they read the page frontmatter here
  // to match what useFrontmatter() returned during server rendering.
  const frontmatterText = document.getElementById(ISLAND_FRONTMATTER_ID)?.textContent;
  const frontmatter = frontmatterText
    ? deserializePageData<Record<string, unknown>>(frontmatterText)
    : {};
  const hydrate = (el: Element, mod: unknown, props: Record<string, unknown>) =>
    hydrateFn(el, mod, props, frontmatter);
  document.querySelectorAll('[data-island]').forEach((el) => {
    const id = el.getAttribute('data-island');
    if (id === null) {
      return;
    }
    const props = deserializePageData<Record<string, unknown>>(
      el.getAttribute('data-props') || '{}',
    );
    const strategy = el.getAttribute('data-hydrate') || 'load';
    const loader = islands[id];
    if (loader) {
      scheduleHydration(el, loader, props, strategy, hydrate);
    }
  });
}

export {
  changedFormErrorKeys,
  formErrorKeysWithin,
  formErrorMessage,
  formRetryMessage,
  formSubmissionBlocked,
  omitFormErrors,
  scheduleFormRetry,
  type FormErrorPath,
  type FormErrors,
  type FormModel,
  type FormMethod,
  type FormState,
  type FormSubmitOptions,
  type IslandFormState,
} from './form-presentation.ts';

export type { PageError, ErrorPageProps } from './types.ts';
export {
  pageBoundarySlots,
  reportPageError,
  showTerminalPageError,
  type ClientPageBoundary,
} from './boundary-client.ts';
export type { BoundaryManifest } from './boundary-plans.ts';
export { deferredPropError } from './http-exception.ts';
export {
  addClientHead,
  clientHeadOrder,
  type ClientHead,
  type ClientHeadEntry,
} from './head-client.ts';
