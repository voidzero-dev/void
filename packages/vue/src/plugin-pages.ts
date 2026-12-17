import { readdirSync, statSync } from 'node:fs';
import { normalizePath } from 'vite';
import type { Plugin, UserConfig } from 'vite';
import { createPagesPlugin, generateComponentManifest, resolvePrefetchConfig } from 'void/pages';
import type {
  ClientRoutingRule,
  PageScanResult,
  PagesPluginOptions,
  PrefetchConfig,
  StaticPageDataBuildOptions,
} from 'void/pages';
import { babelParse, parse } from 'vue/compiler-sfc';
import type { SFCScriptCompileOptions } from 'vue/compiler-sfc';
import { generateSetupCall, generateSsrAppSetup, generateSsrRender } from './app-render.ts';
import type { AppSetupModule } from './app-render.ts';

export type { PrefetchConfig } from 'void/pages';

const CLIENT_ENTRY_ID = 'virtual:void-pages-client';

/** Runtime helper injected into generated SSR and client page bundles. */
const PATCH_PROPS_RUNTIME = `
function hasRuntimePropsDeclaration(comp) {
  const declared = comp.props;
  if (declared == null) return false;
  if (Array.isArray(declared)) return declared.length > 0;
  if (typeof declared === "object") return Object.keys(declared).length > 0;
  return false;
}

function patchProps(comp, props) {
  if (comp.__voidPatched) return;
  const keys = Object.keys(props);
  if (hasRuntimePropsDeclaration(comp)) {
    const declared = comp.props;
    // defineModel() can declare runtime props even after typed loader props are stripped.
    const missing = keys.filter((key) =>
      Array.isArray(declared) ? !declared.includes(key) : !Object.hasOwn(declared, key)
    );
    if (missing.length === 0) return;
    comp.props = Array.isArray(declared)
      ? [...declared, ...missing]
      : { ...Object.fromEntries(missing.map((key) => [key, null])), ...declared };
  } else {
    comp.props = keys;
  }
  comp.__voidPatched = true;
}
`;

function isVuePageFile(id: string, pagesDir: string): boolean {
  if (!id.startsWith(pagesDir + '/')) {
    return false;
  }
  const rel = id.slice(pagesDir.length + 1);
  if (rel.split('/').some((s) => s.startsWith('_'))) {
    return false;
  }
  const basename = rel.slice(rel.lastIndexOf('/') + 1);
  return basename !== 'layout.vue' && !basename.endsWith('.island.vue');
}

type BabelParserPlugins = SFCScriptCompileOptions['babelParserPlugins'];

function rewriteDefineProps(code: string, parserPlugins: BabelParserPlugins): string | null {
  if (!code.includes('defineProps')) {
    return null;
  }
  const { scriptSetup } = parse(code).descriptor;
  if (!scriptSetup || (scriptSetup.lang !== 'ts' && scriptSetup.lang !== 'tsx')) {
    return null;
  }
  const isTsx = scriptSetup.lang === 'tsx';
  const pluginName = (plugin: NonNullable<BabelParserPlugins>[number]) =>
    Array.isArray(plugin) ? plugin[0] : plugin;
  const custom = (parserPlugins ?? []).filter((plugin) => isTsx || pluginName(plugin) !== 'jsx');
  const names = new Set(custom.map(pluginName));
  // Use Vue's TS parser defaults before applying caller options.
  const plugins: NonNullable<BabelParserPlugins> = ['typescript', 'explicitResourceManagement'];
  if (!names.has('importAssertions') && !names.has('importAttributes')) {
    plugins.push('importAttributes');
  }
  if (!names.has('decorators')) {
    plugins.push('decorators-legacy');
  }
  if (isTsx) {
    plugins.push('jsx');
  }
  let script: ReturnType<typeof babelParse>;
  try {
    script = babelParse(scriptSetup.content, {
      sourceType: 'module',
      plugins: [...plugins, ...custom],
    });
  } catch {
    // Let the Vue plugin report the original syntax error.
    return null;
  }
  for (const statement of script.program.body) {
    const expressions =
      statement.type === 'ExpressionStatement'
        ? [statement.expression]
        : statement.type === 'VariableDeclaration'
          ? statement.declarations.map((declaration) => declaration.init)
          : [];
    for (let expression of expressions) {
      // Vue unwraps TypeScript assertions before looking for macros.
      while (
        expression?.type === 'TSAsExpression' ||
        expression?.type === 'TSTypeAssertion' ||
        expression?.type === 'TSNonNullExpression' ||
        expression?.type === 'TSInstantiationExpression' ||
        expression?.type === 'TSSatisfiesExpression'
      ) {
        expression = expression.expression;
      }
      const withDefaults =
        expression?.type === 'CallExpression' &&
        expression.callee.type === 'Identifier' &&
        expression.callee.name === 'withDefaults'
          ? expression
          : undefined;
      const call = withDefaults ? withDefaults.arguments[0] : expression;
      if (
        call?.type !== 'CallExpression' ||
        call.callee.type !== 'Identifier' ||
        call.callee.name !== 'defineProps'
      ) {
        continue;
      }
      const parameters = call.typeParameters ?? call.typeArguments;
      if (
        parameters?.type !== 'TSTypeParameterInstantiation' ||
        parameters.start === null ||
        parameters.start === undefined ||
        parameters.end === null ||
        parameters.end === undefined ||
        call.end === null ||
        call.end === undefined
      ) {
        continue;
      }
      const type = parameters.params[0];
      const names =
        type?.type === 'TSTypeLiteral'
          ? type.members.map((member) => {
              if (member.type !== 'TSPropertySignature' || member.computed) {
                return undefined;
              }
              if (member.key.type === 'Identifier') {
                return member.key.name;
              }
              if (member.key.type === 'StringLiteral') {
                return member.key.value;
              }
              return undefined;
            })
          : undefined;
      const literal = names?.every((name) => name !== undefined) === true;
      if (withDefaults && literal) {
        // Vue needs the typed macro to merge defaults into its declaration.
        return null;
      }
      const offset = scriptSetup.loc.start.offset;
      const start = offset + parameters.start;
      const end = offset + parameters.end;
      const close = offset + call.end - 1;
      const newlines = code.slice(start, end).replaceAll(/[^\n]/g, '');
      // Neutral declarations preserve optional keys without introducing coercion.
      const declaration = literal && call.arguments.length === 0 ? JSON.stringify(names) : '';
      return (
        code.slice(0, start) + newlines + code.slice(end, close) + declaration + code.slice(close)
      );
    }
  }
  return null;
}

/** Check if the pages directory has any non-island Vue page files. */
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
      if (name.endsWith('.vue') && !name.includes('.island.')) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

export function pagesPlugin(
  pagesDir: string,
  options?: PagesPluginOptions & { appSetup?: AppSetupModule },
  parserPlugins?: BabelParserPlugins,
): ReadonlyArray<Plugin> {
  const normalizedPagesDir = normalizePath(pagesDir);
  const appSetup = options?.appSetup;
  return [
    {
      name: 'void-vue:pages-transform',
      enforce: 'pre',

      config(_, env) {
        if (
          appSetup &&
          env.command === 'serve' &&
          !env.isPreview &&
          !statSync(appSetup.id, { throwIfNoEntry: false })?.isFile()
        ) {
          throw new Error(`voidVue appSetup file not found: ${appSetup.file}`);
        }
      },

      transform: {
        filter: { id: /\.vue$/ },
        handler(code, id) {
          if (!isVuePageFile(normalizePath(id), normalizedPagesDir)) {
            return;
          }
          const transformed = rewriteDefineProps(code, parserPlugins);
          if (!transformed) {
            return;
          }
          return { code: transformed, map: { mappings: '' } };
        },
      },

      handleHotUpdate: {
        order: 'pre',
        handler(ctx) {
          if (!isVuePageFile(normalizePath(ctx.file), normalizedPagesDir)) {
            return;
          }

          const read = ctx.read;
          // Vue reparses raw SFC source during HMR, so apply the same rewrite here.
          ctx.read = async () => {
            const code = await read();
            return rewriteDefineProps(code, parserPlugins) ?? code;
          };
        },
      },
    },
    createPagesPlugin(pagesDir, {
      name: 'void-vue:pages',
      root: options?.root,
      deployRecovery: options?.deployRecovery,
      prefetchContext: options?.prefetch?.context,
      generateRenderer(scan) {
        return generateRendererModule(scan, pagesDir, appSetup);
      },
      generateClient(scan, staticPageData, routingRules, prefetchContext) {
        return generateClientEntry(
          scan,
          pagesDir,
          appSetup,
          options?.viewTransitions,
          options?.prefetch,
          staticPageData,
          options?.scrollRestoration,
          routingRules,
          prefetchContext,
        );
      },
      config({ isDev }): UserConfig | undefined {
        if (isDev) {
          return {
            optimizeDeps: {
              // Pre-include Vue so it's not discovered late via dynamic
              // imports during SPA navigation, avoiding a full-page reload
              // from Vite's dep optimizer.
              include: ['vue'],
            },
            environments: {
              void_worker: {
                // Name the server renderer so the Worker has it before its first request.
                optimizeDeps: { include: ['vue', 'vue/server-renderer'] },
              },
            },
          };
        }

        // Skip the pages-client bundle when all pages are island pages
        if (!hasNonIslandPages(pagesDir)) {
          return;
        }

        return {
          environments: {
            client: {
              build: {
                manifest: true,
                rollupOptions: {
                  input: { 'pages-client': CLIENT_ENTRY_ID },
                },
              },
            },
          },
        };
      },
    }),
  ];
}

function generateRendererModule(
  scan: PageScanResult,
  pagesDir: string,
  appSetup: AppSetupModule | undefined,
): string {
  return `
import { createSSRApp, h, reactive, provide, shallowRef } from "vue";
import { renderToString } from "vue/server-renderer";
import { createSsrRouter, idleNavigationState } from "void/pages-client";
import { renderHeadToString, renderHtmlAttrs, renderBodyAttrs } from "void/pages-head";
import { serializePageData${appSetup ? ', appStateScript, requestAppSetup' : ''} } from "void/pages-server";
import { recordRenderedModules } from "void/_pages-render";${appSetup ? generateSsrAppSetup(appSetup) : ''}

${generateComponentManifest(scan, pagesDir)}

${PATCH_PROPS_RUNTIME}

export async function renderPage(pageObj, assetTags, requestUrl${appSetup ? ', request' : ''}) {
  const PageComponent = (await components[pageObj.component]()).default;
  const layoutIds = layoutTree[pageObj.component] || [];
  const layoutComponents = await Promise.all(
    layoutIds.map(async (id) => (await components[id]()).default)
  );

  ${appSetup ? 'const { app, appHooks } = await requestApp' : 'const app = createSSRApp'}({
    setup() {
      provide("__void_shared", reactive(pageObj.shared || {}));
      provide("__void_params", reactive(pageObj.params || {}));
      provide("__void_errors", shallowRef(pageObj.errors || {}));
      provide("__void_router", createSsrRouter(pageObj.url || "/", pageObj.params || {}, requestUrl, pageObj.query));
      provide("__void_navigation", idleNavigationState());
      return () => {
        patchProps(PageComponent, pageObj.props);
        let vnode = h(PageComponent, pageObj.props);
        for (let i = layoutComponents.length - 1; i >= 0; i--) {
          const inner = vnode;
          vnode = h(layoutComponents[i], null, { default: () => inner });
        }
        return vnode;
      };
    }
  }${appSetup ? ', request' : ''});

  ${generateSsrRender(appSetup)}
  // Vue keeps a lazy component once it loads, so its \`import()\` runs only on the first render.
  // plugin-vue lists every component that rendered, which notes it on later renders too.
  recordRenderedModules(ssrContext.modules ?? []);
  const renderedCss = (await assetTags.renderedCss?.()) ?? "";
  const pageData = serializePageData(pageObj);${appSetup ? '\n  const appState = pageObj.documentOnly || request.method === "HEAD" ? "" : appStateScript(appHooks);' : ''}
  const headHtml = pageObj.head ? renderHeadToString(pageObj.head, assetTags.nonce) : "";
  const htmlAttrs = pageObj.head ? renderHtmlAttrs(pageObj.head) : "";
  const bodyAttrs = pageObj.head ? renderBodyAttrs(pageObj.head) : "";

  return \`<!doctype html>
<html\${htmlAttrs}>
<head>\${headHtml}\${assetTags.css}\${renderedCss}\${assetTags.preloads}</head>
<body\${bodyAttrs}>
  \${pageObj.documentOnly ? "" : '<script id="__VOID_PAGE_DATA__" type="application/json">' + pageData + '</script>'}
  <div id="app">\${html}</div>
  \${assetTags.body}${appSetup ? '${appState}' : ''}
</body>
</html>\`;
}
`;
}

function generateClientEntry(
  scan: PageScanResult,
  pagesDir: string,
  appSetup: AppSetupModule | undefined,
  viewTransitions?: boolean,
  prefetch?: PrefetchConfig,
  staticPageData?: StaticPageDataBuildOptions,
  scrollRestoration?: boolean,
  routingRules: Array<ClientRoutingRule> = [],
  prefetchContext = 'undefined',
): string {
  const { defaultStrategy, hoverDelay, cacheFor } = resolvePrefetchConfig(prefetch);
  // Reaches only failures no boundary caught. One that leaves the page on screen keeps Vue's
  // usual handling: the app's own errorHandler, or the console. A failed render, or one before
  // the page mounted, shows the fallback screen, after the app's handler has seen it.
  const errorHandler = appSetup
    ? `{
    const handleAppError = app.config.errorHandler;
    // A boundary stops propagation so outer boundaries keep their content, then calls this.
    app.provide("__void_app_error_handler", handleAppError);
    app.config.errorHandler = (error, instance, info) => {
      const rendered = isVuePageRendered(instance, info, pageOnScreen());
      if (handleAppError) handleAppError(error, instance, info);
      else if (rendered) console.error(error);
      if (!rendered) showTerminalPageError(routeUrl.value, { error, dev: import.meta.env.DEV });
    };
  }`
    : `app.config.errorHandler = (error, instance, info) => {
  if (isVuePageRendered(instance, info, pageOnScreen())) console.error(error);
  else showTerminalPageError(routeUrl.value, { error, dev: import.meta.env.DEV });
};`;
  return `
import { createApp, createSSRApp, h, reactive, provide, shallowRef, nextTick, ref } from "vue";
import { createDeferred, resolveDeferred, rejectDeferred } from "@void/vue/deferred";
import { setActionRouter } from "@void/vue";
import { PageErrorBoundary, isVuePageRendered } from "@void/vue/pages-boundary";
import { pageBoundarySlots, showTerminalPageError, createLivePageQuery, createRouterFacade, createVoidRouter, idleNavigationState, latestHotPageModule } from "void/pages-client";
import { parseCacheFor } from "void/pages-prefetch";${appSetup ? `\nimport { hydrateAppState } from "void/pages-server";\nimport setupApp from ${JSON.stringify(appSetup.id)};` : ''}

${generateComponentManifest(scan, pagesDir)}

const shared = reactive({});
const params = reactive({});
// Page-level validation errors from the last page response, read by useForm().
const pageErrors = shallowRef({});
const queryState = shallowRef({ values: {} });
const query = createLivePageQuery(() => queryState.value.values);
const currentComponent = shallowRef(null);
const currentLayouts = shallowRef([]);
const currentProps = shallowRef({});
const currentPageKey = ref("");
const boundaryGeneration = ref(0);
let currentPageId = "";
// The current page's instance once it has mounted. A page whose setup failed still mounts
// before its boundary replaces it, so check it is still there.
let mountedPage = null;
const pageOnScreen = () => !!mountedPage && !mountedPage.isUnmounted;
const routeUrl = ref("");
const navigation = reactive(idleNavigationState());

${PATCH_PROPS_RUNTIME}

function replaceRecord(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source || {});
}

const { router, initialPageData, initialComponent, initialLayouts, initialPageKey, initialRouteUrl, start, commitInitialRender } =
  await createVoidRouter({
    adapter: {
      createDeferred: () => createDeferred(),
      resolveDeferred(ref, value) { resolveDeferred(ref, value); return ref; },
      rejectDeferred(ref, error) { rejectDeferred(ref, error); return ref; },
      isLoading: (ref) => ref.loading,
      applyUpdate(pageData, comp, layouts, options) {
        currentPageId = pageData.component;
        routeUrl.value = options.url;
        boundaryGeneration.value++;
        if (options.pageKey !== currentPageKey.value) {
          currentPageKey.value = options.pageKey;
          // The next page renders as a new instance, which may wait in a Suspense before mounting.
          mountedPage = null;
        }
        replaceRecord(shared, pageData.shared || {});
        replaceRecord(params, pageData.params || {});
        pageErrors.value = pageData.errors || {};
        queryState.value = { values: pageData.query || {} };
        currentProps.value = pageData.props;
        currentLayouts.value = layouts;
        currentComponent.value = comp;
        return nextTick();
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
      routeUrl.value = url;
    },
    onNavigationChange(next) {
      navigation.state = next.state;
      navigation.location = next.location;
      navigation.method = next.method;
      navigation.page = next.page;
    },
  }).catch(error => { showTerminalPageError(undefined, { error, dev: import.meta.env.DEV }); throw error; });

const reactiveRouter = createRouterFacade(router, () => routeUrl.value, () => params, () => query);

setActionRouter(reactiveRouter);

Object.assign(shared, initialPageData.shared || {});
replaceRecord(params, initialPageData.params || {});
pageErrors.value = initialPageData.errors || {};
queryState.value = { values: initialPageData.query || {} };
currentPageId = initialPageData.component;
currentPageKey.value = initialPageKey;
routeUrl.value = initialRouteUrl;
currentProps.value = initialPageData.props;
currentComponent.value = initialComponent;
currentLayouts.value = initialLayouts;

const appEl = document.getElementById("app");
if (!appEl) throw new Error("pages: Missing #app element for Void Vue pages hydration.");
const createVoidApp = appEl.getAttribute("data-void-ssr") === "false" ? createApp : createSSRApp;
const app = createVoidApp({
  setup() {
    provide("__void_shared", shared);
    provide("__void_params", params);
    provide("__void_errors", pageErrors);
    provide("__void_router", reactiveRouter);
    provide("__void_navigation", navigation);
    provide("__void_page_on_screen", pageOnScreen);

    return () => {
      const comp = currentComponent.value;
      if (!comp) return null;
      const props = currentProps.value;
      const key = currentPageKey.value;
      const generation = boundaryGeneration.value;
      const boundaries = pageBoundarySlots(boundaryManifest, currentPageId, components);
      // Slots build their children on each call: a Vue HMR reload re-renders only the parent
      // layout or boundary after it drops the patched props from the page definition.
      const wrap = (render, depth) => boundaries.filter(b => b.depth === depth).reduce((child, boundary) => () => h(PageErrorBoundary, { boundary, generation, dev: import.meta.env.DEV, onFailure: () => router.flush(routeUrl.value) }, { default: child }), render);
      let render = () => {
        patchProps(comp, props);
        return h(comp, {
          ...props,
          key,
          onVnodeMounted: (vnode) => { mountedPage = vnode.component; },
          onVnodeBeforeUnmount: (vnode) => { if (mountedPage === vnode.component) mountedPage = null; },
        });
      };
      for (let i = currentLayouts.value.length - 1; i >= 0; i--) {
        const layout = currentLayouts.value[i];
        const inner = wrap(render, i + 1);
        render = () => h(layout, null, { default: inner });
      }
      return wrap(render, 0)();
    };
  }
});${
    appSetup
      ? `${generateSetupCall(appSetup)}
hydrateAppState(appHooks);`
      : ''
  }
${errorHandler}

app.mount(appEl);
appEl.setAttribute("data-hydrated", "true");
export { reactiveRouter as router };
start();
commitInitialRender();
`;
}
