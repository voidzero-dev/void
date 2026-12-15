import { readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'pathslash';
import { convertPathToPattern } from 'tinyglobby';
import type { Plugin } from 'vite';
import { ensureWranglerCompat } from './cli/wrangler.ts';
import type { WranglerCompat } from './cli/wrangler.ts';
import { isNodeTarget } from './config.ts';
import type { DatabaseDialect, readConfig } from './config.ts';

const CLOUDFLARE_BUILTIN_IMPORT = /^cloudflare:/;

const SANDBOX_SDK_IMPORT = '@cloudflare/sandbox';

const SANDBOX_SDK_IMPORT_FILTER = /^@cloudflare\/sandbox$/;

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
 * Make Hono's compress() do nothing in workerd. The runtime compresses each response by its
 * Content-Encoding header, so a body that compress() already compressed would be compressed
 * twice, and Cloudflare compresses responses for clients that accept it.
 */
export function createHonoCompressionPlugin(): Plugin {
  const prefix = '\0void:hono-compress:';
  const redirect = {
    name: 'void:hono-compression',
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

/** The parts of Void's runtime that an app loads beyond the routing runtime. */
export type WorkerRuntimeFeatures = {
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
  readFeatures: () => WorkerRuntimeFeatures = () => ({ authContext: false, database: false }),
): Plugin {
  let workerdNodeBuiltins: Promise<Set<string>> | undefined;
  let scanNativeWorker = false;
  let hasExplicitWorkerEntries = false;
  const serverRuntimeOptimizerPlugin: Plugin = {
    name: 'void:server-runtime-optimizer',
    config: {
      order: 'pre',
      handler(config, { command, isPreview }) {
        scanNativeWorker = nativeWorker !== undefined && command === 'serve' && !isPreview;
        if (!scanNativeWorker) {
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
      if (name === DEFAULT_WORKER_ENVIRONMENT_NAME && scanNativeWorker && nativeWorker) {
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
          // `better-auth` keeps OAuth request state on a module-local ref. Prebundling an app
          // import of `better-auth/api` while this excluded package loads `better-auth` from
          // source gives the dev worker two copies, so `getOAuthState()` misses the state the
          // runtime set. A production build already bundles one copy.
          exclude: ['void', 'better-auth'],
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
    // A build bundles void/db's driver, which is CommonJS. The Cloudflare plugin turns its requires
    // of Node built-ins that workerd provides into imports with rolldown's esmExternalRequirePlugin,
    // but rolldown skips that plugin unless the Vite copy running the build made it. pnpm installs
    // Vite once per set of peers, so the app's Vite can differ from the one the Cloudflare plugin
    // imports, and each require then throws in workerd. Serve those built-ins from an import here.
    // A require of any other built-in stays as it is and throws only if it runs.
    resolveId: {
      // Before Vite's resolver, which makes a required built-in external.
      order: 'pre',
      filter: { id: NODE_BUILTIN },
      async handler(id, _importer, options) {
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
