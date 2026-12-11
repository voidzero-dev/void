import { readdirSync } from 'node:fs';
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
const SVELTE_OPTIMIZE_DEPS = {
  // Exclude @void/svelte so the virtual module and user components share
  // the same Svelte context (identity).
  exclude: ['@void/svelte'],
  // Pre-include Svelte so it's not discovered late via dynamic imports.
  include: ['svelte', 'svelte/store', 'svelte/internal', 'svelte/internal/client'],
};

/** Check if the pages directory has any non-island Svelte page files. */
function hasNonIslandPages(dir: string): boolean {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile()) {
        continue;
      }
      const name = entry.name;
      if (
        (name.startsWith('_') && !/^_not-found(?:\.(?:dev|prod))?\./.test(name)) ||
        name.startsWith('layout.')
      ) {
        continue;
      }
      if (name.endsWith('.svelte') && !name.includes('.island.')) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

const PARTIAL_ACCEPT = 'import.meta.hot.acceptExports(["default"],';

/**
 * vite-plugin-svelte makes each component accept HMR updates for its default export
 * only. A page module may also export `prefetch`, which Vite would otherwise treat as
 * unaccepted and answer every edit with a full page reload.
 */
export function pagePrefetchHmrPlugin(pagesDir: string): Plugin {
  const prefix = `${pagesDir.replace(/\/+$/, '')}/`;
  return {
    name: 'void-svelte:page-prefetch-hmr',
    apply: 'serve',
    enforce: 'post',
    transform(code, id) {
      if (
        this.environment.config.consumer !== 'client' ||
        !id.startsWith(prefix) ||
        !id.endsWith('.svelte') ||
        !code.includes(PARTIAL_ACCEPT)
      ) {
        return undefined;
      }
      return {
        code: code.replaceAll(
          PARTIAL_ACCEPT,
          'import.meta.hot.acceptExports(["default", "prefetch"],',
        ),
        map: null,
      };
    },
  };
}

export function pagesPlugin(pagesDir: string, options?: PagesPluginOptions): Plugin {
  return createPagesPlugin(pagesDir, {
    name: 'void-svelte:pages',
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
    config({ isDev }) {
      if (isDev) {
        return {
          optimizeDeps: SVELTE_OPTIMIZE_DEPS,
          environments: {
            void_worker: {
              optimizeDeps: {
                exclude: ['@void/svelte'],
              },
            },
          },
        };
      }

      // Skip the pages-client bundle when all pages are island pages
      if (!hasNonIslandPages(pagesDir)) {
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
import { render } from "svelte/server";
import App from "@void/svelte/App.svelte";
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

  const { html, head } = render(App, {
    props: {
      page: PageComponent,
      pageId: pageObj.component, boundaryManifest, components, server: true,
      layouts: layoutComponents,
      pageProps: pageObj.props,
      shared: pageObj.shared || {},
      params: pageObj.params || {},
      router: createSsrRouter(pageObj.url || "/", pageObj.params || {}, requestUrl, pageObj.query),
      routeUrl: pageObj.url || "/",
      navigation: idleNavigationState(),
      stores: null,
    },
  });

  const pageData = serializePageData(pageObj);
  const headHtml = pageObj.head ? renderHeadToString(pageObj.head) : "";
  const htmlAttrs = pageObj.head ? renderHtmlAttrs(pageObj.head) : "";
  const bodyAttrs = pageObj.head ? renderBodyAttrs(pageObj.head) : "";

  return \`<!doctype html>
<html\${htmlAttrs}>
<head>\${headHtml}\${head}\${assetTags.css}\${assetTags.preloads}</head>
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
import { hydrate, mount, tick } from "svelte";
import { writable } from "svelte/store";
import App from "@void/svelte/App.svelte";
import { setActionRouter } from "@void/svelte";
import { showTerminalPageError, createRouterFacade, createVoidRouter, idleNavigationState } from "void/pages-client";
import { parseCacheFor } from "void/pages-prefetch";

${generateComponentManifest(scan, pagesDir)}

const pageStore = writable(null);
const boundaryGenerationStore = writable(0);
const pageIdStore = writable("");
const propsStore = writable({});
const layoutsStore = writable([]);
const sharedStore = writable({});
const paramsStore = writable({});
const queryStore = writable({});
let routeUrl = window.location.pathname + window.location.search + window.location.hash;
let routeParams = {};
let routeQuery = {};
const routeStore = writable(routeUrl);
const navigationStore = writable(idleNavigationState());

const { router, initialPageData, initialComponent, initialLayouts, start, commitInitialRender } =
  await createVoidRouter({
    adapter: {
      createDeferred: () => ({ value: null, loading: true, error: null }),
      resolveDeferred(ref, value) { return { value, loading: false, error: null }; },
      rejectDeferred(ref, error) { return { value: null, loading: false, error: new Error(error) }; },
      isLoading: (ref) => ref.loading,
      applyUpdate(pageData, comp, layouts) {
        boundaryGenerationStore.update(n => n + 1);
        pageIdStore.set(pageData.component);
        propsStore.set(pageData.props);
        sharedStore.set(pageData.shared || {});
        routeParams = pageData.params || {};
        paramsStore.set(routeParams);
        routeQuery = pageData.query || {};
        queryStore.set(routeQuery);
        layoutsStore.set(layouts);
        pageStore.set(comp);
      },
      onDeferredUpdate(props) {
        propsStore.set({ ...props });
      },
    },
    components, layoutTree, routeMeta, matchRoute, matchRouteParams, boundaryManifest, dev: import.meta.env.DEV,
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
      routeUrl = url;
      routeStore.set(url);
    },
    onNavigationChange(navigation) {
      navigationStore.set(navigation);
    },
  }).catch(error => { if (Object.keys(boundaryManifest.plans).length) showTerminalPageError(undefined, { error, dev: import.meta.env.DEV }); throw error; });

const reactiveRouter = createRouterFacade(router, () => routeUrl, () => routeParams, () => routeQuery);

setActionRouter(router);

pageIdStore.set(initialPageData.component);
pageStore.set(initialComponent);
propsStore.set(initialPageData.props);
layoutsStore.set(initialLayouts);
sharedStore.set(initialPageData.shared || {});
routeParams = initialPageData.params || {};
paramsStore.set(routeParams);
routeQuery = initialPageData.query || {};
queryStore.set(routeQuery);

const appEl = document.getElementById("app");
if (!appEl) throw new Error("pages: Missing #app element for Void Svelte pages hydration.");
const appOptions = {
  target: appEl,
  props: {
    page: initialComponent,
    pageId: initialPageData.component, boundaryManifest, components, dev: import.meta.env.DEV,
    layouts: initialLayouts,
    pageProps: initialPageData.props,
    shared: initialPageData.shared || {},
    params: initialPageData.params || {},
    query: initialPageData.query || {},
    router,
    routeUrl,
    navigation: idleNavigationState(),
    stores: {
      page: pageStore,
      pageId: pageIdStore,
      boundaryGeneration: boundaryGenerationStore,
      props: propsStore,
      layouts: layoutsStore,
      shared: sharedStore,
      params: paramsStore,
      query: queryStore,
      route: routeStore,
      navigation: navigationStore,
    },
  },
};
if (appEl.getAttribute("data-void-ssr") === "false") {
  mount(App, appOptions);
} else {
  hydrate(App, appOptions);
}

export { reactiveRouter as router };
start();
await tick();
commitInitialRender();
appEl.setAttribute("data-hydrated", "true");
`;
}
