import {
  batch,
  createComponent,
  createMemo,
  createSignal,
  mergeProps,
  onMount,
  untrack,
} from 'solid-js';
import type { Component, JSX } from 'solid-js';
import { createMutable } from 'solid-js/store';
import { hydrate, render } from 'solid-js/web';
import {
  createLivePageQuery,
  createRouterFacade,
  createVoidRouter,
  deferredPropError,
  idleNavigationState,
  pageBoundarySlots,
  showTerminalPageError,
} from 'void/pages-client';
import type { PagesClientConfig, VoidRouter } from 'void/pages-client';
import { setActionRouter } from './action.ts';
import {
  ErrorsContext,
  NavigationContext,
  ParamsContext,
  RouterContext,
  SharedContext,
} from './context.ts';
import { PageErrorBoundary } from './PageErrorBoundary.ts';

// oxlint-disable-next-line no-explicit-any -- component props are narrowed by generated route types
type SolidComponent = Component<any>;
type DeferredValue = { value: unknown; loading: boolean; error: Error | null };
type CurrentPage = { component: SolidComponent | null; id?: string; key?: string };

export type SolidPagesConfig = PagesClientConfig<SolidComponent>;

// Pages and layouts keep the objects returned by useShared() and useParams()
// across navigations, so update them in place.
function replaceInPlace(target: Record<string, unknown>, next: object | null | undefined) {
  const values = next ?? {};
  // Keep unchanged keys so their reactive subscribers stay idle.
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(values, key)) {
      delete target[key];
    }
  }
  Object.assign(target, values);
}

/** Start the client router and hydrate the Solid app the server rendered. */
export async function startSolidPages(config: SolidPagesConfig): Promise<{ router: VoidRouter }> {
  const dev = !!config.dev;
  // A new page object re-creates the page; props alone update it in place.
  const [page, setPage] = createSignal<CurrentPage>({ component: null });
  const [pageProps, setPageProps] = createSignal<Record<string, unknown>>({});
  const [boundaryGeneration, setBoundaryGeneration] = createSignal(0);
  const [layouts, setLayouts] = createSignal<Array<SolidComponent>>([]);
  const shared = createMutable<Record<string, unknown>>({});
  const params = createMutable<Record<string, string>>({});
  const [pageQuery, setPageQuery] = createSignal<Record<string, unknown>>({});
  const query = createLivePageQuery(pageQuery);
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [routeUrl, setRouteUrl] = createSignal('');
  // The page prefetch the page on screen was rendered from; its router facade reports it.
  let prefetchSignal: AbortSignal | undefined;
  const [routeParams, setRouteParams] = createSignal<Record<string, string>>({});
  const [navigation, setNavigation] = createSignal(idleNavigationState());

  const {
    router,
    initialPageData,
    initialComponent,
    initialLayouts,
    initialPageKey,
    initialRouteUrl,
    start,
    syncInitialUrl,
    commitInitialRender,
  } = await createVoidRouter<SolidComponent>({
    ...config,
    adapter: {
      createDeferred: (): DeferredValue => ({ value: null, loading: true, error: null }),
      resolveDeferred: (_deferred, value): DeferredValue => ({
        value,
        loading: false,
        error: null,
      }),
      rejectDeferred: (_deferred, error, status): DeferredValue => ({
        value: null,
        loading: false,
        error: deferredPropError(error, status),
      }),
      isLoading: (deferred: DeferredValue) => deferred.loading,
      applyUpdate(pageData, component, layoutComponents, options) {
        prefetchSignal = options.prefetchSignal;
        const nextParams = pageData.params ?? {};
        const current = page();
        // A hot update brings a new component under the same key.
        const keep = current.key === options.pageKey && current.component === component;
        batch(() => {
          setBoundaryGeneration((n) => n + 1);
          setRouteUrl(options.url);
          if (!keep) {
            setPage({ component, id: pageData.component, key: options.pageKey });
          }
          setPageProps(pageData.props);
          setLayouts(layoutComponents);
          replaceInPlace(shared, pageData.shared);
          setErrors(pageData.errors ?? {});
          replaceInPlace(params, nextParams);
          setRouteParams(nextParams);
          setPageQuery(pageData.query ?? {});
        });
      },
      onDeferredUpdate(props) {
        setPageProps({ ...props });
      },
    },
    onRouteChange(url) {
      setRouteUrl(url);
    },
    onNavigationChange(next) {
      setNavigation(next);
    },
  }).catch((error: unknown) => {
    showTerminalPageError(undefined, { error, dev });
    throw error;
  });

  const reactiveRouter = createRouterFacade(
    router,
    () => routeUrl(),
    () => routeParams(),
    () => query,
    () => prefetchSignal,
  );
  setActionRouter(reactiveRouter);

  batch(() => {
    setPage({ component: initialComponent, id: initialPageData.component, key: initialPageKey });
    setRouteUrl(initialRouteUrl);
    setPageProps(initialPageData.props);
    setLayouts(initialLayouts);
    replaceInPlace(shared, initialPageData.shared);
    setErrors(initialPageData.errors ?? {});
    replaceInPlace(params, initialPageData.params);
    setRouteParams(initialPageData.params ?? {});
    setPageQuery(initialPageData.query ?? {});
  });

  const flush = () => {
    router.flush(routeUrl());
  };

  function renderSlot(depth: number): JSX.Element {
    if (!config.boundaryManifest || Object.keys(config.boundaryManifest.plans).length === 0) {
      return renderSlotContent(depth);
    }
    const manifest = config.boundaryManifest;
    return createComponent(PageErrorBoundary, {
      get boundaries() {
        const slots = pageBoundarySlots(manifest, page().id ?? '', config.components);
        return slots.filter((boundary) => boundary.depth === depth);
      },
      get generation() {
        return boundaryGeneration();
      },
      dev,
      onFailure: flush,
      get children() {
        return renderSlotContent(depth);
      },
    });
  }

  // Each slot re-renders only when its own layout or page changes, so layouts above it keep
  // their state. The inner slot is created before its layout to match the server render order
  // for hydration.
  function renderSlotContent(depth: number): JSX.Element {
    const entry = createMemo(() => {
      const list = layouts();
      return depth < list.length ? list[depth] : page();
    });
    const content = createMemo(() => {
      const current = entry();
      return untrack(() => {
        if (typeof current === 'function') {
          const child = renderSlot(depth + 1);
          return createComponent(current, {
            get children() {
              return child;
            },
          });
        }
        return current.component ? createComponent(current.component, mergeProps(pageProps)) : null;
      });
    });
    // Solid inserts a function child reactively, which its JSX type does not describe.
    // oxlint-disable-next-line quality/no-chained-type-assertions -- An accessor is a valid child.
    return content as unknown as JSX.Element;
  }

  const App = () =>
    createComponent(SharedContext.Provider, {
      value: shared,
      get children() {
        return createComponent(ErrorsContext.Provider, {
          value: errors,
          get children() {
            return createComponent(RouterContext.Provider, {
              value: reactiveRouter,
              get children() {
                return createComponent(ParamsContext.Provider, {
                  value: params,
                  get children() {
                    return createComponent(NavigationContext.Provider, {
                      value: navigation,
                      get children() {
                        // Shows the fallback screen when no _error can render, with or without boundaries.
                        return createComponent(PageErrorBoundary, {
                          terminal: true,
                          dev,
                          get url() {
                            return routeUrl();
                          },
                          generation: 0,
                          onFailure: flush,
                          get children() {
                            return renderSlot(0);
                          },
                        });
                      },
                    });
                  },
                });
              },
            });
          },
        });
      },
    });

  const appEl = document.getElementById('app');
  if (!appEl) {
    throw new Error('pages: Missing #app element for Void Solid pages hydration.');
  }
  if (appEl.getAttribute('data-void-ssr') === 'false') {
    render(() => createComponent(App, {}), appEl);
  } else {
    hydrate(() => {
      onMount(syncInitialUrl);
      return createComponent(App, {});
    }, appEl);
  }
  appEl.setAttribute('data-hydrated', 'true');
  start();
  commitInitialRender();
  return { router: reactiveRouter };
}
