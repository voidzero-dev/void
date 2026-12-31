import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'pathslash';
import { loadEnv, mergeConfig, normalizePath } from 'vite';
import type { Plugin, ResolvedConfig, Rolldown, UserConfig } from 'vite';
import { convertRedirectsConfig, convertRewritesConfig, readConfig } from '../config.ts';
import type { RoutingConfig } from '../config.ts';
import { onProjectChange } from '../project/index.ts';
import { readProjectPages } from '../project/pages.ts';
import { deriveFromSource } from '../shared/source-analysis-cache.ts';
import { computePagesBuildId, endPagesBuild } from './build-id-source.ts';
import type { PagesBuildInputs } from './build-id-source.ts';
import { PAGES_BUILD_ID_DEFINE } from './build-id.ts';
import {
  appSetsCodeSplitting,
  firstLoadChunkGroups,
  orderStyles,
  recordClientEntryGraph,
} from './first-load-chunks.ts';
import type { ClientEntryGraph, PagesClientEntries } from './first-load-chunks.ts';
import { clientEntryRootLayout } from './layout-resolution.ts';
import { escapeRegex, generateComponentManifest } from './manifest.ts';
import { hotPageModuleCode } from './page-hot.ts';
import { assertLinkPrefetchValue, DEFAULT_CACHE_FOR } from './prefetch.ts';
import type { CacheForInput, LinkPrefetchValue } from './prefetch.ts';
import type { ClientRoutingRule } from './routing-rules.ts';
import { componentExports } from './scan.ts';
import { resolveStaticPageDataBuildOptions } from './static-data.ts';
import type { StaticPageDataBuildOptions } from './static-data.ts';
import type { PageDefinition, PageScanResult } from './types.ts';

const RENDERER_ID = 'virtual:void-pages-renderer';
const CLIENT_ENTRY_ID = 'virtual:void-pages-client';
/** The client build's input name for the root layout; see `clientEntryRootLayout`. */
const ROOT_LAYOUT_INPUT = 'pages-root-layout';

/**
 * Whether the client output can have more than one chunk. A single-bundle build
 * (`codeSplitting: false`) takes one input only, so the root layout can't be an entry of its own.
 */
function splitsClientOutput(
  output: Rolldown.OutputOptions | Array<Rolldown.OutputOptions> | undefined,
): boolean {
  return (Array.isArray(output) ? output : [output]).every(
    (options) => options?.codeSplitting !== false && options?.inlineDynamicImports !== true,
  );
}

// The generated client entry reaches void/pages-client, which imports devalue, through a virtual
// module and the adapter package, so the client scan does not find it. A linked void is served as
// source, and the first page load would find devalue and run the optimizer again.
const DEV_CLIENT_CONFIG: UserConfig = {
  environments: { client: { optimizeDeps: { include: ['void > devalue'] } } },
};

type PagesPluginContext = {
  isDev: boolean;
  scan: () => Promise<PageScanResult | null>;
};

/** The `prefetch` option of a framework adapter plugin. */
export type PrefetchConfig = {
  /** How a Link without its own `prefetch` prop prefetches. Accepts the same values. */
  defaultStrategy?: LinkPrefetchValue | undefined;
  hoverDelay?: number | undefined;
  cacheFor?: CacheForInput | undefined;
  /**
   * A browser module whose default export is a factory for the `context` each page's
   * `prefetch` receives. A relative path resolves from the project root; a bare specifier
   * names a package. Its result is merged after those of data integrations.
   */
  context?: string | undefined;
};

/** Options of a framework adapter's pages plugin. */
export type PagesPluginOptions = {
  root?: string | undefined;
  viewTransitions?: boolean | undefined;
  prefetch?: PrefetchConfig | undefined;
  /**
   * Restore the saved scroll position on back/forward and reload. Defaults to `true`.
   * Turn it off to open those visits at the hash target or the top, like a new visit.
   */
  scrollRestoration?: boolean | undefined;
  /**
   * Reload the destination when a tab navigates against a newer deployment.
   * Defaults to `true`. Turn it off to keep error boundaries in charge.
   */
  deployRecovery?: boolean | undefined;
};

/**
 * `prefetch` with its defaults: Links prefetch only when they ask to, with a 75 ms
 * hover delay and a 30 second cache.
 */
export function resolvePrefetchConfig(
  prefetch: PrefetchConfig | undefined,
): Required<Omit<PrefetchConfig, 'context'>> {
  const defaultStrategy = prefetch?.defaultStrategy ?? false;
  assertLinkPrefetchValue(defaultStrategy, 'prefetch.defaultStrategy');
  return {
    defaultStrategy,
    hoverDelay: prefetch?.hoverDelay ?? 75,
    cacheFor: prefetch?.cacheFor ?? DEFAULT_CACHE_FOR,
  };
}

/**
 * The `api` key a Vite plugin sets to the specifier of a prefetch context module, so a data
 * integration can provide its client without app configuration.
 */
export const PREFETCH_CONTEXT_API = 'voidPrefetchContext';

function resolvePrefetchContextModule(specifier: unknown, root: string, source: string): string {
  if (typeof specifier !== 'string' || specifier === '') {
    throw new Error(
      `${source}: Expected the path of a module, such as "./src/prefetch-context.ts".`,
    );
  }
  return specifier.startsWith('.') || isAbsolute(specifier)
    ? normalizePath(resolve(root, specifier))
    : specifier;
}

/** The prefetch context modules data integrations register through their plugin `api`, in plugin order. */
function integrationPrefetchContexts(
  plugins: ReadonlyArray<{ name: string; api?: unknown }>,
  root: string,
): Array<string> {
  const modules: Array<string> = [];
  for (const plugin of plugins) {
    const api = plugin.api;
    if (typeof api === 'object' && api !== null && Object.hasOwn(api, PREFETCH_CONTEXT_API)) {
      modules.push(
        resolvePrefetchContextModule(
          (api as Record<string, unknown>)[PREFETCH_CONTEXT_API],
          root,
          `${plugin.name} api.${PREFETCH_CONTEXT_API}`,
        ),
      );
    }
  }
  return modules;
}

/**
 * The client entry's `prefetchContext` option as code: lazy imports of each context module,
 * integrations in plugin order and then the app's `prefetch.context`, each once. Loaded the
 * first time a page's `prefetch` runs; `undefined` when there are none.
 */
function prefetchContextLoader(
  integrations: ReadonlyArray<string>,
  appContext: unknown,
  root: string,
): string {
  const modules = [...integrations];
  if (appContext !== undefined) {
    modules.push(resolvePrefetchContextModule(appContext, root, 'prefetch.context'));
  }
  const unique = [...new Set(modules)];
  if (unique.length === 0) {
    return 'undefined';
  }
  return `() => Promise.all([${unique.map((id) => `import(${JSON.stringify(id)})`).join(', ')}])`;
}

/** The adapter runtime a generated client entry starts the Pages app with. */
export type PagesClientEntry = {
  /** The module that exports the start function, such as `@void/vue/pages-client`. */
  runtime: string;
  /** The exported function that takes a `PagesClientConfig` and returns `{ router }`. */
  start: string;
  /** The adapter's options that configure the client router. */
  options?:
    | Pick<PagesPluginOptions, 'viewTransitions' | 'prefetch' | 'scrollRestoration'>
    | undefined;
  /** Imports the entry needs for `config`. */
  imports?: string | undefined;
  /** Adapter-specific properties of the start config, as object literal code. */
  config?: string | undefined;
};

/**
 * The client entry module: the page manifest, and the call that starts the adapter's runtime
 * with the router options serialized from the build.
 */
export function generatePagesClientEntry(
  client: PagesClientEntry,
  scan: PageScanResult,
  pagesDir: string,
  build: {
    staticPageData: StaticPageDataBuildOptions;
    routingRules: Array<ClientRoutingRule>;
    /** Code for the router's `prefetchContext` option. */
    prefetchContext: string;
  },
): string {
  const { defaultStrategy, hoverDelay, cacheFor } = resolvePrefetchConfig(client.options?.prefetch);
  const imports = client.imports ? '\n' + client.imports : '';
  const config = client.config ? '\n  ' + client.config : '';
  return `import { ${client.start} } from ${JSON.stringify(client.runtime)};
import { latestHotPageModule } from "void/pages-client";
import { parseCacheFor } from "void/pages-prefetch";${imports}

${generateComponentManifest(scan, pagesDir)}

const { router } = await ${client.start}({
  components,
  layoutTree,
  routeMeta,
  boundaryManifest,
  matchRoute,
  dev: import.meta.env.DEV,
  hotPageModule: import.meta.env.DEV ? latestHotPageModule : undefined,
  prefetchContext: ${build.prefetchContext},
  routingRules: ${JSON.stringify(build.routingRules)},
  staticPageData: ${build.staticPageData.enabled},
  staticPageDataFastPath: ${build.staticPageData.fastPath},
  viewTransitions: ${!!client.options?.viewTransitions},
  scrollRestoration: ${client.options?.scrollRestoration !== false},
  prefetchHoverDelay: ${hoverDelay},
  prefetchDefaultCacheFor: parseCacheFor(${JSON.stringify(cacheFor)}),
  prefetchDefaultStrategy: ${JSON.stringify(defaultStrategy)},${config}
});
export { router };
`;
}

type CreatePagesPluginOptions = {
  name: string;
  root?: string | undefined;
  /** The adapter's `prefetch.context` option. */
  prefetchContext?: string | undefined;
  deployRecovery?: boolean | undefined;
  generateRenderer: (scan: PageScanResult, isDev: boolean) => string;
  /** How the browser starts: the adapter's runtime and the router options it passes on. */
  client: PagesClientEntry;
  config: (context: PagesPluginContext) => UserConfig | void | Promise<UserConfig | void>;
};

/**
 * The files that are not app source: the build output of every environment, and
 * assets that never take part in a chunk hash.
 */
export function buildIdExcludes(root: string, userConfig: UserConfig): Array<string> {
  const dirs = new Set<string>(['dist']);
  const add = (dir: unknown) => {
    if (typeof dir === 'string') {
      dirs.add(dir);
    }
  };
  add(userConfig.build?.outDir);
  for (const environment of Object.values(userConfig.environments ?? {})) {
    add(environment?.build?.outDir);
  }
  add(userConfig.publicDir === undefined ? 'public' : userConfig.publicDir);
  return [...dirs].map((dir) => (isAbsolute(dir) ? dir : join(root, dir)));
}

/** Entries sorted by key, so the order they were written in does not change the id. */
export function sortedEntries(record: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Values the client bundle inlines without appearing in a source file: the
 * env vars Vite exposes, and the app's `define` entries. Two builds that differ
 * only here still emit different chunks, so the id has to cover them.
 */
export function clientBuildInputs(
  root: string,
  userConfig: UserConfig,
  mode: string,
): PagesBuildInputs {
  const { envDir } = userConfig;
  // `false` skips the .env files, but shell values still reach the client.
  const env = loadEnv(
    mode,
    typeof envDir === 'string'
      ? isAbsolute(envDir)
        ? envDir
        : join(root, envDir)
      : (envDir ?? root),
    // Fixed-prefix VITE_ keys an env.ts declares reach the client whatever the prefix.
    [...new Set(['VITE_', ...[userConfig.envPrefix ?? []].flat()])],
  );
  return {
    // Vite also inlines MODE, BASE_URL, and DEV/PROD from NODE_ENV.
    env: JSON.stringify([
      sortedEntries(env),
      mode,
      userConfig.base ?? null,
      process.env.NODE_ENV ?? null,
    ]),
    // The client environment can add or override defines of its own.
    define: JSON.stringify([
      sortedEntries(userConfig.define ?? {}),
      sortedEntries(userConfig.environments?.client?.define ?? {}),
    ]),
  };
}

/**
 * The rules the client router applies before it looks up a page: `routing.rewrites`,
 * behind the `routing.redirects` the server checks first. Without rewrites there is
 * nothing to apply. Fallbacks and middleware rewrites depend on the request, so
 * only the server applies them.
 */
export function clientRoutingRules(routing: RoutingConfig | undefined): Array<ClientRoutingRule> {
  const rewrites = convertRewritesConfig(routing?.rewrites);
  if (!rewrites) {
    return [];
  }
  const redirects = convertRedirectsConfig(routing?.redirects) ?? [];
  return [
    ...redirects.map(({ source, host }) => ({ source, destination: null, host })),
    ...rewrites.map(({ source, destination, host }) => ({ source, destination, host })),
  ];
}

/**
 * Registers the manifest's matcher for `matchPage()` before the generated module
 * runs, so it is ready when the first page renders. Every generated renderer and
 * client entry includes `generateComponentManifest`, which declares the matcher.
 */
function withPageMatcher(code: string, routingRules: Array<ClientRoutingRule>): string {
  return [
    'import { registerPageMatcher as __voidRegisterPageMatcher } from "void/pages-client";',
    `__voidRegisterPageMatcher(__voidMatchRoute, ${JSON.stringify(routingRules)});`,
    code,
  ].join('\n');
}

/** Whether a build's input includes the Pages client entry, which adapters add when a page hydrates. */
function buildsPagesClient(input: Rolldown.InputOption | undefined): boolean {
  return typeof input === 'object' && Object.values(input).includes(CLIENT_ENTRY_ID);
}

/** Shared Vite lifecycle; adapters own their generated code and environment configuration. */
export function createPagesPlugin(pagesDir: string, options: CreatePagesPluginOptions): Plugin {
  let pageScan: PageScanResult | null = null;
  let isDev = false;
  let viteConfig: ResolvedConfig | undefined;
  let integrationContexts: Array<string> = [];
  const root = options.root ?? dirname(pagesDir);
  const normalizedPagesDir = normalizePath(pagesDir);

  /** Whether a saved page added or removed its `clientProps` export, which the client manifest records. */
  function clientPropsChanged(normalizedPath: string): boolean {
    const page = hotPage(normalizedPath);
    if (!page || page.componentPath.endsWith('.md')) {
      return false;
    }
    try {
      // The same analysis the next page scan reads, so the save is parsed once.
      const saved = deriveFromSource(normalizedPath, 'page-exports', (source) =>
        componentExports(source, page.componentPath),
      );
      // A half-typed save keeps the last scan, and Vite's error overlay.
      return !saved.parseErrors && saved.clientProps !== Boolean(page.clientProps);
    } catch {
      return false;
    }
  }

  let rescanning: Promise<void> | null = null;
  let queuedRescan: Promise<void> | null = null;
  // Component ids of the pages that run in the browser, by normalized file path.
  let hotPages: { scan: PageScanResult; pages: Map<string, PageDefinition> } | null = null;
  /** The page that runs in the browser from this normalized file path. */
  function hotPage(file: string): PageDefinition | undefined {
    if (!pageScan) {
      return undefined;
    }
    if (hotPages?.scan !== pageScan) {
      const pages = pageScan.pages.filter((page) => !page.island);
      hotPages = {
        scan: pageScan,
        pages: new Map(
          pages.map((page) => [normalizePath(resolve(pagesDir, page.componentPath)), page]),
        ),
      };
    }
    return hotPages.pages.get(file);
  }
  async function rescanPages(): Promise<void> {
    pageScan = existsSync(pagesDir)
      ? await readProjectPages(root, { pagesDir, environment: isDev ? 'dev' : 'prod' })
      : null;
  }

  /**
   * Rescan the pages. A call during a rescan queues one more after it: the running rescan may
   * have listed the pages before the file that prompted this call existed. Calls while one is
   * queued share it.
   */
  function runRescan(): Promise<void> {
    if (!rescanning) {
      rescanning = rescanPages().finally(() => {
        rescanning = null;
      });
      return rescanning;
    }
    queuedRescan ??= rescanning
      .catch(() => {})
      .then(() => {
        queuedRescan = null;
        return runRescan();
      });
    return queuedRescan;
  }

  const clientEntryGraph: ClientEntryGraph = {
    entries: new Set(),
    pagesLoad: new Set(),
    otherEntriesLoad: new Set(),
    otherEntriesLazy: new Set(),
    layoutGroups: new Map(),
    styleOrders: new Map(),
  };
  // The client build's entries that belong to the Pages client, so `common` leaves them out.
  let pagesClientEntries: PagesClientEntries = { client: '\0' + CLIENT_ENTRY_ID };
  let groupsFirstLoad = false;

  return {
    name: options.name,

    // Adds the root layout as a second entry of the client build that the Pages client entry
    // already is in, so what the layout imports counts as loaded up front.
    async options(rolldownOptions) {
      const { input } = rolldownOptions;
      if (
        isDev ||
        this.environment?.config.consumer !== 'client' ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        input['pages-client'] !== CLIENT_ENTRY_ID ||
        // The app's own input of that name stays. The layout then loads as on main, lazily.
        ROOT_LAYOUT_INPUT in input ||
        !splitsClientOutput(this.environment.config.build.rolldownOptions.output)
      ) {
        return;
      }
      if (!pageScan) {
        await runRescan();
      }
      const root = pageScan && clientEntryRootLayout(pageScan);
      if (root) {
        const moduleId = (file: string) => `${normalizedPagesDir}/${file}`;
        const layoutEntry = moduleId(root.layout.filePath);
        pagesClientEntries = {
          ...pagesClientEntries,
          rootLayout: layoutEntry,
          insideRootLayout: root.optedOut ? new Set([...root.inside].map(moduleId)) : undefined,
        };
        return { ...rolldownOptions, input: { ...input, [ROOT_LAYOUT_INPUT]: layoutEntry } };
      }
    },

    async buildStart() {
      await runRescan();
    },

    buildEnd() {
      if (this.environment.config.consumer === 'client') {
        recordClientEntryGraph(this, pagesClientEntries, clientEntryGraph);
      }
    },

    // Groups what the first page loads, unless the app chose its own splitting. Rolldown asks for
    // the output options before it builds, so the groups read the entry graph only once it writes.
    // A group file runs every module in it as soon as it loads, and the client entry imports the
    // shell, so what only the root layout imports would run as the entry starts, where a throw
    // can't be caught. Strict execution order runs each module when its importer does, so those
    // modules run inside the client's `import()` of the layout, which shows the error page.
    outputOptions(output) {
      const { consumer, build } = this.environment.config;
      // Vite writes outputs one at a time. Each one chooses its own stylesheet order.
      groupsFirstLoad =
        consumer === 'client' &&
        buildsPagesClient(build.rolldownOptions.input) &&
        !appSetsCodeSplitting(output);
      if (groupsFirstLoad) {
        return {
          ...output,
          strictExecutionOrder: output.strictExecutionOrder ?? true,
          codeSplitting: {
            // The app's `inlineChunks`, if it sets that.
            ...(typeof output.codeSplitting === 'object' && output.codeSplitting),
            ...firstLoadChunkGroups(clientEntryGraph),
          },
        };
      }
    },

    // Runs before Vite's own output plugins, which write the manifest and the preload lists.
    generateBundle(_, bundle) {
      if (this.environment.config.consumer === 'client' && groupsFirstLoad) {
        orderStyles(bundle, clientEntryGraph);
      }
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
        const pendingRescan = queuedRescan ?? rescanning;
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
          return withPageMatcher(
            options.generateRenderer(pageScan, isDev),
            clientRoutingRules(readConfig(root).routing),
          );
        }
        if (id === '\0' + CLIENT_ENTRY_ID) {
          if (!pageScan) {
            return '';
          }
          // Static page-data files are emitted only during production prerendering.
          const staticPageData = isDev
            ? { enabled: false, fastPath: false }
            : resolveStaticPageDataBuildOptions(root, { publicDir: viteConfig?.publicDir });
          const routingRules = clientRoutingRules(readConfig(root).routing);
          return withPageMatcher(
            generatePagesClientEntry(options.client, pageScan, pagesDir, {
              staticPageData,
              routingRules,
              prefetchContext: prefetchContextLoader(
                integrationContexts,
                options.prefetchContext,
                root,
              ),
            }),
            routingRules,
          );
        }
      },
    },

    // Each adapter compiles its pages in an earlier plugin. No hook `order`: a 'post' transform
    // would run after Vite's import analysis, which must see the acceptExports call.
    transform: {
      filter: { id: new RegExp('^' + escapeRegex(normalizedPagesDir) + '/') },
      handler(code, id) {
        if (!isDev || this.environment.config.consumer !== 'client') {
          return undefined;
        }
        const componentId = hotPage(id)?.componentId;
        return componentId === undefined
          ? undefined
          : { code: code + hotPageModuleCode(id, componentId), map: null };
      },
    },

    configureServer(server) {
      onProjectChange(server, async ({ event, path: normalizedPath }) => {
        if (
          normalizedPath !== normalizedPagesDir &&
          !normalizedPath.startsWith(normalizedPagesDir + '/')
        ) {
          return;
        }
        // A saved page that added or removed `clientProps` changes the client route
        // metadata, which an open tab only reads when it loads.
        const reload = event === 'change' && clientPropsChanged(normalizedPath);
        if (event === 'change' && !normalizedPath.endsWith('.md') && !reload) {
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
        if (reload) {
          server.environments.client?.hot.send({ type: 'full-reload' });
        }
      });
    },

    configResolved(config) {
      viteConfig = config;
      integrationContexts = integrationPrefetchContexts(config.plugins ?? [], root);
    },

    // Every environment has resolved its config, and so read the id, by now. The
    // next build in this process hashes again.
    buildApp: {
      order: 'post',
      async handler() {
        endPagesBuild(root);
      },
    },

    config(userConfig, env) {
      // Set before the early return: pages/ may be created after the server starts.
      const dev = env.command === 'serve';
      isDev = dev;
      if (!existsSync(pagesDir)) {
        return;
      }
      const pagesConfig = options.config({
        isDev,
        async scan() {
          await runRescan();
          return pageScan;
        },
      });
      const withBuildId = (resolved: UserConfig | void): UserConfig | void => {
        // The dev server serves a single build, so a tab never outlives the chunks
        // it imported. Leaving the id undefined keeps every build check a no-op there.
        // An app that only has island pages needs the id too: it has no `resolved` config
        // here, but its pages load the islands client.
        if (dev) {
          return mergeConfig(resolved ?? {}, DEV_CLIENT_CONFIG);
        }
        if (options.deployRecovery === false) {
          return resolved;
        }
        // An explicit app define pins the id, for a fixture or for one that
        // outlives this process such as a commit sha. Vite applies it as written.
        if (userConfig.define?.[PAGES_BUILD_ID_DEFINE] !== undefined) {
          return resolved;
        }
        // One id per build for every environment: computePagesBuildId keeps the
        // first one until the build ends (the Worker bundle for ISR builds, buildApp
        // otherwise), whichever plugin instance asks.
        const buildId = computePagesBuildId(
          root,
          buildIdExcludes(root, userConfig),
          clientBuildInputs(root, userConfig, env.mode),
        );
        return {
          ...resolved,
          define: {
            ...resolved?.define,
            [PAGES_BUILD_ID_DEFINE]: JSON.stringify(buildId),
          },
        };
      };
      return pagesConfig instanceof Promise
        ? pagesConfig.then(withBuildId)
        : withBuildId(pagesConfig);
    },
  };
}
