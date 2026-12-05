import { existsSync } from 'node:fs';
import { dirname } from 'pathslash';
import { normalizePath } from 'vite';
import type { Plugin, ResolvedConfig, UserConfig } from 'vite';
import { collectClientExtensions, generateClientExtensionCode } from './client-extensions.ts';
import type { PagesClientExtension } from './client-extensions.ts';
import { assertLinkPrefetchValue } from './prefetch.ts';
import type { CacheForInput, LinkPrefetchValue } from './prefetch.ts';
import { scanPages } from './scan.ts';
import { resolveStaticPageDataBuildOptions } from './static-data.ts';
import type { StaticPageDataBuildOptions } from './static-data.ts';
import type { PageScanResult } from './types.ts';
import type { WebMcpConfig } from './webmcp-codegen.ts';

const RENDERER_ID = 'virtual:void-pages-renderer';
const CLIENT_ENTRY_ID = 'virtual:void-pages-client';

type PagesPluginContext = {
  isDev: boolean;
  scan: () => Promise<PageScanResult | null>;
};

/** The `prefetch` option of a framework adapter plugin. */
export type PrefetchConfig = {
  /** How a Link without its own `prefetch` prop prefetches. Accepts the same values. */
  defaultStrategy?: LinkPrefetchValue;
  hoverDelay?: number;
  cacheFor?: CacheForInput;
};

/** Options of a framework adapter's pages plugin. */
export type PagesPluginOptions = {
  root?: string;
  viewTransitions?: boolean;
  prefetch?: PrefetchConfig;
  /** WebMCP tools generated client entries offer to agents in the browser. */
  webmcp?: WebMcpConfig;
};

/**
 * `prefetch` with its defaults: Links prefetch only when they ask to, with a 75 ms
 * hover delay and a 30 second cache.
 */
export function resolvePrefetchConfig(
  prefetch: PrefetchConfig | undefined,
): Required<PrefetchConfig> {
  const defaultStrategy = prefetch?.defaultStrategy ?? false;
  assertLinkPrefetchValue(defaultStrategy, 'prefetch.defaultStrategy');
  return {
    defaultStrategy,
    hoverDelay: prefetch?.hoverDelay ?? 75,
    cacheFor: prefetch?.cacheFor ?? '30s',
  };
}

type CreatePagesPluginOptions = {
  name: string;
  root?: string;
  generateRenderer: (scan: PageScanResult, isDev: boolean) => string;
  generateClient: (scan: PageScanResult, staticPageData: StaticPageDataBuildOptions) => string;
  config: (context: PagesPluginContext) => UserConfig | void | Promise<UserConfig | void>;
};

/** Shared Vite lifecycle; adapters own their generated code and environment configuration. */
export function createPagesPlugin(pagesDir: string, options: CreatePagesPluginOptions): Plugin {
  let pageScan: PageScanResult | null = null;
  let isDev = false;
  let viteConfig: ResolvedConfig | undefined;
  let clientExtensions: Array<PagesClientExtension> = [];
  const root = options.root ?? dirname(pagesDir);
  const normalizedPagesDir = normalizePath(pagesDir);
  let pendingRescan: Promise<void> | null = null;
  async function rescanPages(): Promise<void> {
    pageScan = existsSync(pagesDir)
      ? await scanPages(root, { pagesDir, environment: isDev ? 'dev' : 'prod' })
      : null;
  }

  function runRescan(): Promise<void> {
    pendingRescan ??= rescanPages().finally(() => {
      pendingRescan = null;
    });
    return pendingRescan;
  }

  return {
    name: options.name,

    async buildStart() {
      await runRescan();
    },

    resolveId: {
      filter: { id: /^virtual:void-pages-(renderer|client)$/ },
      handler(id) {
        return '\0' + id;
      },
    },

    load: {
      // Vite virtual module null-byte prefix
      filter: { id: /^\0virtual:void-pages-(renderer|client)$/ },
      async handler(id) {
        if (isDev && pendingRescan) {
          await pendingRescan;
        }
        if (!pageScan && existsSync(pagesDir)) {
          await runRescan();
        }
        if (id === '\0' + RENDERER_ID) {
          if (!pageScan) {
            return "export function renderPage() { throw new Error('No pages found'); }";
          }
          return options.generateRenderer(pageScan, isDev);
        }
        if (id === '\0' + CLIENT_ENTRY_ID) {
          if (!pageScan) {
            return '';
          }
          // Static page-data files are emitted only during production prerendering.
          const staticPageData = isDev
            ? { enabled: false, fastPath: false }
            : resolveStaticPageDataBuildOptions(root, { publicDir: viteConfig?.publicDir });
          return (
            options.generateClient(pageScan, staticPageData) +
            generateClientExtensionCode(pageScan, clientExtensions)
          );
        }
      },
    },

    configureServer(server) {
      async function handlePagesChange(
        path: string,
        event: 'add' | 'change' | 'unlink',
      ): Promise<void> {
        const normalizedPath = normalizePath(path);
        if (
          normalizedPath !== normalizedPagesDir &&
          !normalizedPath.startsWith(normalizedPagesDir + '/')
        ) {
          return;
        }
        if (event === 'change' && !normalizedPath.endsWith('.md')) {
          return;
        }
        try {
          await runRescan();
        } catch (error) {
          // Keep the last good scan; the next change rescans.
          server.config.logger.error(error instanceof Error ? error.message : String(error), {
            error: error instanceof Error ? error : undefined,
            timestamp: true,
          });
          return;
        }
        for (const env of Object.values(server.environments)) {
          for (const id of ['\0' + RENDERER_ID, '\0' + CLIENT_ENTRY_ID]) {
            const mod = env.moduleGraph.getModuleById(id);
            if (mod) {
              env.moduleGraph.invalidateModule(mod);
            }
          }
        }
      }

      server.watcher.on('add', (path) => handlePagesChange(path, 'add'));
      server.watcher.on('change', (path) => handlePagesChange(path, 'change'));
      server.watcher.on('unlink', (path) => handlePagesChange(path, 'unlink'));
    },

    configResolved(config) {
      viteConfig = config;
      clientExtensions = collectClientExtensions(config.plugins);
    },

    config(_, env) {
      // Set before the early return: pages/ may be created after the server starts.
      isDev = env.command === 'serve';
      if (!existsSync(pagesDir)) {
        return;
      }
      return options.config({
        isDev,
        async scan() {
          await runRescan();
          return pageScan;
        },
      });
    },
  };
}
