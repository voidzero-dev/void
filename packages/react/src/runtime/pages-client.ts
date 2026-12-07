import React, {
  Suspense,
  startTransition,
  use,
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
  useSyncExternalStore,
  useTransition,
} from 'react';
import type { ComponentType } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import {
  createRouterFacade,
  createRouterPageReader,
  createUrlCache,
  currentRouterUrl,
  createPageNavigationEngine,
  idleNavigationState,
  isAbortError,
  isCallSiteActionError,
  matchRouterPage,
  navigationPendingPath,
  refreshPage,
  pageBoundarySlots,
  showTerminalPageError,
  toUrlString,
} from 'void/pages-client';
import type {
  BoundaryManifest,
  ClientRoutingRule,
  PageNavigationEngine,
  PageNavigationResource,
  PageNavigationResult,
  NavigationState,
  VisitOptions,
  VoidRouter,
} from 'void/pages-client';
import type { CacheForResult, LinkPrefetchValue } from 'void/pages-prefetch';
import type { PageObject } from 'void/pages-protocol';
import type { RouteUrlInput } from 'void/routes';
import { setActionRouter } from './action.ts';
import {
  ErrorsContext,
  NavigationStoreContext,
  ParamsContext,
  RouterContext,
  SharedContext,
} from './context.ts';
import type { NavigationStore } from './context.ts';
import { DEFERRED_SHELL_DIGEST } from './deferred-shell.ts';
import { PageErrorBoundary } from './PageErrorBoundary.tsx';

// oxlint-disable-next-line no-explicit-any -- component props are narrowed by generated route types
type ComponentModule = { default: ComponentType<any> };
type ReactPageData = PageObject;
type ReactComponent = ComponentModule['default'];

export type ReactPagesConfig = Readonly<{
  boundaryManifest?: BoundaryManifest;
  dev?: boolean;
  hotPageModule?: (id: string) => ComponentModule | undefined;
  components: Record<string, () => Promise<ComponentModule>>;
  layoutTree: Record<string, Array<string>>;
  routeMeta: Record<string, { island?: boolean; prerender?: boolean; clientProps?: boolean }>;
  /** Page id for a decoded pathname. */
  matchRoute(path: string): string | null;
  /** Like `matchRoute`, with the page's params. */
  /** Loads the prefetch context modules whose factories build each page's `prefetch` context. */
  prefetchContext?: () => Promise<ReadonlyArray<{ default?: unknown }>>;
  routingRules?: ReadonlyArray<ClientRoutingRule>;
  staticPageData: boolean;
  staticPageDataFastPath: boolean;
  viewTransitions: boolean;
  prefetchHoverDelay: number;
  prefetchDefaultCacheFor: CacheForResult;
  prefetchDefaultStrategy?: LinkPrefetchValue;
  cacheVisitedPageData?: boolean;
  scrollRestoration?: boolean;
  /** Show this fallback for client visits whose destination remains pending at the next paint. */
  navigationFallback?: ComponentType<{ initialPageData: PageObject }>;
}>;

export type ReactPagesClient = Readonly<{
  router: VoidRouter;
}>;

type DeferredResource = Promise<unknown>;

type DeferredResourceState =
  | {
      status: 'pending';
      resolve(value: unknown): void;
      reject(error: unknown): void;
    }
  | { status: 'resolved' | 'rejected' };

type ReactPageResource = PageNavigationResource<ReactComponent>;
type ReactNavigationResult = PageNavigationResult<ReactComponent>;

type VisitSettler = {
  resolve(pageData: ReactPageData | undefined): void;
  reject(error: unknown): void;
};

type AppState = {
  resource: ReactPageResource;
  rollbackResource: ReactPageResource | null;
  navigation: NavigationState;
  routeUrl: string;
  pendingId: number | null;
};

type AppAction =
  | {
      type: 'begin';
      resource: ReactPageResource;
      navigation: NavigationState;
    }
  | { type: 'reveal'; resource: ReactPageResource }
  | { type: 'finish'; resource: ReactPageResource; location: string }
  | { type: 'fail'; resource: ReactPageResource; location: string }
  | { type: 'abandon'; resource: ReactPageResource; location: string }
  | { type: 'url'; location: string };

const deferredState = new WeakMap<object, DeferredResourceState>();
const viewTransitionWaiters = new Map<number, () => void>();
const pendingVisitSettlers = new Map<number, VisitSettler>();
const committedResources = new Set<number>();
const EMPTY_PARAMS: Record<string, string> = {};
/** Root router has no page yet; a page-level facade supplies the rendered page's query. */
const EMPTY_QUERY: Record<string, unknown> = {};

let terminalResource: ReactPageResource | null = null;
let activePendingNavigationId: number | null = null;
// The URL the prerendered HTML was rendered with, while it differs from the browser URL. The
// hydration commit clears it before effects run, so effects and later renders read the browser URL.
let prerenderedUrl: string | null = null;
let scheduleVisit:
  | ((url: string, options?: VisitOptions) => Promise<ReactPageData | undefined>)
  | null = null;

// oxlint-disable-next-line quality/no-unknown-returns -- Route-specific deferred payloads travel through the engine without a shared value type.
function createDeferredResource(): DeferredResource {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  deferredState.set(promise, { status: 'pending', resolve, reject });
  return promise;
}

function resolveDeferredResource<T>(ref: T, value: unknown): T {
  if (typeof ref !== 'object' || ref === null) {
    return ref;
  }
  const state = deferredState.get(ref);
  if (state?.status === 'pending') {
    state.resolve(value);
    deferredState.set(ref, { status: 'resolved' });
  }
  return ref;
}

function rejectDeferredResource<T>(ref: T, error: string): T {
  if (typeof ref !== 'object' || ref === null) {
    return ref;
  }
  const state = deferredState.get(ref);
  if (state?.status === 'pending') {
    state.reject(new Error(error));
    deferredState.set(ref, { status: 'rejected' });
  }
  return ref;
}

function isDeferredResourceLoading(ref: unknown): boolean {
  return typeof ref === 'object' && ref !== null && deferredState.get(ref)?.status === 'pending';
}

function currentUrl(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

function normalizeUrl(value: RouteUrlInput): string {
  const urlString = toUrlString(value);
  if (urlString.startsWith('#')) {
    return urlString;
  }
  // Relative URLs such as `?page=2` resolve against the current page, as in an anchor.
  const url = new URL(urlString, window.location.href);
  return url.origin === window.location.origin ? url.pathname + url.search + url.hash : url.href;
}

/** Page data holds a decoded path. Compare it with browser URLs in their encoded form. */
function encodedPageUrl(url: string): string {
  if (!url) {
    return url;
  }
  const parsed = new URL(url, window.location.origin);
  return parsed.pathname + parsed.search;
}

/** Static hosts serve one page at `/a`, `/a/`, `/a.html` and `/a/index.html`. */
function staticPagePath(pathname: string): string {
  let path = pathname;
  if (path.endsWith('/index.html')) {
    path = path.slice(0, -'index.html'.length);
  } else if (path.endsWith('.html')) {
    path = path.slice(0, -'.html'.length);
  }
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/**
 * Static page data serves every query of a path, so its url has no query. Returns the query of
 * fetchUrl when the page data is such data for its path, or null.
 */
function staticVisitQuery(pageUrl: string, fetchUrl: string): string | null {
  if (!pageUrl || pageUrl.includes('?')) {
    return null;
  }
  const queryStart = fetchUrl.indexOf('?');
  const fetchPath = queryStart === -1 ? fetchUrl : fetchUrl.slice(0, queryStart);
  if (staticPagePath(fetchPath) !== staticPagePath(pageUrl)) {
    return null;
  }
  return queryStart === -1 ? '' : fetchUrl.slice(queryStart);
}

/**
 * The URL prerendered HTML was rendered with, when it lacks the visitor's query, or null.
 */
function prerenderedRouteUrl(pageData: ReactPageData): string | null {
  const pageUrl = encodedPageUrl(pageData.url);
  const query = staticVisitQuery(pageUrl, window.location.pathname + window.location.search);
  return query ? pageUrl + window.location.hash : null;
}

function navigationForResource(resource: PageNavigationResource): NavigationState {
  const method = resource.method.toUpperCase();
  const isSubmitting = method !== 'GET';
  const location = new URL(resource.fetchUrl + resource.hash, window.location.origin);
  return {
    state: isSubmitting ? 'submitting' : 'loading',
    location,
    page: matchRouterPage(location, window.location.origin),
    method:
      method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
        ? method
        : 'GET',
  };
}

const hydrationNavigation = idleNavigationState();

function createNavigationStore(initial: NavigationState): NavigationStore & {
  set(navigation: NavigationState): void;
} {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const pendingListeners = new Map<
    string,
    { listeners: Set<() => void>; subscribe: (listener: () => void) => () => void }
  >();
  const notifyPending = (path: string | undefined) => {
    if (path !== undefined) {
      for (const listener of pendingListeners.get(path)?.listeners ?? []) {
        listener();
      }
    }
  };
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => (snapshot.state === 'idle' ? snapshot : hydrationNavigation),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribePending(path) {
      let entry = pendingListeners.get(path);
      if (!entry) {
        const pathListeners = new Set<() => void>();
        const created = {
          listeners: pathListeners,
          subscribe: (listener: () => void) => {
            pathListeners.add(listener);
            return () => {
              pathListeners.delete(listener);
              if (pathListeners.size === 0 && pendingListeners.get(path) === created) {
                pendingListeners.delete(path);
              }
            };
          },
        };
        pendingListeners.set(path, created);
        entry = created;
      }
      return entry.subscribe;
    },
    set(navigation) {
      if (navigation === snapshot) {
        return;
      }
      const previousPath = navigationPendingPath(snapshot);
      snapshot = navigation;
      for (const listener of listeners) {
        listener();
      }
      const nextPath = navigationPendingPath(navigation);
      notifyPending(previousPath);
      if (nextPath !== previousPath) {
        notifyPending(nextPath);
      }
    },
  };
}

function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'begin':
      return {
        resource: state.resource,
        rollbackResource: state.rollbackResource || state.resource,
        pendingId: action.resource.id,
        routeUrl: state.routeUrl,
        navigation: action.navigation,
      };
    case 'reveal':
      if (state.pendingId !== action.resource.id) {
        return state;
      }
      return {
        ...state,
        resource: action.resource,
      };
    case 'finish':
      if (state.pendingId !== action.resource.id) {
        return state;
      }
      return {
        resource: action.resource.immediate ? state.resource : action.resource,
        rollbackResource: null,
        pendingId: null,
        routeUrl: action.location,
        navigation: idleNavigationState(),
      };
    case 'fail':
      if (state.pendingId !== action.resource.id) {
        return state;
      }
      return {
        ...state,
        resource: state.rollbackResource || state.resource,
        rollbackResource: null,
        pendingId: null,
        routeUrl: action.location,
        navigation: idleNavigationState(),
      };
    case 'abandon':
      if (state.pendingId !== action.resource.id) {
        return state;
      }
      return {
        resource: state.rollbackResource || state.resource,
        rollbackResource: null,
        pendingId: null,
        routeUrl: action.location,
        navigation: idleNavigationState(),
      };
    case 'url':
      return { ...state, routeUrl: action.location };
  }
}

function createRouter(engine: PageNavigationEngine<ReactComponent>): VoidRouter {
  const readPage = createRouterPageReader();
  const parseUrl = createUrlCache();
  const router: VoidRouter = {
    prefetchScope: engine.prefetchScope,
    _hoverDelay: engine._hoverDelay,
    _prefetchDefaultStrategy: engine._prefetchDefaultStrategy,
    get url() {
      return new URL(currentUrl(), window.location.origin);
    },
    _currentUrl() {
      return parseUrl(currentUrl(), window.location.origin);
    },
    get path() {
      return this.url.pathname;
    },
    get query() {
      return this.url.searchParams;
    },
    get params() {
      return {};
    },
    get page() {
      return readPage(this.url);
    },
    get _pageQuery() {
      return EMPTY_QUERY;
    },
    visit(url, options = {}) {
      if (!scheduleVisit) {
        return Promise.reject(new Error('router.visit() called before router initialized'));
      }
      return scheduleVisit(normalizeUrl(url), options);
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
  return router;
}

// Memoized so a navigation state update re-renders only the components that read it.
const RouteResource = React.memo(function RouteResource({
  resource,
  onCommit,
  config,
  onFailure,
}: {
  resource: ReactPageResource;
  onCommit: (resource: ReactPageResource, result: ReactNavigationResult) => void;
  config: ReactPagesConfig;
  onFailure: (url: string) => void;
}): React.ReactNode {
  const result = use(resource.shell);
  const outerRouter = React.useContext(RouterContext);
  useLayoutEffect(() => {
    if (result) {
      onCommit(resource, result);
    }
  }, [onCommit, resource, result]);

  const pageData = result?.pageData;
  const pageDataUrl = pageData?.url ?? '';
  const routeParams = pageData?.params ?? EMPTY_PARAMS;
  const routeQuery = pageData?.query ?? EMPTY_QUERY;
  const routeRouter = useMemo(() => {
    if (!outerRouter) {
      throw new Error('pages: Missing router context for the page outlet.');
    }
    const pageUrl = encodedPageUrl(pageDataUrl);
    const pagePath = pageUrl.split('?')[0];
    return createRouterFacade(
      outerRouter,
      () => {
        const outerUrl = currentRouterUrl(outerRouter);
        const outerPath = outerUrl.pathname + outerUrl.search;
        if (outerPath === pageUrl) {
          return outerPath + outerUrl.hash;
        }
        // The bar belongs to this page once its commit has run, since a shallow visit or a
        // failed action moves the query without new page data. A revealing resource has not
        // committed yet, so it keeps reporting the URL its data came from.
        if (
          committedResources.has(resource.id) &&
          staticPagePath(outerUrl.pathname) === staticPagePath(pagePath)
        ) {
          // Keep the page's own path, which static hosts may spell with .html or a slash.
          return pagePath + outerUrl.search + outerUrl.hash;
        }
        // Keep the query of a visit that loaded static page data. The outer URL keeps the hash
        // current after a same-page hash visit; during a reveal it still names the old page.
        const query = staticVisitQuery(pageUrl, resource.fetchUrl);
        if (query !== null) {
          return (
            pageUrl + query + (outerPath === resource.fetchUrl ? outerUrl.hash : resource.hash)
          );
        }
        return pageUrl + resource.hash;
      },
      () => routeParams,
      () => routeQuery,
      () => result?.prefetchSignal,
    );
  }, [
    outerRouter,
    pageDataUrl,
    resource.id,
    resource.fetchUrl,
    resource.hash,
    routeParams,
    routeQuery,
    result,
  ]);

  // Hooks above run on every render, so a resource with no result keeps the hook count.
  if (!result || !pageData) {
    return null;
  }

  const PageComponent = result.component;
  const boundaries = pageBoundarySlots(
    config.boundaryManifest,
    pageData.component,
    config.components,
  );
  const wrap = (element: React.ReactNode, depth: number) =>
    boundaries
      .filter((b) => b.depth === depth)
      .reduce(
        (child, boundary) =>
          React.createElement(
            PageErrorBoundary,
            {
              boundary,
              key: boundary.key,
              generation: resource.id,
              dev: config.dev,
              onFailure: () => {
                onFailure(resource.fetchUrl);
                if (resource.resolvedUrl) {
                  onFailure(resource.resolvedUrl);
                }
              },
            },
            child,
          ),
        element,
      );
  let element: React.ReactNode = React.createElement(PageComponent, pageData.props);
  for (let i = result.layouts.length - 1; i >= 0; i--) {
    const Layout = result.layouts[i];
    element = React.createElement(Layout, null, wrap(element, i + 1));
  }
  element = wrap(element, 0);

  return React.createElement(
    RouterContext.Provider,
    { value: routeRouter },
    React.createElement(
      ParamsContext.Provider,
      { value: routeParams },
      React.createElement(
        SharedContext.Provider,
        { value: pageData.shared ?? {} },
        React.createElement(ErrorsContext.Provider, { value: pageData.errors ?? {} }, element),
      ),
    ),
  );
});

function startViewTransition(
  resource: ReactPageResource,
  reveal: () => void,
  enabled: boolean,
): void {
  if (!enabled || typeof document.startViewTransition !== 'function') {
    reveal();
    return;
  }

  let resolveViewTransition!: () => void;
  const readyForCapture = new Promise<void>((resolve) => {
    resolveViewTransition = resolve;
  });
  viewTransitionWaiters.set(resource.id, resolveViewTransition);
  document.startViewTransition(() => {
    reveal();
    return readyForCapture;
  });
}

function App({
  config,
  engine,
  router,
  viewTransitions,
  navigationFallback: NavigationFallback,
}: {
  config: ReactPagesConfig;
  engine: PageNavigationEngine<ReactComponent>;
  router: VoidRouter;
  viewTransitions: boolean;
  navigationFallback?: ComponentType<{ initialPageData: PageObject }>;
}): React.ReactNode {
  const initialPageData = engine.initialPageData;
  const [hydrated, setHydrated] = useState(prerenderedUrl === null);
  const initialResource = useMemo<ReactPageResource>(
    () => ({
      id: 0,
      url: initialPageData.url || currentUrl(),
      fetchUrl: window.location.pathname + window.location.search,
      hash: window.location.hash,
      method: 'GET',
      options: {},
      immediate: false,
      shell: Promise.resolve({
        pageData: initialPageData,
        component: engine.initialComponent,
        layouts: engine.initialLayouts,
      }),
      abort() {},
      async commit() {
        engine.commitInitialRender();
        const appEl = document.getElementById('app');
        if (!appEl) {
          throw new Error('pages: Missing #app element for Void React pages hydration.');
        }
        appEl.setAttribute('data-hydrated', 'true');
        if (prerenderedUrl !== null) {
          prerenderedUrl = null;
          // A transition waits for Suspense boundaries that are still dehydrated, where an urgent
          // update would replace their server HTML with the fallback. Those boundaries hydrate
          // with the browser URL, so one that renders the query falls back to a client render.
          React.startTransition(() => setHydrated(true));
        }
        return true;
      },
      dispose() {},
    }),
    [engine, initialPageData],
  );
  const [state, dispatch] = useReducer(appReducer, {
    resource: initialResource,
    rollbackResource: null,
    pendingId: null,
    routeUrl: currentUrl(),
    navigation: idleNavigationState(),
  });
  const [isTransitionPending, startTransition] = useTransition();
  const [navigationStore] = useState(() => {
    let snapshot = idleNavigationState();
    const listeners = new Set<() => void>();
    return {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      set(navigation: NavigationState) {
        snapshot = navigation;
        for (const listener of listeners) {
          listener();
        }
      },
    };
  });
  const lastNavigation = useSyncExternalStore(
    navigationStore.subscribe,
    navigationStore.getSnapshot,
    navigationStore.getSnapshot,
  );

  const finishNavigation = useCallback(
    (resource: ReactPageResource, result: ReactNavigationResult) => {
      if (committedResources.has(resource.id)) {
        return;
      }
      committedResources.add(resource.id);
      resource
        .commit()
        .then((committed) => {
          const resolveViewTransition = viewTransitionWaiters.get(resource.id);
          if (resolveViewTransition) {
            viewTransitionWaiters.delete(resource.id);
            resolveViewTransition();
          }
          const visitSettler = pendingVisitSettlers.get(resource.id);
          if (visitSettler) {
            pendingVisitSettlers.delete(resource.id);
            if (committed) {
              visitSettler.resolve(result.pageData);
            } else if (resource.method.toUpperCase() === 'GET') {
              // A newer visit committed first. Settle like any abandoned visit.
              visitSettler.resolve(undefined);
            } else {
              visitSettler.reject(new DOMException('Navigation aborted', 'AbortError'));
            }
          }
          if (!committed) {
            return;
          }
          if (activePendingNavigationId === resource.id) {
            activePendingNavigationId = null;
          }
          dispatch({ type: 'finish', resource, location: currentUrl() });
        })
        .catch((error: unknown) => {
          // The history write failed, so the address bar still shows the committed page.
          // End this visit and show that page again; a newer visit keeps its own state.
          const resolveViewTransition = viewTransitionWaiters.get(resource.id);
          if (resolveViewTransition) {
            viewTransitionWaiters.delete(resource.id);
            resolveViewTransition();
          }
          const visitSettler = pendingVisitSettlers.get(resource.id);
          if (visitSettler) {
            pendingVisitSettlers.delete(resource.id);
            visitSettler.reject(error);
          } else {
            // A data-ready visit has already settled with its result.
            reportError(error);
          }
          if (activePendingNavigationId === resource.id) {
            activePendingNavigationId = null;
          }
          dispatch({ type: 'fail', resource, location: currentUrl() });
        });
    },
    [],
  );

  const schedule = useCallback(
    (url: string, options: VisitOptions = {}) => {
      const prepared = engine.prepareVisit(url, options) as ReactPageResource;
      const resolveOnData =
        prepared.options.resolveOn === 'data' || prepared.options._resolveOnShell;
      if (prepared.immediate) {
        // A hash or shallow visit renders nothing, so it must not take the pending slot from a
        // visit that is still loading. The URL follows a write that succeeded, and the
        // navigation state stays with whatever visit is actually loading.
        if (prepared.clientOnlyUrl) {
          dispatch({ type: 'url', location: prepared.clientOnlyUrl });
        }
        return prepared.shell.then(
          (result) => result?.pageData,
          (error: unknown) => {
            throw error;
          },
        );
      }

      let resolveVisit!: (pageData: ReactPageData | undefined) => void;
      let rejectVisit!: (error: unknown) => void;
      const pagePromise = new Promise<ReactPageData | undefined>((resolve, reject) => {
        resolveVisit = resolve;
        rejectVisit = reject;
      });

      function abandon() {
        if (terminalResource === next) {
          terminalResource = null;
        }
        dispatch({ type: 'abandon', resource: prepared, location: currentUrl() });
      }

      const next: ReactPageResource = {
        ...prepared,
        get resolvedUrl() {
          return prepared.resolvedUrl;
        },
        shell: prepared.shell.then(
          (result) => {
            if (!result) {
              const resolveViewTransition = viewTransitionWaiters.get(prepared.id);
              if (resolveViewTransition) {
                viewTransitionWaiters.delete(prepared.id);
                resolveViewTransition();
              }
              pendingVisitSettlers.delete(prepared.id);
              if (activePendingNavigationId === prepared.id) {
                activePendingNavigationId = null;
              }
              abandon();
              resolveVisit(undefined);
            } else if (resolveOnData) {
              pendingVisitSettlers.delete(prepared.id);
              resolveVisit(result.pageData);
            }
            return result;
          },
          (error: unknown) => {
            const resolveViewTransition = viewTransitionWaiters.get(prepared.id);
            if (resolveViewTransition) {
              viewTransitionWaiters.delete(prepared.id);
              resolveViewTransition();
            }
            pendingVisitSettlers.delete(prepared.id);
            // Public data completion keeps the usual cancellation behavior for GETs.
            const abortingGetVisit =
              prepared.method.toUpperCase() === 'GET' &&
              !prepared.options._resolveOnShell &&
              isAbortError(error);
            if (abortingGetVisit) {
              resolveVisit(undefined);
            } else {
              rejectVisit(error);
            }
            if (activePendingNavigationId === prepared.id) {
              activePendingNavigationId = null;
            }
            if (
              NavigationFallback ||
              resolveOnData ||
              isAbortError(error) ||
              isCallSiteActionError(error)
            ) {
              abandon();
              return undefined;
            }
            dispatch({ type: 'fail', resource: prepared, location: currentUrl() });
            throw error;
          },
        ),
      };
      const navigation = navigationForResource(next);
      navigationStore.set(navigation);

      terminalResource = next;
      pendingVisitSettlers.set(next.id, { resolve: resolveVisit, reject: rejectVisit });
      activePendingNavigationId = next.id;
      dispatch({ type: 'begin', resource: next, navigation });

      if (NavigationFallback) {
        let shellSettled = false;
        let revealed = false;
        const reveal = (settled: boolean) => {
          if (revealed || activePendingNavigationId !== next.id) {
            return;
          }
          revealed = true;
          if (settled) {
            startTransition(() => dispatch({ type: 'reveal', resource: next }));
          } else {
            dispatch({ type: 'reveal', resource: next });
          }
        };
        void next.shell.then((result) => {
          shellSettled = true;
          if (result) {
            reveal(true);
          }
        });
        // A cached shell settles before the next paint. Avoid committing the fallback
        // for that visit, while still revealing it promptly for a network-bound shell.
        requestAnimationFrame(() => {
          if (!shellSettled) {
            reveal(false);
          }
        });
        return pagePromise;
      }

      const reveal = () => {
        startTransition(() => {
          dispatch({ type: 'reveal', resource: next });
        });
      };

      next.shell.then(
        (result) => {
          if (result && activePendingNavigationId === next.id) {
            startViewTransition(next, reveal, options.viewTransition ?? viewTransitions);
          }
        },
        () => {},
      );
      return pagePromise;
    },
    [engine, NavigationFallback, navigationStore, startTransition, viewTransitions],
  );

  useInsertionEffect(() => {
    scheduleVisit = schedule;
    return () => {
      if (scheduleVisit === schedule) {
        scheduleVisit = null;
      }
    };
  }, [schedule]);

  useEffect(() => {
    engine.setPopStateHandler((url, options) => {
      void router.visit(url, options);
    });
  }, [engine, router]);

  const navigationValue = useMemo<NavigationState>(() => {
    if (state.navigation.state !== 'idle' || !isTransitionPending) {
      return state.navigation;
    }
    // Action transitions can delay the reducer's begin and finish updates. Keep
    // the latest destination available synchronously throughout those renders.
    return {
      ...lastNavigation,
      state: 'loading',
    };
  }, [isTransitionPending, lastNavigation, state.navigation]);

  const [navigationState] = useState(() => createNavigationStore(navigationValue));
  useLayoutEffect(() => {
    navigationState.set(navigationValue);
  }, [navigationState, navigationValue]);

  const onRouteFailure = useCallback((url: string) => engine.flush(url), [engine]);

  const routerValue = useMemo(
    () =>
      createRouterFacade(router, () =>
        hydrated ? state.routeUrl : (prerenderedUrl ?? state.routeUrl),
      ),
    [router, state.routeUrl, hydrated],
  );

  return React.createElement(
    RouterContext.Provider,
    { value: routerValue },
    React.createElement(
      NavigationStoreContext.Provider,
      { value: navigationState },
      React.createElement(
        Suspense,
        {
          fallback:
            NavigationFallback && state.pendingId !== null
              ? React.createElement(NavigationFallback, { initialPageData })
              : null,
        },
        React.createElement(RouteResource, {
          resource: state.resource,
          onCommit: finishNavigation,
          config,
          onFailure: onRouteFailure,
        }),
      ),
    ),
  );
}

const onRecoverableError = (error: unknown) => {
  if (
    error &&
    typeof error === 'object' &&
    'digest' in error &&
    error.digest === DEFERRED_SHELL_DIGEST
  ) {
    return;
  }
  if (typeof globalThis.reportError === 'function') {
    globalThis.reportError(error);
  } else {
    console.error(error);
  }
};

export async function startReactPages(config: ReactPagesConfig): Promise<ReactPagesClient> {
  terminalResource = null;
  viewTransitionWaiters.clear();
  pendingVisitSettlers.clear();
  committedResources.clear();
  activePendingNavigationId = null;
  prerenderedUrl = null;

  const engine = await createPageNavigationEngine({
    adapter: {
      createDeferred: createDeferredResource,
      resolveDeferred: resolveDeferredResource,
      rejectDeferred: rejectDeferredResource,
      isLoading: isDeferredResourceLoading,
    },
    components: config.components,
    layoutTree: config.layoutTree,
    routeMeta: config.routeMeta,
    matchRoute: config.matchRoute,
    prefetchContext: config.prefetchContext,
    routingRules: config.routingRules,
    staticPageData: config.staticPageData,
    staticPageDataFastPath: config.staticPageDataFastPath,
    viewTransitions: config.viewTransitions,
    prefetchHoverDelay: config.prefetchHoverDelay,
    prefetchDefaultCacheFor: config.prefetchDefaultCacheFor,
    prefetchDefaultStrategy: config.prefetchDefaultStrategy,
    cacheVisitedPageData: config.cacheVisitedPageData,
    scrollRestoration: config.scrollRestoration,
    boundaryManifest: config.boundaryManifest,
    dev: config.dev,
    hotPageModule: config.hotPageModule,
  }).catch((error: unknown) => {
    showTerminalPageError(undefined, { error, dev: config.dev });
    throw error;
  });
  const router = createRouter(engine);
  setActionRouter(router);

  const appEl = document.getElementById('app');
  if (!appEl) {
    throw new Error('pages: Missing #app element for Void React pages hydration.');
  }

  const isSsr = appEl.getAttribute('data-void-ssr') !== 'false';
  if (isSsr) {
    prerenderedUrl = prerenderedRouteUrl(engine.initialPageData);
  }
  const appRoot = React.createElement(App, {
    config,
    engine,
    router,
    viewTransitions: config.viewTransitions,
    navigationFallback: config.navigationFallback,
  });
  startTransition(() => {
    // Without these, a render failure no boundary catches leaves the page blank, with or
    // without _error files.
    const rootOptions = {
      onRecoverableError,
      // Void's boundaries report what they catch through reportError(). React would
      // log it a second time.
      onCaughtError: (error: unknown, info: { errorBoundary?: unknown }) => {
        if (!(info.errorBoundary instanceof PageErrorBoundary)) {
          console.error(error);
        }
      },
      onUncaughtError: (error: unknown) => {
        const resource = terminalResource;
        if (resource) {
          resource.dispose();
          engine.flush(resource.fetchUrl);
          engine.flush(resource.resolvedUrl ?? resource.fetchUrl);
        }
        for (const settler of pendingVisitSettlers.values()) {
          settler.reject(error);
        }
        pendingVisitSettlers.clear();
        for (const resolve of viewTransitionWaiters.values()) {
          resolve();
        }
        viewTransitionWaiters.clear();
        activePendingNavigationId = null;
        showTerminalPageError(
          resource ? (resource.resolvedUrl ?? resource.fetchUrl + resource.hash) : currentUrl(),
          { error, dev: config.dev },
        );
      },
    };
    if (!isSsr) {
      createRoot(appEl, rootOptions).render(appRoot);
    } else {
      hydrateRoot(appEl, appRoot, rootOptions);
    }
  });
  engine.start();

  return { router };
}
