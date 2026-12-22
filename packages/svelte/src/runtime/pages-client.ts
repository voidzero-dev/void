import { hydrate, mount, tick } from 'svelte';
import type { Component } from 'svelte';
import { writable } from 'svelte/store';
import {
  createRouterFacade,
  createVoidRouter,
  deferredPropError,
  idleNavigationState,
  showTerminalPageError,
} from 'void/pages-client';
import type { PagesClientConfig, VoidRouter } from 'void/pages-client';
import { setActionRouter } from './action.ts';
import App from './App.svelte';

type DeferredValue = { value: unknown; loading: boolean; error: Error | null };

export type SveltePagesConfig = PagesClientConfig<Component>;

/** Start the client router and hydrate the Svelte app the server rendered. */
export async function startSveltePages(config: SveltePagesConfig): Promise<{ router: VoidRouter }> {
  const dev = !!config.dev;
  const pageStore = writable<Component | null>(null);
  const boundaryGenerationStore = writable(0);
  const pageIdStore = writable('');
  const pageKeyStore = writable('');
  const propsStore = writable<Record<string, unknown>>({});
  const layoutsStore = writable<Array<Component>>([]);
  const sharedStore = writable<Record<string, unknown>>({});
  const paramsStore = writable<Record<string, string>>({});
  const errorsStore = writable<Record<string, string>>({});
  const queryStore = writable<Record<string, unknown>>({});
  let routeUrl = '';
  // The page prefetch the page on screen was rendered from; its router facade reports it.
  let prefetchSignal: AbortSignal | undefined;
  let routeParams: Record<string, string> = {};
  let routeQuery: Record<string, unknown> = {};
  const routeStore = writable(routeUrl);
  const navigationStore = writable(idleNavigationState());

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
  } = await createVoidRouter<Component>({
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
      applyUpdate(pageData, component, layouts, options) {
        boundaryGenerationStore.update((n) => n + 1);
        pageIdStore.set(pageData.component);
        pageKeyStore.set(options.pageKey);
        routeUrl = options.url;
        prefetchSignal = options.prefetchSignal;
        routeStore.set(routeUrl);
        propsStore.set(pageData.props);
        sharedStore.set(pageData.shared ?? {});
        routeParams = pageData.params ?? {};
        paramsStore.set(routeParams);
        errorsStore.set(pageData.errors ?? {});
        routeQuery = pageData.query ?? {};
        queryStore.set(routeQuery);
        layoutsStore.set(layouts);
        pageStore.set(component);
        return tick();
      },
      onDeferredUpdate(props) {
        propsStore.set({ ...props });
      },
    },
    onRouteChange(url) {
      routeUrl = url;
      routeStore.set(url);
    },
    onNavigationChange(navigation) {
      navigationStore.set(navigation);
    },
  }).catch((error: unknown) => {
    showTerminalPageError(undefined, { error, dev });
    throw error;
  });

  const reactiveRouter = createRouterFacade(
    router,
    () => routeUrl,
    () => routeParams,
    () => routeQuery,
    () => prefetchSignal,
  );
  setActionRouter(router);

  pageIdStore.set(initialPageData.component);
  pageKeyStore.set(initialPageKey);
  routeUrl = initialRouteUrl;
  routeStore.set(routeUrl);
  pageStore.set(initialComponent);
  propsStore.set(initialPageData.props);
  layoutsStore.set(initialLayouts);
  sharedStore.set(initialPageData.shared ?? {});
  routeParams = initialPageData.params ?? {};
  paramsStore.set(routeParams);
  errorsStore.set(initialPageData.errors ?? {});
  routeQuery = initialPageData.query ?? {};
  queryStore.set(routeQuery);

  const appEl = document.getElementById('app');
  if (!appEl) {
    throw new Error('pages: Missing #app element for Void Svelte pages hydration.');
  }
  const appOptions = {
    target: appEl,
    props: {
      page: initialComponent,
      pageId: initialPageData.component,
      pageKey: initialPageKey,
      boundaryManifest: config.boundaryManifest,
      components: config.components,
      dev,
      layouts: initialLayouts,
      pageProps: initialPageData.props,
      shared: initialPageData.shared ?? {},
      params: initialPageData.params ?? {},
      errors: initialPageData.errors ?? {},
      query: initialPageData.query ?? {},
      // The facade reports the prefetch signal of the page on screen; the app facade wraps it.
      router: reactiveRouter,
      routeUrl,
      navigation: idleNavigationState(),
      stores: {
        page: pageStore,
        pageId: pageIdStore,
        pageKey: pageKeyStore,
        boundaryGeneration: boundaryGenerationStore,
        props: propsStore,
        layouts: layoutsStore,
        shared: sharedStore,
        params: paramsStore,
        errors: errorsStore,
        query: queryStore,
        route: routeStore,
        navigation: navigationStore,
      },
    },
  };
  if (appEl.getAttribute('data-void-ssr') === 'false') {
    mount(App, appOptions);
  } else {
    hydrate(App, appOptions);
  }

  start();
  syncInitialUrl();
  await tick();
  commitInitialRender();
  appEl.setAttribute('data-hydrated', 'true');
  return { router: reactiveRouter };
}
