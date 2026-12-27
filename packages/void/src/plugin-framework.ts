import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import MagicString from 'magic-string';
import { toSlash } from 'pathslash';
import { defaultServerConditions, normalizePath } from 'vite';
import type { Plugin } from 'vite';
import type { ApplicationAnalysis } from './application-analysis.ts';
import type { resolveLiveBindingConfig } from './cli/wrangler.ts';
import {
  ensureWranglerCompat,
  ensureWranglerCompatibilityDate,
  ensureWranglerCompatibilityFlags,
  ensureWranglerNodejsAlsFlag,
  readWranglerCompat,
  syncWranglerBindings,
} from './cli/wrangler.ts';
import type { readConfig } from './config.ts';
import { getDatabaseCasing } from './config.ts';
import { findDependencyClosure, findVoidDependentPackages } from './installed-packages.ts';
import { localDataMatcher } from './local-d1.ts';
import type { resolveLocalD1Target } from './local-d1.ts';
import { voidLog } from './log.ts';
import { bindingRuntimePlugin } from './plugin-binding-runtime.ts';
import { devTriggerSecretGuardPlugin } from './plugin-dev-config.ts';
import { devTriggersHintPlugin } from './plugin-dev-triggers-hint.ts';
import { drizzlePlugin } from './plugin-drizzle.ts';
import { envClientFoldPlugin } from './plugin-env-client-fold.ts';
import { envClientGuardPlugin } from './plugin-env-client-guard.ts';
import { envSchemaPlugin } from './plugin-env-schema.ts';
import {
  analogDevTriggerInjectPlugin,
  astroDevTriggerInjectPlugin,
  frameworkTriggersDispatchPath,
  frameworkTriggersPlugin,
  hasOwnAstroMiddleware,
  nitroDevTriggerInjectPlugin,
} from './plugin-framework-triggers.ts';
import { migrationPlugin } from './plugin-migration.ts';
import { configRestartPlugin } from './plugin-restart.ts';
import {
  createBareVoidRedirectPlugin,
  createCloudflareBuiltinsExternalPlugin,
} from './plugin-worker-environment.ts';
import { isClientEnvKey } from './shared/env.ts';
import { injectSvelteKitBuildHooks, injectSvelteKitHooks } from './sveltekit-hooks-transform.ts';

const handlerFile = fileURLToPath(import.meta.resolve('#self/handler'));
const envModuleFile = fileURLToPath(import.meta.resolve('#self/_env'));
const envPublicFile = fileURLToPath(import.meta.resolve('#self/env'));
// Packages Void depends on are installed for code in this directory.
const voidDir = toSlash(import.meta.dirname);

const ASTRO_SERVER_ENTRY = '@astrojs/cloudflare/entrypoints/server';
const ASTRO_SCOPED_SERVER_ENTRY = '\0void:astro-server-entry';
const ASTRO_HANDLER = '@astrojs/cloudflare/handler';
const ASTRO_SCOPED_HANDLER = '\0void:astro-handler';

/**
 * A define value as Vite writes it into code (its handleDefineValue): a string is code, anything
 * else is JSON.
 */
function defineValue(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The real path, so a symlinked id (`preserveSymlinks`) or a Windows short name still matches. */
function realPath(file: string): string {
  try {
    return normalizePath(realpathSync.native(file));
  } catch {
    return normalizePath(file);
  }
}

const IMPORT_META_ENV = 'import.meta.env';

function isNameChar(char: string | undefined): boolean {
  return (
    char !== undefined &&
    ((char >= 'a' && char <= 'z') ||
      (char >= 'A' && char <= 'Z') ||
      (char >= '0' && char <= '9') ||
      char === '_' ||
      char === '$')
  );
}

/**
 * Where `import.meta.env` stands on its own: not inside a longer name, and not a property like
 * `a.import.meta.env`.
 */
export function findImportMetaEnv(code: string): Array<number> {
  const starts: Array<number> = [];
  let index = code.indexOf(IMPORT_META_ENV);
  while (index !== -1) {
    const before = code[index - 1];
    if (
      !isNameChar(before) &&
      before !== '.' &&
      !isNameChar(code[index + IMPORT_META_ENV.length])
    ) {
      starts.push(index);
    }
    index = code.indexOf(IMPORT_META_ENV, index + IMPORT_META_ENV.length);
  }
  return starts;
}

// In a build, Astro copies each private env value (from `.env` files or the build shell) into
// any server module that reads `import.meta.env` as a whole and has that variable's name anywhere
// in its text, comments included. `void/env` reads the whole object to pick its `VITE_*` values,
// so before Astro sees that module, swap the read for those values, built as Vite's define builds
// them. Astro then finds no `import.meta.env` there and copies nothing.
export function createAstroPublicEnvPlugin(file: string = envPublicFile): Plugin {
  const envPublicPath = realPath(file);
  let astroBuildEnv: Record<string, unknown> = {};
  return {
    name: 'void:astro-public-env',
    apply: 'build',
    enforce: 'pre',
    configResolved(resolvedConfig) {
      // Keep the shared object, not a copy: Void's env plugin adds schema defaults to it in its
      // own configResolved hook, and Vite runs those hooks concurrently.
      astroBuildEnv = resolvedConfig.env;
    },
    transform: {
      filter: { id: /[\\/]env[\\/]public\.mjs$/ },
      handler(code, id) {
        if (this.environment?.name === 'client' || realPath(id) !== envPublicPath) {
          return;
        }
        // Build the object as Vite's define does: the env values, then each define of an
        // `import.meta.env.*` key, which wins and keeps its value as code.
        const values: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(astroBuildEnv)) {
          if (isClientEnvKey(key)) {
            values[key] = JSON.stringify(value);
          }
        }
        for (const [key, value] of Object.entries(this.environment.config.define ?? {})) {
          const name = key.slice('import.meta.env.'.length);
          if (key.startsWith('import.meta.env.') && isClientEnvKey(name)) {
            values[name] = value;
          }
        }
        const object = `{${Object.keys(values)
          .sort()
          .map((key) => `${JSON.stringify(key)}: ${defineValue(values[key])}`)
          .join(', ')}}`;
        const ms = new MagicString(code);
        for (const start of findImportMetaEnv(code)) {
          ms.overwrite(start, start + IMPORT_META_ENV.length, `(${object})`);
        }
        return ms.hasChanged()
          ? { code: ms.toString(), map: ms.generateMap({ hires: true }) }
          : undefined;
      },
    },
  };
}

export function createFrameworkPlugins(input: {
  readonly localD1: ReturnType<typeof resolveLocalD1Target>;
  readonly root: string;
  readonly directCloudflareDestination: boolean;
  readonly bindings: ApplicationAnalysis['bindings'];
  readonly config: ReturnType<typeof readConfig>;
  readonly dialect: ApplicationAnalysis['dialect'];
  readonly application: ApplicationAnalysis;
  readonly bindingNames: ApplicationAnalysis['bindingNames'];
  readonly websocketRoutes: ApplicationAnalysis['allWebsockets'];
  readonly liveConfig: ReturnType<typeof resolveLiveBindingConfig> | undefined;
  readonly detected: NonNullable<ApplicationAnalysis['framework']>;
  readonly clientStubsPlugin: Plugin;
  readonly serverRuntimeOptimizerPlugin: Plugin;
  readonly devTriggerToken: string;
  readonly implicitDeployGuard: Plugin;
}): Array<Plugin> {
  const {
    localD1,
    root,
    directCloudflareDestination,
    bindings,
    config,
    dialect,
    application,
    bindingNames,
    websocketRoutes,
    liveConfig,
    detected,
    clientStubsPlugin,
    serverRuntimeOptimizerPlugin,
    devTriggerToken,
    implicitDeployGuard,
  } = input;
  const frameworkPersistRoot = localD1.persistRoot;
  const syncFrameworkCompat = (compat: ReturnType<typeof readWranglerCompat>) => {
    const syncedDate = ensureWranglerCompatibilityDate(root, compat.compatibilityDate);
    if (syncedDate) {
      voidLog('Synced compatibility_date to Cloudflare config');
    }
    if (compat.compatibilityFlags && compat.compatibilityFlags.length > 0) {
      const syncedFlags = ensureWranglerCompatibilityFlags(root, compat.compatibilityFlags);
      if (syncedFlags) {
        voidLog('Synced compatibility_flags to Cloudflare config');
      }
    }
  };

  // Adapters read the root Wrangler file by default, so a project with no config gets
  // the date there instead of in a new void.config.ts.
  const ensureFrameworkCompat = () =>
    ensureWranglerCompat(root, config, undefined, { rootWrangler: true });

  // Ensure required compat flags are written before framework adapters
  // initialize Cloudflare dev runtime / Miniflare.
  const wranglerCompatPlugin: Plugin = {
    name: 'void:wrangler-compat',
    enforce: 'pre',
    config(_, env) {
      syncFrameworkCompat(ensureFrameworkCompat());
      if (env.command !== 'serve') {
        return;
      }
      const synced = ensureWranglerNodejsAlsFlag(root);
      if (synced) {
        voidLog('Synced nodejs_als to Cloudflare config');
      }
    },
    buildStart() {
      syncFrameworkCompat(ensureFrameworkCompat());
    },
    configureServer() {
      syncFrameworkCompat(ensureFrameworkCompat());
    },
  };

  // Sync before framework adapters read Wrangler during Vite configuration.
  // Repeat at configResolved for adapters that create the file later.
  const syncFrameworkBindings = (command: string): void => {
    if (command !== 'serve') {
      return;
    }
    const synced = syncWranglerBindings(
      root,
      {
        ...bindings,
        needsD1: dialect === 'sqlite' && application.needsDatabase,
      },
      {
        bindingNames,
        ...(directCloudflareDestination && bindings.needsAI
          ? { directCloudflareAi: { gateway: config.ai?.gateway } }
          : {}),
        websockets: websocketRoutes,
        live: liveConfig,
      },
    );
    if (synced) {
      voidLog('Synced bindings to Cloudflare config');
    }
  };

  const localDataWatchPlugin: Plugin = {
    name: 'void:local-data-watch',
    apply: 'serve',
    config(userConfig) {
      // `null` turns the watcher off, as in the server Astro starts to generate types.
      if (userConfig.server?.watch !== null) {
        return { server: { watch: { ignored: [localDataMatcher(frameworkPersistRoot)] } } };
      }
    },
  };

  const wranglerSyncPlugin: Plugin = {
    name: 'void:wrangler-sync',
    enforce: 'pre',
    config(_, env) {
      syncFrameworkBindings(env.command);
    },
    configResolved(resolvedConfig) {
      syncFrameworkCompat(readWranglerCompat(root, config));
      syncFrameworkBindings(resolvedConfig.command);
    },
  };

  // Nuxt's SSR Vite server can inherit the client HTTP server while also
  // receiving its own HMR port. That attaches two upgrade handlers to the
  // same socket under current Vite, so keep the SSR transport on its
  // dedicated port. Update both keys for Vite 7 and Vite 8 compatibility.
  const nuxtVite8WebSocketCompatPlugin: Plugin | undefined =
    detected.name === 'nuxt'
      ? {
          name: 'void:nuxt-vite8-websocket-compat',
          enforce: 'post',
          configResolved(resolvedConfig) {
            if (!resolvedConfig.build.ssr) {
              return;
            }
            if (
              typeof resolvedConfig.server.hmr === 'object' &&
              resolvedConfig.server.hmr.port !== undefined
            ) {
              resolvedConfig.server.hmr = {
                ...resolvedConfig.server.hmr,
                server: undefined,
              };
            }
            if (
              typeof resolvedConfig.server.ws === 'object' &&
              resolvedConfig.server.ws.port !== undefined
            ) {
              resolvedConfig.server.ws = {
                ...resolvedConfig.server.ws,
                server: undefined,
              };
            }
          },
        }
      : undefined;

  // SvelteKit hooks injection: transform get_hooks() to wrap `handle` with
  // withFrameworkRequest(adapter env, ...). Kit 2 passes event.platform.env;
  // Kit 3 exposes cloudflare:workers. This stores the env in
  // AsyncLocalStorage so void/db resolves it via envContext.getStore(), and
  // intercepts /__void/scheduled and /__void/queue so cron and queue
  // handlers run with the framework adapter's real bindings.
  // Single Miniflare instance (adapter-cloudflare's), no private APIs.
  const svelteKitHooksInjectPlugin: Plugin = {
    name: 'void:sveltekit-hooks-inject',
    apply: 'serve',
    config() {
      if (detected.class !== 'b') {
        return;
      }
      // Kit's dev server runs server code in Vite's Node SSR graph. That graph
      // externalizes a bare import resolving into node_modules before any plugin
      // sees it, so an installed void/db would load the package's D1 runtime
      // instead of the virtual module. Inlining keeps every void import, including
      // the injected env import below and those of PostgreSQL and MySQL apps'
      // installed packages that import void, in the graph that holds void/db's env
      // module. In a D1 app, a package's own void/db reads the same D1 binding, so
      // those packages stay with Node, unless `database.casing` is set: only the
      // virtual module applies it.
      const inlineDependents = dialect !== 'sqlite' || getDatabaseCasing(config) !== undefined;
      return {
        ssr: {
          noExternal: ['void', ...(inlineDependents ? findVoidDependentPackages(root) : [])],
        },
      };
    },
    resolveId: {
      order: 'pre',
      filter: { id: /^void$/ },
      handler() {
        if (detected.class !== 'b' || this.environment?.name === 'client') {
          return;
        }
        // Inlined, the package entry would load the whole Vite plugin into Kit's module
        // runner. Server code gets the lightweight handler subpath, as in Void apps.
        return handlerFile;
      },
    },
    transform: {
      filter: {
        id: [
          /\.svelte-kit\/generated\/server\/internal/,
          /\.svelte-kit\/generated\/dev\/server\.js/,
        ],
      },
      handler(code, id) {
        if (detected.class !== 'b') {
          return;
        }
        return injectSvelteKitHooks(code, id, frameworkTriggersDispatchPath(root));
      },
    },
  };

  // Astro's Cloudflare adapter owns the Worker entry. Void wraps the two modules through which an
  // app reaches the adapter's request handler: the adapter's server entry, which is the default
  // Worker entry, and `@astrojs/cloudflare/handler`, whose `handle()` an app's own Worker entry
  // calls. The server entry imports `handle` by a relative path, which this plugin does not see,
  // so each request is wrapped once.
  // - Each request runs as one request (`withFrameworkRequest`), as the Class A wrapper does,
  //   so request-scoped state works and void/db keeps one PostgreSQL or MySQL
  //   client per request instead of one per query. D1 reads stay on the primary.
  // - In dev, Void's own middleware answers `/__void/scheduled` and `/__void/queue`
  //   (`astroDevTriggerInjectPlugin`). When the app has its own middleware, Void cannot add
  //   one, so the wrapper sends these requests to the generated trigger dispatch before Astro
  //   sees them. A build never imports the dispatch file, which exists only in dev and embeds
  //   the dev-trigger token.
  let astroDevTriggers = false;
  const astroServerEntryPlugin: Plugin | undefined =
    detected.name === 'astro'
      ? {
          name: 'void:astro-server-entry',
          enforce: 'pre',
          // The dependency scan stops at a wrapper, a `\0` id, so it never records the module that
          // the wrapper imports. The Worker's imports reveal it later, and the optimizer runs a
          // second time on the first start. The adapter names its server entry for the optimizer;
          // name `handle()`'s module as well. The hook runs after the adapter's, which turns
          // discovery off in the server that `astro build` and `astro sync` start to generate
          // types: an include would be prebundled there for nothing.
          configEnvironment: {
            order: 'post',
            handler(_name, environment, { command }) {
              if (
                command === 'serve' &&
                environment.resolve?.conditions?.includes('workerd') &&
                !environment.optimizeDeps?.noDiscovery
              ) {
                return { optimizeDeps: { include: [ASTRO_HANDLER] } };
              }
            },
          },
          configResolved(resolvedConfig) {
            astroDevTriggers = resolvedConfig.command === 'serve' && hasOwnAstroMiddleware(root);
          },
          resolveId: {
            filter: { id: /^@astrojs\/cloudflare\/(?:entrypoints\/server(?:\.js)?|handler)$/ },
            handler(id, importer) {
              const scoped =
                id === ASTRO_HANDLER ? ASTRO_SCOPED_HANDLER : ASTRO_SCOPED_SERVER_ENTRY;
              if (
                // The wrapper's own import of the module it wraps.
                importer === scoped ||
                this.environment?.name === 'client'
              ) {
                return;
              }
              return scoped;
            },
          },
          load: {
            // \0 prefix is Vite's virtual module convention
            filter: { id: /^\0void:astro-(?:server-entry|handler)$/ },
            handler(id) {
              const wrapsHandle = id === ASTRO_SCOPED_HANDLER;
              const source = JSON.stringify(wrapsHandle ? ASTRO_HANDLER : ASTRO_SERVER_ENTRY);
              const imports = [
                wrapsHandle
                  ? `import { handle as original } from ${source};`
                  : `import original from ${source};`,
                `import { withFrameworkRequest } from ${JSON.stringify(envModuleFile)};`,
                ...(astroDevTriggers
                  ? [
                      `import { handleDevTrigger } from ${JSON.stringify(frameworkTriggersDispatchPath(root))};`,
                    ]
                  : []),
              ];
              const callOriginal = wrapsHandle
                ? 'original(request, env, ctx)'
                : 'original.fetch(request, env, ctx)';
              const respond = astroDevTriggers
                ? `async () => (await handleDevTrigger(request, env, ctx)) ?? ${callOriginal}`
                : `() => ${callOriginal}`;
              const body = (indent: string): string =>
                `${indent}const respond = ${respond};\n` +
                `${indent}return withFrameworkRequest(env, respond, ctx);`;
              // The wrapper's own `handle` takes the place of the one that `export *` passes on.
              const wrapped = wrapsHandle
                ? `export function handle(request, env, ctx) {\n${body('  ')}\n}`
                : `export default {\n  ...original,\n  fetch(request, env, ctx) {\n${body('    ')}\n  },\n};`;
              return `${imports.join('\n')}
export * from ${source};

${wrapped}
`;
            },
          },
        }
      : undefined;

  const astroPublicEnvPlugin = detected.name === 'astro' ? createAstroPublicEnvPlugin() : undefined;

  // SvelteKit builds its server in Vite's Node `ssr` environment, and the adapter's Worker runs
  // that output as it is. For PostgreSQL and MySQL, void/db's driver then fails in workerd: pg
  // loads pg-cloudflare's Node stub, and CommonJS requires of Node built-ins become
  // `createRequire(import.meta.url)`. A driver that Vite can resolve from the app root (npm, Yarn
  // and Bun installs, or an app that lists it) even stays external, and Void's browser-target
  // packaging bundles it with browser stubs. Build void/db as the Cloudflare plugin builds
  // Workers: void, drizzle-orm, the driver with every package it depends on, and installed
  // packages that import void. Other dependencies stay external, as in Kit's own build: Kit's
  // analyse step loads this output in Node, and a package's `workerd` build may import
  // `cloudflare:` modules (capnweb does). D1 apps keep Kit's output. Every app runs each request
  // as one request, as in dev, so request-scoped state works and void/db keeps one
  // PostgreSQL or MySQL client per request. D1 reads stay on the primary.
  const svelteKitWorkerBuildPlugin: Plugin | undefined =
    detected.class === 'b'
      ? {
          name: 'void:sveltekit-worker-build',
          apply: 'build',
          enforce: 'pre',
          configEnvironment(name, environment) {
            if (name !== 'ssr' || dialect === 'sqlite') {
              return;
            }
            return {
              resolve: {
                conditions: environment.resolve?.conditions
                  ? ['workerd', 'worker']
                  : ['workerd', 'worker', ...defaultServerConditions],
                noExternal: [
                  'void',
                  // By name as well: a Yarn PnP install has no node_modules to read. The
                  // driver's own dependencies then resolve only through it, so they are bundled.
                  'drizzle-orm',
                  dialect === 'mysql' ? 'mysql2' : 'pg',
                  ...findDependencyClosure('drizzle-orm', voidDir),
                  ...findDependencyClosure(dialect === 'mysql' ? 'mysql2' : 'pg', voidDir),
                  ...findVoidDependentPackages(root),
                ],
              },
              // Node output binds `require` at load with createRequire(import.meta.url). Neutral
              // output throws only when a require runs, as for mysql2's optional `cardinal`.
              build: { rolldownOptions: { platform: 'neutral' } },
            };
          },
          transform: {
            filter: {
              id: [
                /\.svelte-kit\/generated\/server\/internal/,
                /\.svelte-kit\/generated\/build\/server\.js/,
              ],
            },
            handler(code, id) {
              return injectSvelteKitBuildHooks(code, id, envModuleFile);
            },
          },
        }
      : undefined;

  // A D1 build keeps Kit's output, so installed packages that import void stay external and
  // load their own void/db. Only the virtual module applies `database.casing`: bundle them when
  // it is set, as the dev server inlines them.
  const svelteKitD1CasingBuildPlugin: Plugin | undefined =
    detected.class === 'b' && dialect === 'sqlite' && getDatabaseCasing(config) !== undefined
      ? {
          name: 'void:sveltekit-d1-casing-build',
          apply: 'build',
          configEnvironment(name) {
            if (name !== 'ssr') {
              return;
            }
            return { resolve: { noExternal: findVoidDependentPackages(root) } };
          },
        }
      : undefined;

  return [
    devTriggerSecretGuardPlugin(),
    // Nuxt runs Vite behind its own server and does not survive a restart that Vite starts.
    ...(detected.name === 'nuxt' ? [] : [configRestartPlugin(root)]),
    createCloudflareBuiltinsExternalPlugin(),
    wranglerCompatPlugin,
    wranglerSyncPlugin,
    localDataWatchPlugin,
    ...(nuxtVite8WebSocketCompatPlugin ? [nuxtVite8WebSocketCompatPlugin] : []),
    ...(astroServerEntryPlugin ? [astroServerEntryPlugin] : []),
    ...(astroPublicEnvPlugin ? [astroPublicEnvPlugin] : []),
    svelteKitHooksInjectPlugin,
    ...(svelteKitWorkerBuildPlugin ? [svelteKitWorkerBuildPlugin] : []),
    ...(svelteKitD1CasingBuildPlugin ? [svelteKitD1CasingBuildPlugin] : []),
    clientStubsPlugin,
    // Also serves the Node built-ins that the driver requires in SvelteKit's workerd build.
    serverRuntimeOptimizerPlugin,
    bindingRuntimePlugin(bindingNames),
    // Framework-agnostic env DX: typegen, client leak guard, and build-time
    // folding all operate on env.ts + the Vite client module graph, so they
    // apply equally to SvelteKit/Nuxt/Analog/Astro. We intentionally omit
    // envPlugin itself — it mutates workerConfig.vars for Void's own CF
    // build, which Class B/C frameworks don't go through.
    envSchemaPlugin(root),
    envClientGuardPlugin(root),
    envClientFoldPlugin(),
    drizzlePlugin(root, false, dialect, {
      d1BindingName: bindingNames?.d1,
      forceVirtualDb: bindingNames?.d1 !== undefined,
      casing: getDatabaseCasing(config),
      localD1DatabaseId: localD1.databaseId,
      localD1PersistRoot: frameworkPersistRoot,
      nitroBundlesServer: detected.name === 'nuxt' || detected.name === 'analog',
    }),
    migrationPlugin(root, dialect, localD1.databaseId, frameworkPersistRoot, {
      enabled: false,
    }),
    devTriggersHintPlugin(root, devTriggerToken),
    frameworkTriggersPlugin(root, { devTriggerToken }),
    ...(detected.name === 'nuxt'
      ? [nitroDevTriggerInjectPlugin(root, { serverDir: 'server' })]
      : []),
    ...(detected.name === 'analog' ? [analogDevTriggerInjectPlugin(root)] : []),
    // Astro runs its server code, the dev cron and queue dispatch included, in workerd.
    ...(detected.name === 'astro'
      ? [createBareVoidRedirectPlugin(), astroDevTriggerInjectPlugin(root)]
      : []),
    implicitDeployGuard,
  ];
}
