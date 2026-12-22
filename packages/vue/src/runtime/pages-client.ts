import {
  createLivePageQuery,
  createRouterFacade,
  createVoidRouter,
  idleNavigationState,
  pageBoundarySlots,
  showTerminalPageError,
} from 'void/pages-client';
import type { PagesClientConfig, VoidRouter } from 'void/pages-client';
import type { PageObject } from 'void/pages-protocol';
import {
  createApp,
  createSSRApp,
  h,
  nextTick,
  provide,
  queuePostFlushCb,
  reactive,
  ref,
  shallowRef,
} from 'vue';
import type { App, Component, ComponentInternalInstance, VNode } from 'vue';
import { setActionRouter } from './action.ts';
import { PageErrorBoundary, isVuePageRendered } from './PageErrorBoundary.ts';
import { patchProps } from './patch-props.ts';
import { createDeferred, rejectDeferred, resolveDeferred } from './use-deferred.ts';
import type { DeferredRef } from './use-deferred.ts';

/** What an `appSetup` function may return to restore the app state the server rendered. */
export type VueAppHooks = {
  hydrate?: ((state: unknown) => void) | undefined;
};

/** The app's `appSetup` module: it configures the app and may return hooks for its state. */
export type VueAppSetup = Readonly<{
  /**
   * Runs the module's default export on the app. The entry generates it with the same checks
   * as the server renderer: the export must be a synchronous function.
   */
  setup: (app: App) => VueAppHooks | undefined;
  /**
   * `hydrateAppState` from `void/pages-server`, which the entry imports only for an app with
   * `appSetup`. Island pages import that module too, so a static import here would put it in the
   * first page's chunk groups and link their stylesheets on island pages.
   */
  hydrateAppState: (hooks: VueAppHooks | undefined) => void;
}>;

export type VuePagesConfig = PagesClientConfig<Component> &
  Readonly<{
    appSetup?: VueAppSetup | undefined;
  }>;

export { patchProps } from './patch-props.ts';

/** A page and what its component, layouts and hooks read. */
type VuePageView = Readonly<{
  pageData: PageObject;
  component: Component;
  layouts: Array<Component>;
  /** Keys the page component; a new key mounts a new instance. */
  key: string;
  url: string;
  prefetchSignal: AbortSignal | undefined;
}>;

function replaceRecord(target: Record<string, unknown>, source: object | null | undefined) {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, source ?? {});
}

/** Start the client router and hydrate the Vue app the server rendered. */
export async function startVuePages(config: VuePagesConfig): Promise<{ router: VoidRouter }> {
  const { appSetup, ...routerConfig } = config;
  const dev = !!config.dev;
  const shared = reactive<Record<string, unknown>>({});
  const params = reactive<Record<string, string>>({});
  // Page-level validation errors from the last page response, read by useForm().
  const pageErrors = shallowRef<Record<string, string>>({});
  const queryState = shallowRef<{ values: Record<string, unknown> }>({ values: {} });
  const query = createLivePageQuery(() => queryState.value.values);
  const currentComponent = shallowRef<Component | null>(null);
  const currentLayouts = shallowRef<Array<Component>>([]);
  const currentProps = shallowRef<Record<string, unknown>>({});
  const currentPageKey = ref('');
  const boundaryGeneration = ref(0);
  let currentPageId = '';
  // The current page's instance once it has mounted. A page whose setup failed still mounts
  // before its boundary replaces it, so check it is still there.
  let mountedPage: ComponentInternalInstance | null = null;
  const pageOnScreen = () => !!mountedPage && !mountedPage.isUnmounted;
  // The page being replaced, until it leaves the screen. A Suspense in a layout can keep it
  // there while the next page's setup waits.
  let leavingPage: { instance: ComponentInternalInstance; onGone: () => void } | null = null;
  const pageLeft = (vnode: VNode) => {
    if (leavingPage && leavingPage.instance === vnode.component) {
      const { onGone } = leavingPage;
      leavingPage = null;
      onGone();
    }
  };
  let shownView: VuePageView | null = null;
  const routeUrl = ref('');
  // The page prefetch the page on screen was rendered from; its router facade reports it.
  let prefetchSignal: AbortSignal | undefined;
  const navigation = reactive(idleNavigationState());

  function showPage(view: VuePageView): void {
    const { pageData } = view;
    shownView = view;
    currentPageId = pageData.component;
    prefetchSignal = view.prefetchSignal;
    routeUrl.value = view.url;
    currentPageKey.value = view.key;
    replaceRecord(shared, pageData.shared);
    replaceRecord(params, pageData.params);
    pageErrors.value = pageData.errors ?? {};
    queryState.value = { values: pageData.query ?? {} };
    currentProps.value = pageData.props;
    currentLayouts.value = view.layouts;
    currentComponent.value = view.component;
  }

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
    ...routerConfig,
    adapter: {
      createDeferred: () => createDeferred(),
      resolveDeferred(deferred: DeferredRef, value) {
        resolveDeferred(deferred, value);
        return deferred;
      },
      rejectDeferred(deferred: DeferredRef, error, status) {
        rejectDeferred(deferred, error, status);
        return deferred;
      },
      isLoading: (deferred: DeferredRef) => deferred.loading,
      async applyUpdate(pageData, component, layouts, options) {
        const previous = shownView;
        const previousPage = mountedPage;
        const { pageKey: key, url, prefetchSignal, superseded } = options;
        boundaryGeneration.value++;
        if (key !== currentPageKey.value) {
          // The next page renders as a new instance, which may wait in a Suspense before mounting.
          mountedPage = null;
        }
        const replaced =
          options.untilPreviousGone && previous && previousPage && !mountedPage
            ? new Promise<boolean>((resolve) => {
                leavingPage = { instance: previousPage, onGone: () => resolve(true) };
                const putBack = () => {
                  if (leavingPage?.instance === previousPage) {
                    leavingPage = null;
                    mountedPage = previousPage;
                    boundaryGeneration.value++;
                    showPage(previous);
                    resolve(false);
                  }
                };
                superseded.addEventListener('abort', putBack, { once: true });
              })
            : true;
        showPage({ pageData, component, layouts, key, url, prefetchSignal });
        await nextTick();
        return replaced;
      },
    },
    onRouteChange(url) {
      routeUrl.value = url;
      if (shownView) {
        shownView = { ...shownView, url };
      }
    },
    onNavigationChange(next) {
      Object.assign(navigation, next);
    },
  }).catch((error: unknown) => {
    showTerminalPageError(undefined, { error, dev });
    throw error;
  });

  const reactiveRouter = createRouterFacade(
    router,
    () => routeUrl.value,
    () => params,
    () => query,
    () => prefetchSignal,
  );
  setActionRouter(reactiveRouter);

  showPage({
    pageData: initialPageData,
    component: initialComponent,
    layouts: initialLayouts,
    key: initialPageKey,
    url: initialRouteUrl,
    prefetchSignal: undefined,
  });

  const appEl = document.getElementById('app');
  if (!appEl) {
    throw new Error('pages: Missing #app element for Void Vue pages hydration.');
  }
  const createVoidApp = appEl.getAttribute('data-void-ssr') === 'false' ? createApp : createSSRApp;
  const app = createVoidApp({
    setup() {
      // Vue 3.5.48+ skips callbacks queued before mount. Sync after hydration
      // and before the child pages' mounted hooks read the visitor's URL.
      queuePostFlushCb(syncInitialUrl);
      provide('__void_shared', shared);
      provide('__void_params', params);
      provide('__void_errors', pageErrors);
      provide('__void_router', reactiveRouter);
      provide('__void_navigation', navigation);
      provide('__void_page_on_screen', pageOnScreen);

      return () => {
        const component = currentComponent.value;
        if (!component) {
          return null;
        }
        const props = currentProps.value;
        const key = currentPageKey.value;
        const generation = boundaryGeneration.value;
        const boundaries = pageBoundarySlots(
          config.boundaryManifest,
          currentPageId,
          config.components,
        );
        // Slots build their children on each call: a Vue HMR reload re-renders only the parent
        // layout or boundary after it drops the patched props from the page definition.
        const wrap = (render: () => VNode, depth: number) => {
          let wrapped = render;
          for (const boundary of boundaries) {
            if (boundary.depth !== depth) {
              continue;
            }
            const child = wrapped;
            wrapped = () =>
              h(
                PageErrorBoundary,
                { boundary, generation, dev, onFailure: () => router.flush(routeUrl.value) },
                { default: child },
              );
          }
          return wrapped;
        };
        let render = () => {
          patchProps(component, props);
          return h(component, {
            ...props,
            key,
            onVnodeMounted: (vnode: VNode) => {
              mountedPage = vnode.component;
            },
            onVnodeBeforeUnmount: (vnode: VNode) => {
              if (mountedPage === vnode.component) {
                mountedPage = null;
              }
              pageLeft(vnode);
            },
            // A layout's `<KeepAlive>` takes a page off the screen without unmounting it.
            onVnodeUnmounted: pageLeft,
          });
        };
        const layouts = currentLayouts.value;
        for (let i = layouts.length - 1; i >= 0; i--) {
          const layout = layouts[i];
          const inner = wrap(render, i + 1);
          render = () => h(layout, null, { default: inner });
        }
        return wrap(render, 0)();
      };
    },
  });

  // Reaches only failures no boundary caught. One that leaves the page on screen keeps Vue's
  // usual handling: the app's own errorHandler, or the console. A failed render, or one before
  // the page mounted, shows the fallback screen, after the app's handler has seen it.
  if (appSetup) {
    appSetup.hydrateAppState(appSetup.setup(app));
  }
  const handleAppError = app.config.errorHandler;
  // A boundary stops propagation so outer boundaries keep their content, then calls this.
  app.provide('__void_app_error_handler', handleAppError);
  app.config.errorHandler = (error, instance, info) => {
    const rendered = isVuePageRendered(instance, info, pageOnScreen());
    if (handleAppError) {
      handleAppError(error, instance, info);
    } else if (rendered) {
      console.error(error);
    }
    if (!rendered) {
      showTerminalPageError(routeUrl.value, { error, dev });
    }
  };

  app.mount(appEl);
  appEl.setAttribute('data-hydrated', 'true');
  start();
  commitInitialRender();
  return { router: reactiveRouter };
}
