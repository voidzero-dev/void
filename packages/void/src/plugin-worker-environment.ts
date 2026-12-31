import { existsSync, readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, isAbsolute, join } from 'pathslash';
import { convertPathToPattern } from 'tinyglobby';
import type { DevEnvironment, Plugin } from 'vite';
import { fitsRunWorkerFirstLimits } from './asset-worker-bypass.ts';
import { ensureWranglerCompat } from './cli/wrangler.ts';
import type { WranglerCompat } from './cli/wrangler.ts';
import { isNodeTarget } from './config.ts';
import type { DatabaseDialect, readConfig } from './config.ts';
import { VIRTUAL_DB_ID, VIRTUAL_SCHEMA_DB_ID } from './plugin-drizzle.ts';

const CLOUDFLARE_BUILTIN_IMPORT = /^cloudflare:/;

const SANDBOX_SDK_IMPORT = '@cloudflare/sandbox';

const SANDBOX_SDK_IMPORT_FILTER = /^@cloudflare\/sandbox$/;

const HONO_COMPRESSION_PLUGIN_NAME = 'void:hono-compression';

export const DEFAULT_WORKER_ENVIRONMENT_NAME = 'void_worker';

const DEFAULT_WORKER_OUT_DIR = 'dist/ssr';

export const DEV_ASSET_ROUTING_EXCLUSIONS: Array<string> = [
  '!/@vite/*',
  '!/@id/*',
  '!/@fs/*',
  '!/@react-refresh',
  '!/@svelte/*',
  '!/node_modules/*',
  '!/__uno.css',
];

const PLAIN_PATH_SEGMENT = /^[\w.~-]+$/;

// Extensions of the source modules the browser imports in dev. `.js`, `.css`, `.json` and `.md` are
// left out: an app can answer those as real URLs. `.ts` alone can be a video segment, so each
// extension is paired with a project directory.
const SOURCE_MODULE_EXTENSIONS = ['ts', 'tsx', 'jsx', 'vue', 'svelte'];

/** Whether a header rule can match a source module: `/*` and `/*.ts` can, `/*.html` can't. */
export function coversSourceModules(pattern: string): boolean {
  const extension = /\.(\w+)$/.exec(pattern)?.[1];
  return extension === undefined || SOURCE_MODULE_EXTENSIONS.includes(extension);
}

/**
 * Dev exclusions that let the browser fetch the app's source modules straight from Vite, one per
 * top-level project directory and source extension: `!/src/*.tsx`, `!/pages/*.ts`. A page load
 * fetches each module with its own request, and through the Worker each one runs every app
 * middleware before the Worker hands it to Vite.
 *
 * Every other path still reaches the Worker first. Middleware that answers `/src/protected` or
 * `/docs/guide.md` keeps doing so, and a custom SSR entry never renders a path with an extension.
 * Middleware never guarded the source files themselves: Vite serves them through `/@fs/`, which
 * skips the Worker already.
 *
 * An excluded path never reaches the Worker: a miss in Vite goes to the asset Worker and 404s.
 * So a directory stays on the Worker when the first segment of a path the Worker answers names
 * it, and every directory does when that segment is dynamic. `claims` are those paths: route and
 * page patterns, redirect, rewrite and fallback sources, and header rule patterns, because the
 * Worker sets those headers.
 */
export function resolveDevSourceRoutingExclusions(
  directories: Iterable<string>,
  claims: Iterable<string>,
): Array<string> {
  const claimed = new Set<string>();
  for (const claim of claims) {
    if (!claim.startsWith('/')) {
      return [];
    }
    const segment = claim.slice(1).split('/', 1)[0];
    if (segment === '') {
      continue;
    }
    if (!PLAIN_PATH_SEGMENT.test(segment)) {
      return [];
    }
    claimed.add(segment);
  }
  const exclusions = [...directories]
    .filter(
      (name) =>
        PLAIN_PATH_SEGMENT.test(name) &&
        // Void's own endpoints live under `/__void/`, and dot-directories hold caches.
        !name.startsWith('.') &&
        !name.startsWith('_') &&
        name !== 'node_modules' &&
        !claimed.has(name),
    )
    .sort()
    .flatMap((name) => SOURCE_MODULE_EXTENSIONS.map((extension) => `!/${name}/*.${extension}`));
  // With more rules than Cloudflare accepts, the dev server doesn't start.
  return fitsRunWorkerFirstLimits([...DEV_ASSET_ROUTING_EXCLUSIONS, ...exclusions, '/**'])
    ? exclusions
    : [];
}

function resolveSandboxSdkEntry(): string {
  return fileURLToPath(import.meta.resolve(SANDBOX_SDK_IMPORT));
}

export function createCloudflareBuiltinsExternalPlugin(): Plugin {
  return {
    name: 'void:cloudflare-builtins-external',
    config(_, env) {
      if (env.command !== 'build') {
        return;
      }

      return {
        build: {
          rollupOptions: {
            external: [CLOUDFLARE_BUILTIN_IMPORT],
          },
        },
      };
    },
  };
}

/**
 * Send a bare `void` import in server code to the handler helpers (`defineScheduled`,
 * `defineQueue`, ...), as Void apps and the cron/queue deploy bundles do. The package entry is the
 * Vite plugin: loaded in a worker environment, it pulls Wrangler into the dependency optimizer.
 */
export function createBareVoidRedirectPlugin(): Plugin {
  let handlerFile: string | undefined;
  return {
    name: 'void:bare-void-redirect',
    resolveId: {
      order: 'pre',
      filter: { id: /^void$/ },
      handler() {
        if (this.environment?.config.consumer === 'client') {
          return;
        }
        handlerFile ??= fileURLToPath(import.meta.resolve('#self/handler'));
        return handlerFile;
      },
    },
  };
}

/**
 * Prepare every Worker for `waitUntil()` and `env`, and each one whose entry the app wrote for
 * `beginRequest()`: the main Worker of an app with `cloudflare.main`, and every auxiliary Worker. The
 * entry that Void generates for `generatedEntry` begins requests itself.
 *
 * Cloudflare's plugin starts each Worker at this module, before the app's entry, so it doesn't
 * matter how or when the helpers get into the Worker, such as with a `require()` in a dependency. A
 * request needs `AsyncLocalStorage`. The same plugin lists `node:async_hooks` as a builtin of a Worker
 * that has it, from the final flags and compatibility date.
 */
export function createWorkerRequestSupportPlugin(generatedEntry?: string): Plugin {
  return {
    name: 'void:worker-request-support',
    transform: {
      filter: { id: /^\0virtual:cloudflare\/worker-entry$/ },
      handler(code) {
        const { name, config } = this.environment;
        const support = [import.meta.resolve('#self/runtime/cloudflare-module')];
        if (name !== generatedEntry && config.resolve.builtins.includes('node:async_hooks')) {
          support.push(import.meta.resolve('#self/runtime/request-support'));
        }
        const imports = support.map((url) => `import ${JSON.stringify(fileURLToPath(url))};\n`);
        return { code: imports.join('') + code, map: null };
      },
    },
  };
}

/**
 * Make Hono's compress() do nothing in workerd. The runtime compresses each response by its
 * Content-Encoding header, so a body that compress() already compressed would be compressed
 * twice, and Cloudflare compresses responses for clients that accept it.
 */
export function createHonoCompressionPlugin(): Plugin {
  const prefix = '\0void:hono-compress:';
  const redirect = {
    name: HONO_COMPRESSION_PLUGIN_NAME,
    resolveId: {
      order: 'pre',
      filter: { id: /^hono\/compress$/ },
      async handler(id, importer, options) {
        const original = await this.resolve(id, importer, { ...options, skipSelf: true });
        if (original && !original.external) {
          return prefix + original.id;
        }
      },
    },
    load: {
      filter: { id: /^\0void:hono-compress:/ },
      handler(id) {
        return `
          export * from ${JSON.stringify(id.slice(prefix.length))};
          export const compress = () => (c, next) => next();
        `;
      },
    },
  } satisfies Pick<Plugin, 'name' | 'resolveId' | 'load'>;

  return {
    ...redirect,
    applyToEnvironment(environment) {
      return environment.config.resolve.conditions.includes('workerd');
    },
    configEnvironment(_name, environment) {
      if (environment.resolve?.conditions?.includes('workerd')) {
        // Replace the import while prebundling so CommonJS packages get the same middleware
        // without leaving behind a require() that workerd cannot execute.
        return { optimizeDeps: { rolldownOptions: { plugins: [redirect] } } };
      }
    },
  };
}

/**
 * A protocol import such as `node:fs`, `cloudflare:workers` or `virtual:id`, which no file provides.
 * Two or more characters before the colon, so a Windows path such as `C:/app/x.ts` is not one.
 */
const PROTOCOL_IMPORT = /^[a-z][\w+.-]+:/i;

/**
 * Find the `package.json` of the package a bare import names, looking in each `node_modules` from
 * the importer up, as Node does. Returns `null` when the package is missing, and `undefined` for
 * an import that names a file rather than a package.
 */
function findPackageJson(id: string, importer: string, root: string): string | null | undefined {
  if (id.startsWith('.') || id.startsWith('#') || isAbsolute(id)) {
    return undefined;
  }
  const name = id
    .split('/')
    .slice(0, id.startsWith('@') ? 2 : 1)
    .join('/');
  // A virtual importer such as `\0virtual:void-islands-renderer` resolves from the root.
  let directory = isAbsolute(importer) ? dirname(importer) : root;
  for (;;) {
    const packageJson = join(directory, 'node_modules', name, 'package.json');
    if (existsSync(packageJson)) {
      return packageJson;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return null;
    }
    directory = parent;
  }
}

/**
 * Recover a dev Worker import that did not resolve when its importer was transformed: a package
 * an install removed for a moment, or a file another editor writes after the file importing it.
 *
 * In a server environment, Vite leaves an import it cannot resolve in the transformed code for the
 * runtime to load, and caches that transform. The module runner then caches the failed import as
 * well. Nothing invalidates either once the import resolves, because no watched file changed, so
 * the Worker fails every request until the dev server restarts. Rejecting the import at transform
 * time instead would break an optional `await import('pg')` that only runs when the package is
 * installed, including in Void's own runtime.
 *
 * So each unresolved import is resolved again before the next request reaches the Worker. Once it
 * resolves, its importer is invalidated as if it had been saved. Vite invalidates the modules that
 * import it up to the Worker entry, so the runner evaluates them again for that request.
 *
 * Vite's resolver also caches a failed lookup until its watcher reports a file change, and the
 * watcher ignores `node_modules`. So when a missing package's `package.json` is back on disk, the
 * environment's plugins are told it was created, as the watcher would have done.
 */
export function createUnresolvedImportRecoveryPlugin(): Plugin {
  // Unresolved imports by environment, importer, then specifier. Each environment has its own
  // module graph, such as a framework's RSC and SSR environments, so each checks only its own.
  const unresolved = new Map<string, Map<string, Set<string>>>();
  let recovering: Promise<void> | undefined;

  async function recover(environment: DevEnvironment): Promise<void> {
    const imports = unresolved.get(environment.name);
    if (!imports) {
      return;
    }
    for (const [importer, ids] of imports) {
      const importerModule = environment.moduleGraph.getModuleById(importer);
      if (!importerModule) {
        imports.delete(importer);
        continue;
      }
      for (const id of ids) {
        const packageJson = findPackageJson(id, importer, environment.config.root);
        if (packageJson === null) {
          // A bare import whose package is still missing.
          continue;
        }
        if (packageJson) {
          await environment.pluginContainer.watchChange(packageJson, { event: 'create' });
        }
        if (await environment.pluginContainer.resolveId(id, importer)) {
          ids.delete(id);
          environment.moduleGraph.invalidateModule(importerModule);
        }
      }
      if (ids.size === 0) {
        imports.delete(importer);
      }
    }
    if (imports.size === 0) {
      unresolved.delete(environment.name);
    }
  }

  return {
    name: 'void:unresolved-import-recovery',
    apply: 'serve',
    enforce: 'post',
    applyToEnvironment(environment) {
      return environment.config.resolve.conditions.includes('workerd');
    },
    transform: {
      // Each transform re-records its importer's unresolved imports, so an import that was fixed
      // or deleted since is forgotten.
      order: 'pre',
      handler(_code, id) {
        unresolved.get(this.environment.name)?.delete(id);
      },
    },
    resolveId: {
      // Resolution stops at the first plugin that returns an id, so this runs only for an import
      // that no other resolver found. It records the import and leaves it unresolved.
      order: 'post',
      handler(id, importer, options) {
        const { scan } = options as { scan?: boolean };
        if (
          !importer ||
          scan ||
          this.environment.mode !== 'dev' ||
          id.startsWith('\0') ||
          PROTOCOL_IMPORT.test(id)
        ) {
          return;
        }
        let imports = unresolved.get(this.environment.name);
        if (!imports) {
          imports = new Map();
          unresolved.set(this.environment.name, imports);
        }
        imports.set(importer, (imports.get(importer) ?? new Set()).add(id));
      },
    },
    configureServer: {
      // The Cloudflare plugin's own middleware sends Worker requests to workerd as it is added,
      // so this one is added first.
      order: 'pre',
      handler(server) {
        const { logger } = server.config;
        const environments = Object.values(server.environments).filter((environment) =>
          environment.config.resolve.conditions.includes('workerd'),
        );
        server.middlewares.use((_req, _res, next) => {
          if (unresolved.size === 0) {
            next();
            return;
          }
          recovering ??= Promise.all(environments.map(recover))
            .then(() => undefined)
            .finally(() => {
              recovering = undefined;
            });
          // A failed check must not fail the request, which may be for an asset or the Vite client.
          recovering.then(
            () => next(),
            (error: unknown) => {
              logger.error(`[void] Could not recheck unresolved Worker imports: ${String(error)}`);
              next();
            },
          );
        });
      },
    },
  };
}

export function createDefaultWorkerEnvironmentPlugin(): Plugin {
  return {
    name: 'void:default-worker-environment',
    configureServer: {
      order: 'pre',
      async handler(server) {
        // Cloudflare can resolve Worker imports while Vite is still restoring optimized
        // dependency filenames. Finish loading the cache before the Worker starts or restarts.
        await server.environments[DEFAULT_WORKER_ENVIRONMENT_NAME]?.depsOptimizer?.init();
      },
    },
    config(config) {
      const currentEnvironment = config.environments?.[DEFAULT_WORKER_ENVIRONMENT_NAME];
      return {
        environments: {
          [DEFAULT_WORKER_ENVIRONMENT_NAME]: {
            ...currentEnvironment,
            build: {
              ...currentEnvironment?.build,
              outDir: currentEnvironment?.build?.outDir ?? DEFAULT_WORKER_OUT_DIR,
            },
          },
        },
      };
    },
  };
}

export function createWorkerEnvironmentSanitizerPlugin(
  environmentNames: ReadonlyArray<string>,
): Plugin {
  const names = new Set(environmentNames);
  return {
    name: 'void:worker-environment-sanitizer',
    enforce: 'pre',
    configResolved(config) {
      for (const name of names) {
        const resolve = config.environments[name]?.resolve;
        if (resolve && 'external' in resolve) {
          // Test runners may seed Node externals into every Vite environment.
          // Cloudflare Worker environments cannot externalize dependencies, but
          // Cloudflare's validator expects the normalized array shape to remain.
          resolve.external = [];
        }
      }
    },
  };
}

export function createSandboxSdkResolvePlugin(): Plugin {
  let resolved: string | undefined;

  return {
    name: 'void:sandbox-sdk-resolve',
    enforce: 'pre',
    resolveId: {
      filter: { id: SANDBOX_SDK_IMPORT_FILTER },
      handler(id) {
        if (id !== SANDBOX_SDK_IMPORT) {
          return;
        }
        resolved ??= resolveSandboxSdkEntry();
        return resolved;
      },
    },
  };
}

export function createWranglerCompatPersistPlugin(
  root: string,
  config: ReturnType<typeof readConfig>,
): Plugin {
  let persisted = false;
  const persist = () => {
    if (persisted || isNodeTarget(config.target)) {
      return;
    }
    persisted = true;
    ensureWranglerCompat(root, config);
  };

  return {
    name: 'void:wrangler-compat-persist',
    buildStart() {
      persist();
    },
    configureServer() {
      persist();
    },
  };
}

// void/db leaves its driver import to drizzle, so these nested prebundles serve it.
const DATABASE_DRIVER_DEPS: Record<DatabaseDialect, Array<string>> = {
  sqlite: [],
  postgresql: ['void > pg'],
  mysql: ['void > mysql2'],
};

// The generated entry loads Void's routing runtime, which imports these for itself and for the
// generated routes.
const ROUTING_RUNTIME_DEPS = [
  'void > devalue',
  'void > hono',
  'void > hono/route',
  'void > hono/utils/url',
];

// Void's request auth context, which void/auth, void/live and WebSocket routes load, and the
// token verification that void/auth/cloudflare-access adds to it.
const AUTH_CONTEXT_DEPS = ['void > hono/http-exception', 'void > jose'];

// void/schema-* re-exports the dialect's Drizzle schema builders. App schemas and the generated
// auth schema import it. void/schema-d1's sqliteTrigger also brands triggers with
// drizzle-orm/entity.
const DATABASE_SCHEMA_DEPS: Record<DatabaseDialect, Array<string>> = {
  sqlite: ['void > drizzle-orm/sqlite-core', 'void > drizzle-orm/entity'],
  postgresql: ['void > drizzle-orm/pg-core'],
  mysql: ['void > drizzle-orm/mysql-core'],
};

const D1_CLIENT_DEPS = ['void > drizzle-orm', 'void > drizzle-orm/d1'];

// Optimizing the Drizzle validator keeps its optional Zod peer off the first request's source path.
function canPrebundleDrizzleZod(): boolean {
  try {
    import.meta.resolve('zod');
    return true;
  } catch {
    return false;
  }
}

// Void's auth runtime and the generated `.void/better-auth-db.ts`.
const AUTH_DEPS = [
  'void > better-auth',
  'void > better-auth/api',
  'void > better-auth/adapters/drizzle',
  'void > better-auth/cookies',
  'void > better-auth/db',
  // This entry shares OAuth state with better-auth/api. A package-relative include keeps
  // filesystem paths with glob characters out of Vite's include list.
  'void > better-auth > ./dist/api/state/oauth.mjs',
];

const BETTER_AUTH_IMPORT = /^better-auth(?:$|\/)/;
const BETTER_AUTH_FILE = /[\\/]node_modules[\\/]better-auth[\\/]/i;
const DRIZZLE_FILE = /[\\/]node_modules[\\/]drizzle-orm[\\/]/i;

/** The parts of Void's runtime that an app loads beyond the routing runtime. */
export type WorkerRuntimeFeatures = {
  /** Void-managed Better Auth. */
  auth: boolean;
  /** Auth, void/live or a WebSocket route. */
  authContext: boolean;
  database: boolean;
};

const NODE_BUILTIN = new RegExp(`^(?:node:)?(?:${builtinModules.join('|')})$`);
const NODE_BUILTIN_REQUIRE_PREFIX = '\0void:node-require:';

/**
 * The Node built-ins that workerd provides for the given compatibility settings, from the preset
 * the Cloudflare plugin builds Workers with (a dependency of `@cloudflare/vite-plugin`). Before
 * 2025-09-15 the preset fills in parts of `node:process` instead of listing it, but workerd
 * provides that module at every date.
 */
async function readWorkerdNodeBuiltins(compat: WranglerCompat): Promise<Set<string>> {
  const vitePlugin = fileURLToPath(import.meta.resolve('@cloudflare/vite-plugin'));
  const manifestPath = createRequire(vitePlugin).resolve('@cloudflare/unenv-preset/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    exports: { '.': { import: string } };
  };
  const { getCloudflarePreset } = (await import(
    pathToFileURL(join(dirname(manifestPath), manifest.exports['.'].import)).href
  )) as {
    getCloudflarePreset(
      this: void,
      compat: { compatibilityDate: string; compatibilityFlags: Array<string> },
    ): {
      external: Array<string>;
    };
  };
  const { external } = getCloudflarePreset({
    compatibilityDate: compat.compatibilityDate,
    compatibilityFlags: compat.compatibilityFlags ?? [],
  });
  return new Set([...external.map((name) => name.replace(/^node:/, '')), 'process']);
}

export function createServerRuntimeOptimizerPlugin(
  dialect: DatabaseDialect,
  readCompat: () => WranglerCompat,
  ssrEntry: string | null = null,
  nativeWorker?: { root: string; scan: () => Promise<Array<string>> },
  readFeatures: () => WorkerRuntimeFeatures = () => ({
    auth: false,
    authContext: false,
    database: false,
  }),
): Plugin {
  let workerdNodeBuiltins: Promise<Set<string>> | undefined;
  let isDev = false;
  let hasExplicitWorkerEntries = false;
  const serverRuntimeOptimizerPlugin: Plugin = {
    name: 'void:server-runtime-optimizer',
    config: {
      order: 'pre',
      handler(config, { command, isPreview }) {
        isDev = command === 'serve' && !isPreview;
        if (!isDev || !nativeWorker) {
          return;
        }
        const optimizer = config.environments?.[DEFAULT_WORKER_ENVIRONMENT_NAME]?.optimizeDeps;
        hasExplicitWorkerEntries = optimizer?.entries !== undefined;
        if (typeof optimizer?.entries === 'string') {
          // Cloudflare's scalar default would replace another scalar in the config merge.
          optimizer.entries = [optimizer.entries];
        }
      },
    },
    async configEnvironment(name, environment) {
      if (name === 'client') {
        return;
      }
      // The Cloudflare plugin gives every environment it runs in workerd these conditions from
      // its config hook, which runs before any configEnvironment hook. That covers Void's own
      // worker, class A frameworks and adapters such as @astrojs/cloudflare. Node runtimes load
      // CommonJS themselves, and an include there turns on SSR prebundling nobody asked for.
      if (!environment.resolve?.conditions?.includes('workerd')) {
        return { optimizeDeps: { exclude: ['void'] } };
      }
      const entries = ssrEntry ? [ssrEntry] : [];
      if (name === DEFAULT_WORKER_ENVIRONMENT_NAME && isDev && nativeWorker) {
        const optimizer = (environment.optimizeDeps ??= {});
        const generatedEntry = join(nativeWorker.root, '.void/entry.ts');
        const configured = optimizer.entries ?? generatedEntry;
        optimizer.entries = (Array.isArray(configured) ? configured : [configured]).map((entry) =>
          entry === generatedEntry ? convertPathToPattern(entry) : entry,
        );
        if (!hasExplicitWorkerEntries) {
          entries.push(...(await nativeWorker.scan()));
        }
      }
      const features = readFeatures();
      return {
        optimizeDeps: {
          exclude:
            isDev && name === DEFAULT_WORKER_ENVIRONMENT_NAME ? ['void'] : ['void', 'better-auth'],
          // The Worker reaches the SSR entry through generated modules, which the dependency
          // scan cannot follow. Unscanned, the entry's dependencies are found during the first
          // request, and the Worker reloads once they are prebundled.
          ...(entries.length > 0 ? { entries: entries.map(convertPathToPattern) } : {}),
          // Excluding void also skips converting its CommonJS dependencies, which workerd cannot
          // evaluate: an installed void/email fails with "exports is not defined".
          //
          // The Worker reaches Void's runtime through generated modules and this excluded
          // package, so the scan never sees the runtime's own imports. Naming them here
          // prebundles them before the Worker starts. Each one found during a request instead
          // reloads the Worker.
          include: [
            'void > email-validator',
            ...ROUTING_RUNTIME_DEPS,
            ...(features.authContext ? AUTH_CONTEXT_DEPS : []),
            ...DATABASE_DRIVER_DEPS[dialect],
            ...(features.database ? DATABASE_SCHEMA_DEPS[dialect] : []),
          ],
        },
      };
    },
    applyToEnvironment({ name, config }) {
      if (
        !isDev ||
        name !== DEFAULT_WORKER_ENVIRONMENT_NAME ||
        config.consumer === 'client' ||
        !config.resolve.conditions.includes('workerd')
      ) {
        return true;
      }
      // Vite creates the optimizer after applying environment plugins, so this reads the final exclusions.
      const features = readFeatures();
      const optimizer = config.optimizeDeps;
      const { external, plugins } = optimizer.rolldownOptions ?? {};
      const hasCustomOptimizer =
        (Array.isArray(external) ? external.length > 0 : external !== undefined) ||
        [plugins]
          .flat()
          .some(
            (plugin) =>
              plugin &&
              !(
                'name' in plugin &&
                (plugin.name === 'builtin:esm-external-require' ||
                  plugin.name === HONO_COMPRESSION_PLUGIN_NAME)
              ),
          );
      const includes = (optimizer.include ??= []);
      if (
        features.database &&
        dialect === 'sqlite' &&
        !hasCustomOptimizer &&
        !optimizer.exclude?.some((id) => id === 'drizzle-orm' || id.startsWith('drizzle-orm/'))
      ) {
        includes.push(...D1_CLIENT_DEPS);
      }
      // Void and app imports share Better Auth's module-local OAuth state. Optimized chunks
      // resolve external imports from Vite's cache directory. The source fallback resolves
      // them from Better Auth's installation.
      if (
        !features.auth ||
        optimizer.noDiscovery ||
        config.resolve.preserveSymlinks ||
        hasCustomOptimizer ||
        optimizer.exclude?.some(
          (id) =>
            id !== 'void' &&
            !id.startsWith('void/') &&
            !id.startsWith('@void/') &&
            !NODE_BUILTIN.test(id) &&
            // Cloudflare also excludes Node's legacy stream internals.
            !/^_stream_(?:duplex|passthrough|readable|transform|wrap|writable)$/.test(id) &&
            !PROTOCOL_IMPORT.test(id),
        )
      ) {
        (optimizer.exclude ??= []).push('better-auth');
        return true;
      }
      includes.push(...AUTH_DEPS);
      if (canPrebundleDrizzleZod()) {
        includes.push('void > drizzle-zod');
      }
      return true;
    },
    // A build bundles void/db's driver, which is CommonJS. The Cloudflare plugin turns its requires
    // of Node built-ins that workerd provides into imports with rolldown's esmExternalRequirePlugin,
    // but rolldown skips that plugin unless the Vite copy running the build made it. pnpm installs
    // Vite once per set of peers, so the app's Vite can differ from the one the Cloudflare plugin
    // imports, and each require then throws in workerd. Serve those built-ins from an import here.
    // A require of any other built-in stays as it is and throws only if it runs.
    resolveId: {
      // Before Vite's resolver, which makes a required built-in external and serves file imports
      // from source.
      order: 'pre',
      filter: { id: [NODE_BUILTIN, BETTER_AUTH_IMPORT, BETTER_AUTH_FILE, DRIZZLE_FILE] },
      async handler(id, importer, options) {
        if (!NODE_BUILTIN.test(id)) {
          if (
            this.environment?.mode !== 'dev' ||
            this.environment.name !== DEFAULT_WORKER_ENVIRONMENT_NAME ||
            this.environment.config.consumer === 'client' ||
            !this.environment.config.resolve.conditions.includes('workerd') ||
            (options as { scan?: boolean }).scan
          ) {
            return;
          }
          const optimizer = this.environment.depsOptimizer;
          if (!optimizer || id.includes('?')) {
            return;
          }
          const bareAuth = BETTER_AUTH_IMPORT.test(id);
          const useAuthPrebundle =
            (bareAuth || BETTER_AUTH_FILE.test(id)) &&
            optimizer.options.include?.includes('void > better-auth') &&
            !optimizer.options.exclude?.includes('better-auth');
          const generatedD1Import =
            dialect === 'sqlite' &&
            (importer === VIRTUAL_DB_ID || importer === VIRTUAL_SCHEMA_DB_ID) &&
            DRIZZLE_FILE.test(id) &&
            optimizer.options.include?.includes('void > drizzle-orm');
          if (!useAuthPrebundle && !generatedD1Import) {
            return;
          }
          // A bare optimizer key can belong to a nested installation. The importer identifies
          // which source file to use.
          const scanOptions = { ...options, scan: true };
          const resolved = bareAuth
            ? await this.environment.pluginContainer.resolveId(id, importer, scanOptions)
            : await this.resolve(id, importer, { ...options, skipSelf: true });
          if (!resolved || resolved.external) {
            return resolved;
          }
          await optimizer.scanProcessing;
          const source = resolved.id.replace(/\?v=[a-f0-9]+$/, '');
          const deps = optimizer.metadata.depInfoList;
          const dep = deps.find(({ src }) => src === source);
          if (dep) {
            return optimizer.getOptimizedDepId(dep);
          }
          if (!bareAuth) {
            return resolved;
          }
          // Vite discovers new bare imports. An occupied key resolves through its importer's source file.
          if (deps.some((entry) => entry.id === id)) {
            return (
              (await this.resolve(resolved.id, importer, { ...options, skipSelf: true })) ??
              resolved
            );
          }
          return;
        }
        if (
          dialect === 'sqlite' ||
          options.kind !== 'require-call' ||
          this.environment?.mode !== 'build' ||
          !this.environment.config.resolve.conditions.includes('workerd')
        ) {
          return;
        }
        const name = id.replace(/^node:/, '');
        workerdNodeBuiltins ??= readWorkerdNodeBuiltins(readCompat());
        if (!(await workerdNodeBuiltins).has(name)) {
          return;
        }
        return `${NODE_BUILTIN_REQUIRE_PREFIX}${name}`;
      },
    },
    load: {
      // \0 prefix is Vite's virtual module convention
      filter: { id: /^\0void:node-require:/ },
      handler(id) {
        // A built-in's default export is its CommonJS exports, and `require` returns an ES
        // module's "module.exports" export.
        const name = id.slice(NODE_BUILTIN_REQUIRE_PREFIX.length);
        return `import builtin from "node:${name}";\nexport { builtin as "module.exports" };\n`;
      },
    },
  };

  return serverRuntimeOptimizerPlugin;
}
