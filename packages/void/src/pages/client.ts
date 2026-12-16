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
import { toUrlString } from '../runtime/routing/route-url.ts';
import { interpolateRouteParams } from '../runtime/routing/route-url.ts';
import { withPageQuery } from './action-key.ts';
import {
  VoidActionError,
  isAbortError,
  isCallSiteActionError,
  isVoidActionError,
} from './action-result.ts';
import type { ActionResult } from './action-result.ts';
import { createRouterPageReader, matchRouterPage } from './match.ts';
import type { RouterPage } from './match.ts';
import { createPageNavigationEngine } from './navigation-engine.ts';
import type {
  PageData,
  PageNavigationEngineConfig,
  PageNavigationResult,
  VisitOptions,
  VoidRouterAdapter as PageNavigationAdapter,
  PrefetchOptions,
} from './navigation-engine.ts';
import type { LinkPrefetchValue } from './prefetch.ts';
import { deserializePageData, ISLAND_FRONTMATTER_ID } from './serialize.ts';
import { isSameOrigin, pageUrlQuery } from './url.ts';

export { getValidationErrors, isModifiedEvent, mergeDataIntoHref } from './adapter-helpers.ts';
export {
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
  cloneFormValue,
  isFormResetOptions,
  parseFormResetArgs,
  type FormResetOptions,
} from './form-reset.ts';
export { interpolateRouteParams };
export { toUrlString };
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
        query?: Exclude<Query, undefined> | QueryUpdater<Previous, Exclude<Query, undefined>>;
      }
    : { query?: never };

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
  /** The rendered visit's page prefetch, including a consumed one-shot prefetch. */
  readonly prefetchSignal?: AbortSignal;
  /** Stable identity shared by this router's facades and prefetch context factories. */
  readonly prefetchScope?: object;
};

export type VoidRouterAdapter = PageNavigationAdapter & {
  applyUpdate(
    pageData: PageData,
    component: unknown,
    layouts: Array<unknown>,
    options: { preserveState: boolean },
  ): void | Promise<void>;
};

export type VoidRouterConfig = Omit<PageNavigationEngineConfig, 'adapter'> & {
  adapter: VoidRouterAdapter;
  onRouteChange?(url: string): void;
  onNavigationChange?(navigation: NavigationState): void;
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
): RouteUrlInput {
  if (!hasQueryUpdater(value)) {
    return value as RouteUrlInput;
  }
  const { pathname, params, queryDefaults, hash, query } = value;
  const destination = { pathname, params, queryDefaults, hash } as RouteUrlInput;
  const target = new URL(toUrlString(destination), currentUrl);
  if (target.pathname !== currentUrl.pathname) {
    throw new TypeError('Query updater in router.visit() can only update the current page.');
  }
  const next = query(currentQuery);
  if (typeof next !== 'object' || next === null || Array.isArray(next)) {
    throw new TypeError('Query updater in router.visit() must return an object.');
  }
  return {
    pathname,
    ...(params === undefined ? {} : { params }),
    ...(hash === undefined ? {} : { hash }),
    ...(queryDefaults === undefined ? {} : { queryDefaults }),
    query: next,
  } as RouteUrlInput;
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
): VoidRouter {
  const readPage = createRouterPageReader();
  return {
    prefetchScope: router.prefetchScope,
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
      return new URL(getCurrentUrl() || '/', router.url);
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
      const url = this.url;
      const current = router.url;
      // A facade can show a separate page during a transition. For the same
      // page, retain the underlying router's match across query and hash updates.
      return url.protocol === current.protocol &&
        url.host === current.host &&
        url.pathname === current.pathname
        ? router.page
        : readPage(url);
    },

    visit<P extends RoutePath = RoutePath>(url: RouteVisitInput<P>, options: VisitOptions = {}) {
      return router.visit(
        resolveVisitInput(url, getCurrentQuery(), new URL(getCurrentUrl() || '/', router.url)),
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
  const router = {
    _hoverDelay: 75,
    get url() {
      return new URL(url || '/', requestUrl ?? getUrlBase());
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
  return router.visit(pathname + search + hash, {
    preserveState: true,
    preserveScroll: true,
    replace: true,
    ...options,
    _refresh: true,
  });
}

export async function submitAction<TResult = unknown>(
  router: VoidRouter,
  url: string,
  options: VisitOptions,
  errorOptions?: { throwOnError?: boolean },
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
  data?: ResolveActionBody<U>;
  method?: ActionMethod;
  preserveScroll?: boolean;
} & (HasParams<U> extends true ? { params: ResolveActionParams<U> } : { params?: never });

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

export async function createVoidRouter(config: VoidRouterConfig): Promise<{
  router: VoidRouter;
  initialPageData: PageData;
  initialComponent: unknown;
  initialLayouts: Array<unknown>;
  start(): void;
  commitInitialRender(): void;
}> {
  const engine = await createPageNavigationEngine(config);
  let routeUrl = currentUrl();
  let routeParams = engine.initialPageData.params ?? {};
  let routeQuery = engine.initialPageData.query ?? {};
  let activeNavigationId: number | null = null;
  // The page in the address bar, and the page on screen. They differ while a visit has
  // rendered but not committed, and after its commit fails.
  type RenderedPage = PageNavigationResult;
  let committedPage: RenderedPage = {
    pageData: engine.initialPageData,
    component: engine.initialComponent,
    layouts: engine.initialLayouts,
  };
  let renderedPage = committedPage;
  // Set when the page on screen is one whose commit failed; the last visit to settle puts
  // the committed page back.
  let failedRender: { preserveState: boolean } | null = null;
  const setRouteState = (
    url: string,
    params: Record<string, string> = routeParams,
    query: Record<string, unknown> = routeQuery,
  ) => {
    routeUrl = url;
    routeParams = params;
    routeQuery = query;
    config.onRouteChange?.(url);
  };
  const setNavigation = (navigation: NavigationState) => {
    config.onNavigationChange?.(navigation);
  };

  async function applyNavigationResource(resource: ReturnType<typeof engine.prepareVisit>) {
    // A hash or shallow visit renders nothing, so it leaves a loading visit alone: the pending
    // indicator, its view transition and its commit all belong to that visit.
    if (resource.immediate) {
      await resource.shell;
      if (resource.clientOnlyUrl) {
        setRouteState(resource.clientOnlyUrl);
      }
      return undefined;
    }

    activeNavigationId = resource.id;
    setNavigation(navigationStateFor(resource.fetchUrl + resource.hash, resource.method));
    try {
      const result = await resource.shell;
      if (!result) {
        return undefined;
      }

      const commitUrl = result.pageData.url || resource.fetchUrl + resource.hash;
      setRouteState(commitUrl, result.pageData.params ?? {}, result.pageData.query);

      const preserveState = resource.options.preserveState ?? resource.method !== 'GET';
      const applyUpdate = () => {
        renderedPage = result;
        failedRender = null;
        return config.adapter.applyUpdate(result.pageData, result.component, result.layouts, {
          preserveState,
        });
      };

      let applied = true;
      const useTransition = resource.options.viewTransition ?? config.viewTransitions;
      if (useTransition && document.startViewTransition) {
        // The callback runs on a later frame. A newer visit started by then renders instead.
        const transition = document.startViewTransition(() => {
          if (activeNavigationId !== resource.id) {
            applied = false;
            return;
          }
          return applyUpdate();
        });
        await transition.updateCallbackDone;
      } else {
        await applyUpdate();
      }

      // A newer visit can commit while this page is being applied; its URL stays.
      let committed = false;
      if (applied) {
        try {
          committed = await resource.commit();
        } catch (error) {
          if (renderedPage === result) {
            failedRender = { preserveState };
          }
          throw error;
        }
      }
      if (!committed) {
        throw new DOMException('Navigation aborted', 'AbortError');
      }
      committedPage = result;
      if (renderedPage === result) {
        failedRender = null;
      }
      if (activeNavigationId === resource.id) {
        setRouteState(currentUrl(), result.pageData.params ?? {}, result.pageData.query);
      }
      return result.pageData;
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
      const ownsNavigation = activeNavigationId === resource.id;
      const routeUrl = currentUrl();
      if (ownsNavigation || activeNavigationId === null) {
        let restored = false;
        if (failedRender && renderedPage !== committedPage) {
          const { preserveState } = failedRender;
          failedRender = null;
          renderedPage = committedPage;
          restored = true;
          const page = committedPage;
          try {
            await config.adapter.applyUpdate(page.pageData, page.component, page.layouts, {
              preserveState,
            });
          } catch (error) {
            // The visit already rejects with the history error; keep that one.
            reportError(error);
          }
        }
        // A newer visit may have started while the committed page was applied.
        if (ownsNavigation && activeNavigationId === resource.id) {
          activeNavigationId = null;
          setRouteState(
            routeUrl,
            restored ? (committedPage.pageData.params ?? {}) : undefined,
            restored ? committedPage.pageData.query : undefined,
          );
          setNavigation(idleNavigationState());
        } else if (restored && activeNavigationId === null) {
          setRouteState(
            routeUrl,
            committedPage.pageData.params ?? {},
            committedPage.pageData.query,
          );
        }
      }
    }
  }

  const readPage = createRouterPageReader();
  const router: VoidRouter = {
    get prefetchSignal() {
      return renderedPage.prefetchSignal;
    },
    prefetchScope: engine.prefetchScope,
    _hoverDelay: engine._hoverDelay,
    _prefetchDefaultStrategy: engine._prefetchDefaultStrategy,

    get url() {
      return toUrl(routeUrl);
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
      const resource = engine.prepareVisit(
        normalizeUrl(resolveVisitInput(url, routeQuery, router.url)),
        options,
      );
      return applyNavigationResource(resource);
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
    void router.visit(url, options);
  });

  return {
    router,
    initialPageData: engine.initialPageData,
    initialComponent: engine.initialComponent,
    initialLayouts: engine.initialLayouts,
    start: engine.start,
    commitInitialRender: engine.commitInitialRender,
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
  clientPageError,
  showTerminalPageError,
  type ClientPageBoundary,
} from './boundary-client.ts';
export type { BoundaryManifest } from './boundary-plans.ts';
export {
  addClientHead,
  clientHeadOrder,
  type ClientHead,
  type ClientHeadEntry,
} from './head-client.ts';
