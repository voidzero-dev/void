import React, {
  Suspense,
  startTransition,
  use,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  useTransition,
} from 'react';
import type { ComponentType, Dispatch, SetStateAction } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import {
  createRouterFacade,
  createVoidRouter,
  deferredPropError,
  idleNavigationState,
  pageBoundarySlots,
  showTerminalPageError,
} from 'void/pages-client';
import type {
  NavigationState,
  PagesClientConfig,
  PageUpdateOptions,
  VoidRouter,
} from 'void/pages-client';
import type { PageObject } from 'void/pages-protocol';
import { setActionRouter } from './action.ts';
import { ErrorsContext, ParamsContext, RouterContext, SharedContext } from './context.ts';
import { DEFERRED_SHELL_DIGEST } from './deferred-shell.ts';
import { PageErrorBoundary } from './PageErrorBoundary.tsx';
import { RouterNavigationProvider } from './use-navigation.ts';

// oxlint-disable-next-line no-explicit-any -- component props are narrowed by generated route types
type ReactComponent = ComponentType<any>;

export type ReactPagesConfig = PagesClientConfig<ReactComponent> &
  Readonly<{
    /** Show this fallback for client visits whose destination remains pending at the next paint. */
    navigationFallback?: ComponentType<{ initialPageData: PageObject }> | undefined;
  }>;

export type ReactPagesClient = Readonly<{
  router: VoidRouter;
}>;

/** A page the router asked React to render. */
type RenderedReactPage = Readonly<{
  pageData: PageObject;
  component: ReactComponent;
  layouts: ReadonlyArray<ReactComponent>;
  /** Keys the page element; a new key mounts a new instance. */
  key: string;
  /** Resets the page's error boundaries on each update. */
  generation: number;
  discardPageData(this: void): void;
  /** The page prefetch it was rendered from, which its router facade reports. */
  prefetchSignal: AbortSignal | undefined;
}>;

/** What the app shows: a page, the URL it renders at, and a visit React suspends on. */
type ReactPagesView = Readonly<{
  page: RenderedReactPage;
  url: string;
  pending: Promise<void> | null;
}>;

type DeferredResource = Promise<unknown>;

type DeferredResourceState =
  | {
      status: 'pending';
      resolve(value: unknown): void;
      reject(error: unknown): void;
    }
  | { status: 'resolved' | 'rejected' };

const deferredState = new WeakMap<object, DeferredResourceState>();
const EMPTY_PARAMS: Record<string, string> = {};
const EMPTY_QUERY: Record<string, unknown> = {};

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

function rejectDeferredResource<T>(ref: T, error: string, status?: number): T {
  if (typeof ref !== 'object' || ref === null) {
    return ref;
  }
  const state = deferredState.get(ref);
  if (state?.status === 'pending') {
    state.reject(deferredPropError(error, status));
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

/**
 * The navigation state hooks read. Action transitions can delay React updates made inside
 * them, including a visit's start and end; keep the latest destination available
 * synchronously throughout those renders.
 */
function createLatestNavigationStore() {
  let snapshot = idleNavigationState();
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (navigation: NavigationState) => {
      snapshot = navigation;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

// A prerendered page hydrates with the URL its HTML was built for. Its hydration commit moves it
// to the browser URL in a transition, which renders after the page's mount effects run. Until the
// next route change, the router that page reads reports the browser URL, so those effects see the
// visitor's query.
let hydratedRoute: { page: RenderedReactPage; url: string } | null = null;

function renderedRouteUrl(page: RenderedReactPage, url: string): string {
  return hydratedRoute?.page === page ? hydratedRoute.url : url;
}

// Memoized so a navigation state update re-renders only the components that read it.
const RouteView = React.memo(function RouteView({
  view,
  getShownPage,
  onRendered,
  onHydrated,
  config,
}: {
  view: ReactPagesView;
  getShownPage: () => { url: string; query: Record<string, unknown> };
  onRendered: (view: ReactPagesView) => void;
  onHydrated: () => void;
  config: ReactPagesConfig;
}): React.ReactNode {
  // A visit still loading at the next paint suspends here, so the navigation fallback shows
  // while the page on screen stays mounted.
  if (view.pending) {
    use(view.pending);
  }
  const { page, url } = view;
  const outerRouter = React.useContext(RouterContext);
  // Record the commit before a child's layout effect can start another visit.
  useInsertionEffect(() => {
    onRendered(view);
  }, [onRendered, view]);
  useLayoutEffect(onHydrated, [onHydrated]);

  const { pageData } = page;
  const routeParams = pageData.params ?? EMPTY_PARAMS;
  const routeQuery = pageData.query ?? EMPTY_QUERY;
  const routeRouter = useMemo(() => {
    if (!outerRouter) {
      throw new Error('pages: Missing router context for the page outlet.');
    }
    // Each page reads the URL it rendered with, so the page leaving during a transition keeps
    // its own until the next one commits.
    return createRouterFacade(
      outerRouter,
      () => renderedRouteUrl(page, url),
      () => routeParams,
      () => routeQuery,
      () => page.prefetchSignal,
      getShownPage,
    );
  }, [outerRouter, page, url, routeParams, routeQuery, getShownPage]);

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
              generation: page.generation,
              dev: config.dev,
              onFailure: page.discardPageData,
            },
            child,
          ),
        element,
      );
  let element: React.ReactNode = React.createElement(page.component, {
    ...pageData.props,
    key: page.key,
  });
  for (let i = page.layouts.length - 1; i >= 0; i--) {
    const Layout = page.layouts[i];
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

/** How the router reaches React state, registered once the app has mounted. */
type ReactPagesBridge = {
  setView: Dispatch<SetStateAction<ReactPagesView>>;
  setNavigation: Dispatch<SetStateAction<NavigationState>>;
  /** Starts a transition that `useNavigation()` reports as loading. */
  startRevealTransition: (reveal: () => void) => void;
};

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
  const { navigationFallback, ...routerConfig } = config;
  let bridge: ReactPagesBridge | null = null;
  // Router updates before the app mounts change the view it starts with.
  let initialView: ReactPagesView | null = null;
  let initialNavigation = idleNavigationState();
  const latestNavigation = createLatestNavigationStore();
  let pageGeneration = 0;
  // The page whose render the router waits for before committing its visit.
  let pendingRender: {
    page: RenderedReactPage;
    url: string;
    resolve(this: void, rendered: boolean): void;
    reject(error: unknown): void;
  } | null = null;
  // The ready promise of a visit whose fallback is showing.
  let shownPending: Promise<void> | null = null;

  const updateView = (change: (view: ReactPagesView) => ReactPagesView, transition = false) => {
    if (!bridge) {
      if (initialView) {
        initialView = change(initialView);
      }
      return;
    }
    const { setView, startRevealTransition } = bridge;
    if (transition) {
      startRevealTransition(() => setView(change));
    } else {
      setView(change);
    }
  };

  const {
    router,
    initialPageData,
    initialComponent,
    initialLayouts,
    initialPageKey,
    initialRouteUrl,
    start,
    commitInitialRender,
    failNavigation,
  } = await createVoidRouter<ReactComponent>({
    ...routerConfig,
    adapter: {
      createDeferred: createDeferredResource,
      resolveDeferred: resolveDeferredResource,
      rejectDeferred: rejectDeferredResource,
      isLoading: isDeferredResourceLoading,
      applyUpdate(pageData, component, layouts, options: PageUpdateOptions) {
        // A newer page replaces one whose transition has not committed; React may never render it.
        pendingRender?.resolve(false);
        const page: RenderedReactPage = {
          pageData,
          component,
          layouts,
          key: options.pageKey,
          generation: ++pageGeneration,
          discardPageData: options.discardPageData,
          prefetchSignal: options.prefetchSignal,
        };
        // Over a fallback the page replaces it at once; otherwise the current page stays until
        // the next one is ready.
        const transition = shownPending === null;
        shownPending = null;
        return new Promise<boolean>((resolve, reject) => {
          pendingRender = { page, url: options.url, resolve, reject };
          // A newer visit replaces this one while the page on screen stays, even one that renders
          // nothing (an action answered with errors). Put that page back, so the pending
          // transition never reveals this one: the view queue now ends with it.
          options.superseded.addEventListener(
            'abort',
            () => {
              if (pendingRender?.page !== page) {
                return;
              }
              pendingRender = null;
              shownPending = null;
              updateView(() => ({ ...viewOnScreen, pending: null }));
              resolve(false);
            },
            { once: true },
          );
          updateView(() => ({ page, url: options.url, pending: null }), transition);
        });
      },
      ...(navigationFallback && {
        showPending(ready: Promise<void>) {
          shownPending = ready;
          updateView((view) => ({ ...view, pending: ready }));
          void ready.then(() => {
            if (shownPending === ready) {
              shownPending = null;
            }
            updateView((view) => (view.pending === ready ? { ...view, pending: null } : view));
          });
        },
      }),
    },
    onRouteChange(url) {
      hydratedRoute = committingHydration ? { page: initialPage, url } : null;
      // React can replay this update over a suspended transition to another page.
      const { page } = viewOnScreen;
      viewOnScreen = { ...viewOnScreen, url };
      updateView((view) => (view.page !== page || view.url === url ? view : { ...view, url }));
    },
    onNavigationChange(navigation) {
      if (navigation.state !== 'idle') {
        latestNavigation.set(navigation);
      }
      if (bridge) {
        bridge.setNavigation(navigation);
      } else {
        initialNavigation = navigation;
      }
    },
  }).catch((error: unknown) => {
    showTerminalPageError(undefined, { error, dev: config.dev });
    throw error;
  });
  setActionRouter(router);

  const initialPage: RenderedReactPage = {
    pageData: initialPageData,
    component: initialComponent,
    layouts: initialLayouts,
    key: initialPageKey,
    generation: 0,
    discardPageData() {},
    prefetchSignal: undefined,
  };
  initialView = { page: initialPage, url: initialRouteUrl, pending: null };
  // The view React last committed, at the URL the router last reported for it.
  let viewOnScreen = initialView;

  const appEl = document.getElementById('app');
  if (!appEl) {
    throw new Error('pages: Missing #app element for Void React pages hydration.');
  }

  let initialRenderCommitted = false;
  let committingHydration = false;
  const getShownPage = () => ({
    url: renderedRouteUrl(viewOnScreen.page, viewOnScreen.url),
    query: viewOnScreen.page.pageData.query ?? EMPTY_QUERY,
  });
  const onRendered = (view: ReactPagesView) => {
    viewOnScreen = view;
    const { page } = view;
    if (pendingRender?.page === page) {
      const { resolve } = pendingRender;
      pendingRender = null;
      resolve(true);
    }
  };
  const onHydrated = () => {
    if (viewOnScreen.page === initialPage && !initialRenderCommitted) {
      initialRenderCommitted = true;
      appEl.setAttribute('data-hydrated', 'true');
      // A transition waits for Suspense boundaries that are still dehydrated, where an urgent
      // update would replace their server HTML with the fallback. Those boundaries hydrate
      // with the browser URL, so one that renders the query falls back to a client render.
      committingHydration = true;
      startTransition(commitInitialRender);
      committingHydration = false;
    }
  };

  const NavigationFallback = navigationFallback;

  function App(): React.ReactNode {
    const [view, setView] = useState(
      () => initialView ?? { page: initialPage, url: initialRouteUrl, pending: null },
    );
    const [navigation, setNavigation] = useState(initialNavigation);
    const [isTransitionPending, startRevealTransition] = useTransition();
    const lastNavigation = useSyncExternalStore(
      latestNavigation.subscribe,
      latestNavigation.getSnapshot,
      latestNavigation.getSnapshot,
    );

    useInsertionEffect(() => {
      bridge = { setView, setNavigation, startRevealTransition };
      return () => {
        bridge = null;
      };
    }, [startRevealTransition]);

    const navigationValue = useMemo<NavigationState>(() => {
      if (navigation.state !== 'idle' || !isTransitionPending) {
        return navigation;
      }
      return { ...lastNavigation, state: 'loading' };
    }, [isTransitionPending, lastNavigation, navigation]);

    const routerValue = useMemo(
      () =>
        createRouterFacade(
          router,
          () => renderedRouteUrl(view.page, view.url),
          undefined,
          undefined,
          undefined,
          getShownPage,
        ),
      [view.page, view.url],
    );

    return React.createElement(
      RouterContext.Provider,
      { value: routerValue },
      React.createElement(
        RouterNavigationProvider,
        { value: navigationValue },
        React.createElement(
          Suspense,
          {
            fallback:
              NavigationFallback && navigation.state !== 'idle'
                ? React.createElement(NavigationFallback, { initialPageData })
                : null,
          },
          React.createElement(RouteView, { view, getShownPage, onRendered, onHydrated, config }),
        ),
      ),
    );
  }

  const isSsr = appEl.getAttribute('data-void-ssr') !== 'false';
  const appRoot = React.createElement(App);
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
        failNavigation(error);
        const failed = pendingRender;
        pendingRender = null;
        let url = currentUrl();
        if (failed) {
          // The router drops the visit's page data and rejects the visit.
          failed.reject(error);
          url = failed.url;
        } else if (viewOnScreen.page !== initialPage) {
          viewOnScreen.page.discardPageData();
          url = viewOnScreen.url;
        }
        showTerminalPageError(url, { error, dev: config.dev });
      },
    };
    if (!isSsr) {
      createRoot(appEl, rootOptions).render(appRoot);
    } else {
      hydrateRoot(appEl, appRoot, rootOptions);
    }
  });
  start();

  return { router };
}
