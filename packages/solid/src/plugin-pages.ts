import type { Plugin } from 'vite';
import { createPagesPlugin, generateComponentManifest, resolvePrefetchConfig } from 'void/pages';
import type {
  ClientRoutingRule,
  PageScanResult,
  PagesPluginOptions,
  PrefetchConfig,
  StaticPageDataBuildOptions,
} from 'void/pages';

export type { PrefetchConfig } from 'void/pages';

const CLIENT_ENTRY_ID = 'virtual:void-pages-client';

export function pagesPlugin(pagesDir: string, options?: PagesPluginOptions): Plugin {
  return createPagesPlugin(pagesDir, {
    name: 'void-solid:pages',
    root: options?.root,
    deployRecovery: options?.deployRecovery,
    prefetchContext: options?.prefetch?.context,
    generateRenderer(scan) {
      return generateRendererModule(scan, pagesDir);
    },
    generateClient(scan, staticPageData, routingRules, prefetchContext) {
      return generateClientEntry(
        scan,
        pagesDir,
        options?.viewTransitions,
        options?.prefetch,
        staticPageData,
        options?.scrollRestoration,
        routingRules,
        prefetchContext,
      );
    },
    async config({ isDev, scan }) {
      if (isDev) {
        return {
          optimizeDeps: {
            // Pre-include Solid entries discovered late via dynamic imports
            include: ['solid-js', 'solid-js/web', 'solid-js/store'],
          },
          environments: {
            void_worker: {
              // The Worker renders with the same entries. Name them so it has them before its
              // first request.
              optimizeDeps: { include: ['solid-js', 'solid-js/web', 'solid-js/store'] },
            },
          },
        };
      }

      // Skip the pages-client bundle when all pages are island pages
      const pageScan = await scan();
      if (
        !pageScan?.pages.some((page) => !page.island) &&
        !pageScan?.boundaries?.some(
          (boundary) => boundary.kind === 'not-found' && !boundary.directory,
        )
      ) {
        return;
      }

      return {
        build: {
          manifest: true,
          rollupOptions: {
            input: { 'pages-client': CLIENT_ENTRY_ID },
          },
        },
      };
    },
  });
}

function generateRendererModule(scan: PageScanResult, pagesDir: string): string {
  return `
import { PageErrorBoundary } from "@void/solid/pages-boundary";
import { renderToStringAsync, generateHydrationScript } from "solid-js/web";
import { createComponent } from "solid-js";
import { SharedContext, ErrorsContext, ParamsContext, RouterContext, NavigationContext, ImagePreloadContext } from "@void/solid";
import { createImagePreloadCollector } from "void/image";
import { createSsrRouter, idleNavigationState } from "void/pages-client";
import { renderHeadToString, renderHtmlAttrs, renderBodyAttrs } from "void/pages-head";
import { serializePageData } from "void/pages-server";

${generateComponentManifest(scan, pagesDir)}

export async function renderPage(pageObj, assetTags, requestUrl) {
  const PageComponent = (await components[pageObj.component]()).default;
  const layoutIds = layoutTree[pageObj.component] || [];
  const layoutComponents = await Promise.all(
    layoutIds.map(async (id) => (await components[id]()).default)
  );

  const imagePreloads = createImagePreloadCollector();
  function ServerApp() {
    return createComponent(ImagePreloadContext.Provider, {
      value: imagePreloads,
      get children() { return renderWithContexts(); }
    });
  }

  function renderWithContexts() {
    return createComponent(SharedContext.Provider, {
      value: pageObj.shared || {},
      get children() {
        return createComponent(ErrorsContext.Provider, {
          value: pageObj.errors || {},
          get children() {
            return createComponent(RouterContext.Provider, {
              value: createSsrRouter(pageObj.url || "/", pageObj.params || {}, requestUrl, pageObj.query),
              get children() {
                return createComponent(NavigationContext.Provider, {
                  value: () => idleNavigationState(),
                  get children() {
                    return createComponent(ParamsContext.Provider, {
                      value: pageObj.params || {},
                      get children() {
                        function renderSlot(index) {
                          const content = () => {
                            if (index < layoutComponents.length) {
                              const child = renderSlot(index + 1);
                              return createComponent(layoutComponents[index], { get children() { return child; } });
                            }
                            return createComponent(PageComponent, pageObj.props);
                          };
                          if (!Object.keys(boundaryManifest.plans).length) return content();
                          return createComponent(PageErrorBoundary, { server: true, generation: 0, onFailure() {}, get children() { return content(); } });
                        }
                        return Object.keys(boundaryManifest.plans).length
                        ? createComponent(PageErrorBoundary, { server: true, generation: 0, onFailure() {}, get children() { return renderSlot(0); } })
                        : renderSlot(0);
                      }
                    });
                  }
                });
              }
            });
          }
        });
      }
    });
  }

  // Use createComponent to match the client's hydration tree structure
  const html = await renderToStringAsync(() => createComponent(ServerApp, {}), { nonce: assetTags.nonce });

  const pageData = serializePageData(pageObj);
  const headHtml = pageObj.head ? renderHeadToString(pageObj.head, assetTags.nonce) : "";
  const htmlAttrs = pageObj.head ? renderHtmlAttrs(pageObj.head) : "";
  const bodyAttrs = pageObj.head ? renderBodyAttrs(pageObj.head) : "";

  return \`<!doctype html>
<html\${htmlAttrs}>
<head>\${headHtml}\${imagePreloads.render()}\${assetTags.css}\${assetTags.preloads}\${pageObj.documentOnly ? "" : generateHydrationScript({ nonce: assetTags.nonce })}</head>
<body\${bodyAttrs}>
  \${pageObj.documentOnly ? "" : '<script id="__VOID_PAGE_DATA__" type="application/json">' + pageData + '</script>'}
  <div id="app">\${html}</div>
  \${assetTags.body}
</body>
</html>\`;
}
`;
}

function generateClientEntry(
  scan: PageScanResult,
  pagesDir: string,
  viewTransitions?: boolean,
  prefetch?: PrefetchConfig,
  staticPageData?: StaticPageDataBuildOptions,
  scrollRestoration?: boolean,
  routingRules: Array<ClientRoutingRule> = [],
  prefetchContext = 'undefined',
): string {
  const { defaultStrategy, hoverDelay, cacheFor } = resolvePrefetchConfig(prefetch);
  return `
import { createSignal, createComponent, createMemo, mergeProps, untrack, batch } from "solid-js";
import { createMutable } from "solid-js/store";
import { hydrate, render } from "solid-js/web";
import { PageErrorBoundary } from "@void/solid/pages-boundary";
import { SharedContext, ErrorsContext, ParamsContext, RouterContext, NavigationContext, ImagePreloadContext, setActionRouter } from "@void/solid";
import { pageBoundarySlots, showTerminalPageError, createLivePageQuery, createRouterFacade, createVoidRouter, idleNavigationState, latestHotPageModule } from "void/pages-client";
import { parseCacheFor } from "void/pages-prefetch";

${generateComponentManifest(scan, pagesDir)}

// A new page object re-creates the page; props alone update it in place.
const [page, setPage] = createSignal({ component: null });
const [pageProps, setPageProps] = createSignal({});
const [boundaryGeneration, setBoundaryGeneration] = createSignal(0);
const [layouts, setLayouts] = createSignal([]);
const shared = createMutable({});
const params = createMutable({});
const [pageQuery, setPageQuery] = createSignal({});
const query = createLivePageQuery(pageQuery);
const [errors, setErrors] = createSignal({});
const [routeUrl, setRouteUrl] = createSignal(window.location.pathname + window.location.search + window.location.hash);
const [routeParams, setRouteParams] = createSignal({});
const [navigation, setNavigation] = createSignal(idleNavigationState());

// Pages and layouts keep the objects returned by useShared() and useParams()
// across navigations, so update them in place.
function replaceInPlace(target, next) {
  const values = next || {};
  // Keep unchanged keys so their reactive subscribers stay idle.
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(values, key)) delete target[key];
  }
  Object.assign(target, values);
}

function sameParams(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

const { router, initialPageData, initialComponent, initialLayouts, start, commitInitialRender } =
  await createVoidRouter({
    adapter: {
      createDeferred: () => ({ value: null, loading: true, error: null }),
      resolveDeferred(ref, value) { return { value, loading: false, error: null }; },
      rejectDeferred(ref, error) { return { value: null, loading: false, error: new Error(error) }; },
      isLoading: (ref) => ref.loading,
      applyUpdate(pageData, comp, layoutComps, options) {
        const nextParams = pageData.params || {};
        // Back/forward preserves state, but another route or another record
        // still needs a new page so useForm() targets that route and record.
        const current = page();
        const keep = options?.preserveState && current.id === pageData.component && current.component === comp && sameParams(routeParams(), nextParams);
        batch(() => {
          setBoundaryGeneration(n => n + 1);
          if (!keep) setPage({ component: comp, id: pageData.component });
          setPageProps(pageData.props);
          setLayouts(layoutComps);
          replaceInPlace(shared, pageData.shared);
          setErrors(pageData.errors || {});
          replaceInPlace(params, nextParams);
          setRouteParams(nextParams);
          setPageQuery(pageData.query || {});
        });
      },
      onDeferredUpdate(props) {
        batch(() => { setPageProps({ ...props }); });
      },
    },
    components, layoutTree, routeMeta, matchRoute, boundaryManifest, dev: import.meta.env.DEV, hotPageModule: import.meta.env.DEV ? latestHotPageModule : undefined,
    prefetchContext: ${prefetchContext},
    routingRules: ${JSON.stringify(routingRules)},
    staticPageData: ${!!staticPageData?.enabled},
    staticPageDataFastPath: ${!!staticPageData?.fastPath},
    viewTransitions: ${!!viewTransitions},
    scrollRestoration: ${scrollRestoration !== false},
    prefetchHoverDelay: ${hoverDelay},
    prefetchDefaultCacheFor: parseCacheFor(${JSON.stringify(cacheFor)}),
    prefetchDefaultStrategy: ${JSON.stringify(defaultStrategy)},
    onRouteChange(url) {
      setRouteUrl(url);
    },
    onNavigationChange(next) {
      setNavigation(next);
    },
  }).catch(error => { if (Object.keys(boundaryManifest.plans).length) showTerminalPageError(undefined, { error, dev: import.meta.env.DEV }); throw error; });

const reactiveRouter = createRouterFacade(router, () => routeUrl(), () => routeParams(), () => query);

setActionRouter(reactiveRouter);

batch(() => {
  setPage({ component: initialComponent, id: initialPageData.component });
  setPageProps(initialPageData.props);
  setLayouts(initialLayouts);
  replaceInPlace(shared, initialPageData.shared);
  setErrors(initialPageData.errors || {});
  replaceInPlace(params, initialPageData.params);
  setRouteParams(initialPageData.params || {});
  setPageQuery(initialPageData.query || {});
});

function renderSlot(depth) {
  if (!Object.keys(boundaryManifest.plans).length) return renderSlotContent(depth);
  return createComponent(PageErrorBoundary, {
    get boundaries() { return pageBoundarySlots(boundaryManifest, page().id, components).filter(b => b.depth === depth); },
    get generation() { return boundaryGeneration(); },
    dev: import.meta.env.DEV,
    onFailure() { router.flush(routeUrl()); },
    get children() { return renderSlotContent(depth); },
  });
}

// Each slot re-renders only when its own layout or page changes, so
// layouts above it keep their state. The inner slot is created before its
// layout to match the server render order for hydration.
function renderSlotContent(depth) {
  const entry = createMemo(() => {
    const list = layouts();
    return depth < list.length ? list[depth] : page();
  });
  return createMemo(() => {
    const current = entry();
    return untrack(() => {
      if (typeof current === "function") {
        const child = renderSlot(depth + 1);
        return createComponent(current, { get children() { return child; } });
      }
      return current.component ? createComponent(current.component, mergeProps(pageProps)) : null;
    });
  });
}

function App() {
  return createComponent(ImagePreloadContext.Provider, {
    value: null,
    get children() { return renderWithContexts(); }
  });
}

function renderWithContexts() {
  return createComponent(SharedContext.Provider, {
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
                      return Object.keys(boundaryManifest.plans).length
                        ? createComponent(PageErrorBoundary, { terminal: true, dev: import.meta.env.DEV, get url() { return routeUrl(); }, generation: 0, onFailure() { router.flush(routeUrl()); }, get children() { return renderSlot(0); } })
                        : renderSlot(0);
                    }
                  });
                }
              });
            }
          });
        }
      });
    }
  });
}

const appEl = document.getElementById("app");
if (!appEl) throw new Error("pages: Missing #app element for Void Solid pages hydration.");
if (appEl.getAttribute("data-void-ssr") === "false") {
  render(() => createComponent(App, {}), appEl);
} else {
  hydrate(() => createComponent(App, {}), appEl);
}
appEl.setAttribute("data-hydrated", "true");
export { reactiveRouter as router };
start();
commitInitialRender();
`;
}
