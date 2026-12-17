import { resolve as resolveWindowsPath } from 'node:path/win32';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'pathslash';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';
import { bundleWorkerSqlDriver } from './cli/wrapper.ts';
import { getDatabaseDialect, readConfig } from './config.ts';
import { voidDbBundlerPlugin } from './plugin-drizzle.ts';

const envModuleFile = fileURLToPath(import.meta.resolve('#self/_env'));
// The package's built modules, where the env runtime and its AsyncLocalStorage live.
const packageDistDir = `${normalizePath(dirname(dirname(envModuleFile)))}/`;
const REQUEST_SCOPE_PLUGIN = '#void/nitro-request-scope';

/** The parts of a Nitro instance that the module uses. */
type NitroInstance = {
  options: {
    dev: boolean;
    rootDir: string;
    buildDir: string;
    exportConditions?: Array<string> | undefined;
    plugins: Array<string>;
    virtual: Record<string, string | (() => string | Promise<string>)>;
    rollupConfig?: { plugins?: unknown } | undefined;
    buildPlugins?: Array<unknown> | undefined;
    noExternals?: boolean | Array<string | RegExp> | undefined;
    cloudflare?:
      | {
          nodeCompat?: boolean | undefined;
          wrangler?: { compatibility_flags?: Array<string> | undefined } | undefined;
        }
      | undefined;
    devServer?: { runner?: string | undefined } | undefined;
  };
};

const NODEJS_COMPAT_FLAGS = new Set(['nodejs_compat', 'nodejs_compat_v2']);

/**
 * `path` as Nitro's Rollup names its modules: with backslashes on Windows, as its node-resolve
 * plugin returns them. That plugin looks up an absolute import, such as the `global` polyfill
 * Nitro adds to pg, by walking up from the importer to a package.json. From a module named with
 * forward slashes there, the walk does not stop at the drive root, so it never ends when no
 * package.json is above the module.
 */
function nitroModuleId(path: string): string {
  return process.platform === 'win32' ? resolveWindowsPath(path) : path;
}

/**
 * A Nitro runtime plugin that runs each request as one request, as the Class A wrapper does, so
 * request-scoped state works and void/db keeps one PostgreSQL or MySQL client per request instead
 * of one per query.
 */
function requestScopePluginSource(): string {
  return `import { getRuntimeEnv, withFrameworkRequest } from ${JSON.stringify(envModuleFile)};

// The request's own waitUntil, which Nitro's Cloudflare entry keeps alive with the Worker's ctx.
// Node servers may have none; their process keeps the work running.
const waitUntilHost = (value) => (typeof value?.waitUntil === "function" ? value : undefined);

export default function voidRequestScope(nitroApp) {
  // Nitro's Cloudflare entry and dev plugins keep the env here; a dev plugin may first set a
  // promise of it.
  if (nitroApp.h3App) {
    const handler = nitroApp.h3App.handler;
    // Nitro 2 passes its fetch context, waitUntil included, on the Node request shim.
    nitroApp.h3App.handler = async (event) =>
      withFrameworkRequest(
        await globalThis.__env__,
        () => handler.call(nitroApp.h3App, event),
        waitUntilHost(event?.node?.req?.__unenv__),
      );
  } else {
    // Nitro 3 exposes fetch directly instead of the H3 v1 handler, and srvx puts waitUntil on
    // the request.
    const fetch = nitroApp.fetch;
    nitroApp.fetch = async (...args) =>
      withFrameworkRequest(
        (await globalThis.__env__) ?? getRuntimeEnv(),
        () => fetch.apply(nitroApp, args),
        waitUntilHost(args[0]),
      );
  }
}
`;
}

/**
 * Keep Void's `node:async_hooks` imports for workerd's own module. With its `cloudflare.nodeCompat`
 * option off, Nitro bundles a stub whose AsyncLocalStorage loses the request scope at the first
 * await.
 */
const nativeAsyncHooksPlugin: Plugin = {
  name: 'void:nitro-async-hooks',
  resolveId(id, importer) {
    if (
      id === 'node:async_hooks' &&
      importer !== undefined &&
      normalizePath(importer).startsWith(packageDistDir)
    ) {
      return { id, external: true };
    }
    return null;
  },
};

// Nitro uses workerd's own Node modules instead of its stubs only when it finds nodejs_compat
// in a Wrangler config, and Void's Cloudflare config is not one it reads. Deploys add the flag
// for PostgreSQL and MySQL, whose drivers need it. Otherwise the Worker gets the Cloudflare
// config's flags, or in a managed deploy `worker.compatibility_flags` when those are set: a
// Worker built for native modules does not start without the flag.
const nodeCompat = (flags: Array<string> | undefined) =>
  flags?.some((flag) => NODEJS_COMPAT_FLAGS.has(flag)) === true;

/**
 * Nitro module for apps whose server routes Nitro bundles (Nuxt and Analog). Nitro's bundler
 * does not run Vite plugins, so without this module `void/db` in a server route, page server
 * load or cron job is the package's D1 client without the app's schema. Register it in the
 * Nitro config: `modules: ['void/nitro']`.
 */
const voidNitroModule = {
  name: 'void',
  setup(nitro: NitroInstance): void {
    const { options } = nitro;
    const config = readConfig(options.rootDir);
    const dialect = getDatabaseDialect(config);
    // Nitro 2 develops in Node; Nitro 3's Cloudflare dev runner uses workerd too.
    const miniflareDev = options.dev && options.devServer?.runner === 'miniflare';
    const workerd =
      miniflareDev || (!options.dev && options.exportConditions?.includes('workerd') === true);
    const plugins: Array<Plugin> = [
      voidDbBundlerPlugin(options.rootDir, {
        config,
        ...(workerd && {
          sqlDriver: async (sqlDialect, entry) =>
            nitroModuleId(
              await bundleWorkerSqlDriver(sqlDialect, entry, join(options.buildDir, 'void')),
            ),
        }),
      }),
    ];
    const cloudflareFlags = config.cloudflare?.compatibility_flags;
    if (miniflareDev) {
      // Nitro's dev runner selects the installed workerd's latest date. Its eval-based
      // wrapper still needs the legacy registry: https://github.com/unjs/env-runner/pull/114.
      // This inline overlay is merged with the app's Wrangler file by env-runner.
      options.cloudflare ??= {};
      const flags = options.cloudflare.wrangler?.compatibility_flags ?? [];
      if (
        !flags.some((flag) => flag === 'new_module_registry' || flag === 'legacy_module_registry')
      ) {
        options.cloudflare.wrangler = {
          ...options.cloudflare.wrangler,
          compatibility_flags: [...flags, 'legacy_module_registry'],
        };
      }
    }
    if (
      workerd &&
      (dialect !== 'sqlite' ||
        (nodeCompat(cloudflareFlags) &&
          nodeCompat(config.worker?.compatibility_flags ?? cloudflareFlags)))
    ) {
      options.cloudflare ??= {};
      options.cloudflare.nodeCompat ??= true;
    }
    // Each request runs as one request, so request-scoped state works and void/db keeps one
    // PostgreSQL or MySQL client per request. D1 reads stay on the primary.
    options.virtual[REQUEST_SCOPE_PLUGIN] = requestScopePluginSource();
    options.plugins.push(REQUEST_SCOPE_PLUGIN);
    if (workerd) {
      plugins.push(nativeAsyncHooksPlugin);
    }
    // Deploys give every Worker nodejs_als, which workerd's own `node:async_hooks` needs when
    // nodejs_compat is off. The dev runner reads only this overlay and the app's Wrangler file.
    const devFlags = options.cloudflare?.wrangler?.compatibility_flags ?? [];
    if (
      miniflareDev &&
      options.cloudflare?.nodeCompat !== true &&
      !nodeCompat(devFlags) &&
      !devFlags.includes('nodejs_als')
    ) {
      options.cloudflare ??= {};
      options.cloudflare.wrangler = {
        ...options.cloudflare.wrangler,
        compatibility_flags: [...devFlags, 'nodejs_als'],
      };
    }
    if (options.buildPlugins) {
      if (workerd && options.noExternals !== true) {
        // Nitro's development preset externalizes dependencies for Node by default.
        // These modules must be bundled so the SQL driver hooks run for workerd.
        options.noExternals = [
          ...(Array.isArray(options.noExternals) ? options.noExternals : []),
          'drizzle-orm',
          packageDistDir,
        ];
      }
      // Nitro 3 uses these hooks for both bundled and unbundled development.
      options.buildPlugins.unshift(...plugins.map((plugin) => ({ ...plugin, enforce: 'pre' })));
      return;
    }
    const rollupConfig = (options.rollupConfig ??= {});
    const existing = rollupConfig.plugins;
    // Nitro adds its own resolvers after these, so `void/db` never reaches them.
    rollupConfig.plugins = [
      ...plugins,
      ...(Array.isArray(existing) ? (existing as Array<unknown>) : existing ? [existing] : []),
    ];
  },
};

export default voidNitroModule;
