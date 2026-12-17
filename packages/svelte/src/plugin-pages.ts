import { readdirSync } from 'node:fs';
import type { Plugin } from 'vite';
import { createPagesPlugin, generateComponentManifest } from 'void/pages';
import type { PageScanResult, PagesPluginOptions } from 'void/pages';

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

export function pagesPlugin(pagesDir: string, options?: PagesPluginOptions): Plugin {
  return createPagesPlugin(pagesDir, {
    name: 'void-svelte:pages',
    root: options?.root,
    deployRecovery: options?.deployRecovery,
    prefetchContext: options?.prefetch?.context,
    generateRenderer(scan) {
      return generateRendererModule(scan, pagesDir);
    },
    client: {
      runtime: '@void/svelte/pages-client',
      start: 'startSveltePages',
      options,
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
    csp: { nonce: assetTags.nonce },
    props: {
      page: PageComponent,
      pageId: pageObj.component, boundaryManifest, components, server: true,
      layouts: layoutComponents,
      pageProps: pageObj.props,
      shared: pageObj.shared || {},
      params: pageObj.params || {},
      errors: pageObj.errors || {},
      router: createSsrRouter(pageObj.url || "/", pageObj.params || {}, requestUrl, pageObj.query),
      routeUrl: pageObj.url || "/",
      navigation: idleNavigationState(),
      stores: null,
    },
  });
  // Svelte renders synchronously, so a lazy component renders its pending state here, but the
  // import it started still adds its CSS.
  const renderedCss = (await assetTags.renderedCss?.()) ?? "";

  const pageData = serializePageData(pageObj);
  const headHtml = pageObj.head ? renderHeadToString(pageObj.head, assetTags.nonce) : "";
  const htmlAttrs = pageObj.head ? renderHtmlAttrs(pageObj.head) : "";
  const bodyAttrs = pageObj.head ? renderBodyAttrs(pageObj.head) : "";

  return \`<!doctype html>
<html\${htmlAttrs}>
<head>\${headHtml}\${head}\${assetTags.css}\${renderedCss}\${assetTags.preloads}</head>
<body\${bodyAttrs}>
  \${pageObj.documentOnly ? "" : '<script id="__VOID_PAGE_DATA__" type="application/json">' + pageData + '</script>'}
  <div id="app">\${html}</div>
  \${assetTags.body}
</body>
</html>\`;
}
`;
}
