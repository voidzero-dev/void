import type { Plugin } from 'vite';
import { createPagesPlugin, generateComponentManifest } from 'void/pages';
import type { PageScanResult, PagesPluginOptions } from 'void/pages';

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
    client: {
      runtime: '@void/solid/pages-client',
      start: 'startSolidPages',
      options,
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
import { SharedContext, ErrorsContext, ParamsContext, RouterContext, NavigationContext } from "@void/solid";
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

  function ServerApp() {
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
                        // Matches the client's terminal boundary, which apps without _error need too.
                        return createComponent(PageErrorBoundary, { server: true, generation: 0, onFailure() {}, get children() { return renderSlot(0); } });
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
  const renderedCss = (await assetTags.renderedCss?.()) ?? "";

  const pageData = serializePageData(pageObj);
  const headHtml = pageObj.head ? renderHeadToString(pageObj.head, assetTags.nonce) : "";
  const htmlAttrs = pageObj.head ? renderHtmlAttrs(pageObj.head) : "";
  const bodyAttrs = pageObj.head ? renderBodyAttrs(pageObj.head) : "";

  return \`<!doctype html>
<html\${htmlAttrs}>
<head>\${headHtml}\${assetTags.css}\${renderedCss}\${assetTags.preloads}\${pageObj.documentOnly ? "" : generateHydrationScript({ nonce: assetTags.nonce })}</head>
<body\${bodyAttrs}>
  \${pageObj.documentOnly ? "" : '<script id="__VOID_PAGE_DATA__" type="application/json">' + pageData + '</script>'}
  <div id="app">\${html}</div>
  \${assetTags.body}
</body>
</html>\`;
}
`;
}
