import { AsyncLocalStorage } from 'node:async_hooks';
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import {
  getRootConfigPath,
  getWorkerAssetsDir,
  readBuildOutput,
} from '@cloudflare/build-output-utils';
import { convertToWranglerConfig } from '@cloudflare/config';
import { cloudflare as cloudflareV2 } from '@cloudflare/vite-plugin';
import type { PluginConfig } from '@cloudflare/vite-plugin';
import { dirname, isAbsolute, join, relative, resolve } from 'pathslash';
import type { BuildEnvironment, Plugin } from 'vite';
import { listPublicFiles } from './app-files.ts';
import { assertSeparateOutputDirs } from './cli/build-output-dir.ts';
import type { BuildOutputDirs } from './cli/build-output-dir.ts';
import { isDockerReachable } from './cli/container-image.ts';
import { readGeneratedWranglerConfigFile } from './cli/generated-wrangler-config.ts';
import { cloudflarePointerFiles } from './cloudflare-config.ts';
import { bindLocalAiSearch, localAiSearchEntry, localAiSearchWorker } from './local-ai-search.ts';
import { configuredD1Databases } from './local-d1.ts';
import { voidWarn } from './log.ts';
import { assertAssetSymlinksInside, isPathInside, realPathThroughMissing } from './path-inside.ts';
import {
  addLocalQueueProducers,
  deferContainerImages,
  mergeCloudflareConfig,
  nativeAuxiliaryWorkers,
  removeLocalContainer,
  restoreLocalContainerBindings,
  restoreLocalD1Binding,
  toNativeCloudflareConfig,
  applyLocalD1PreviewIds,
} from './plugin-cloudflare-config.ts';
import type {
  AuxiliaryWorkerConfig,
  LocalQueueProducers,
  WorkerConfig,
} from './plugin-cloudflare-config.ts';
import type { D1PreviewIds } from './plugin-cloudflare-config.ts';
import { D1_PREVIEW_FILE, withLocalPreviewBindings } from './plugin-cloudflare-preview.ts';
import { findViteModule, isVitestServer } from './plugin-dev-config.ts';
import {
  SANDBOX_DEV_UNAVAILABLE_BINDING,
  SANDBOX_DOCKER_UNAVAILABLE_MESSAGE,
} from './runtime/sandbox/dev.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import type { BuiltAppCalls } from './shared/built-app-calls.ts';
import { recordBuiltAppCalls } from './shared/built-app-calls.ts';
import { recordBuiltMiddleware } from './shared/built-middleware.ts';
import type { BuiltMiddleware } from './shared/built-middleware.ts';
import { isPrivateProjectFile } from './shared/cloudflare-asset-ignore.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from './shared/env.ts';
import {
  collectOriginalSources,
  pendingOriginalSourcesDir,
  workerOriginalSourcesPath,
} from './shared/original-sources.ts';
import type { WorkerOriginalSourceMap, WorkerOriginalSources } from './shared/original-sources.ts';
import { workerAssetFiles } from './shared/worker-assets.ts';
import { recordWorkerReadiness } from './shared/worker-readiness.ts';

export type { WorkerConfig, AuxiliaryWorkerConfig } from './plugin-cloudflare-config.ts';

const buildRoot = new AsyncLocalStorage<string>();

/** What Vite reads in the query of a file, which it then answers with a module. */
const VITE_QUERY = /([?&])(?:(?:import|url|raw|inline|no-inline|worker|sharedworker)=?(?:&|$))+/;

/**
 * Vitest runs tests in Node.js, in a Vite server of its own that turns off dependency
 * prebundling. The Cloudflare plugin needs prebundling to start the Worker, so the Worker would
 * fail before any test runs. Leave these plugins out of that server; Void's other plugins still
 * resolve `void/*`, `@schema` and the generated modules for tests.
 */
function skipOnVitestServer(plugins: Array<Plugin>): Array<Plugin> {
  for (const plugin of plugins) {
    const apply = plugin.apply;
    plugin.apply = (config, environment) =>
      !isVitestServer(config) &&
      (typeof apply === 'function'
        ? apply(config, environment)
        : apply === undefined || apply === environment.command);
  }
  return plugins;
}

/**
 * Cloudflare's plugin 2.0 emits Worker source maps only when Workers Observability is on. Void
 * needs them for readable stack traces. Turn them on for each Worker environment the plugin
 * configures, unless the config gives that environment a build.sourcemap value.
 *
 * Cloudflare remaps stacks from a map's sources, names and mappings, not its sourcesContent, which
 * is most of a large map. So the maps leave out the original text, unless the app sets
 * sourcemapExcludeSources itself. The text is kept as the deployment's original sources instead,
 * in `workerOriginalSourcesPath` beside the Worker directory, which a managed deploy stores with
 * the deployment. Rolldown drops the text before plugins see it when sourcemapExcludeSources is
 * on, so the last generateBundle step moves it.
 *
 * The plugin copies the app's top-level value, or its observability default, into each Worker
 * environment, where it would outrank a later top-level build.sourcemap. So drop that copy unless
 * the app set a value for that environment, and fill in `true` from configEnvironment instead.
 * Vite runs that hook after every config hook and after merging top-level build options into each
 * environment, so any config hook's value, top-level or per environment, still wins. The client is
 * not a Worker environment, so public assets get no maps.
 */
function withWorkerSourcemaps(root: string, plugins: Array<Plugin>): Array<Plugin> {
  const plugin = plugins.find((candidate) => candidate.name === 'vite-plugin-cloudflare:config');
  const config = plugin?.config;
  if (!plugin || !config) {
    throw new Error('The Cloudflare plugin no longer exposes its environment configuration hook.');
  }
  let workerEnvironments = new Set<string>();
  const hook = typeof config === 'function' ? config : config.handler;
  const handler: typeof hook = async function (userConfig, environment) {
    const result = await hook.call(this, userConfig, environment);
    workerEnvironments = new Set();
    for (const [name, options] of Object.entries(result?.environments ?? {})) {
      const build = options?.build;
      if (build && 'sourcemap' in build) {
        workerEnvironments.add(name);
        // Keep only a value the app set for this environment. Vite merges the final top-level
        // build.sourcemap into each environment, so a copy of an early top-level value would
        // outrank a later hook's change.
        if (userConfig.environments?.[name]?.build?.sourcemap === undefined) {
          delete build.sourcemap;
        }
      }
    }
    return result;
  };
  plugin.config = typeof config === 'function' ? handler : { ...config, handler };
  return [
    ...plugins,
    {
      name: 'void:worker-sourcemaps',
      configEnvironment(name, options) {
        if (workerEnvironments.has(name) && options.build?.sourcemap === undefined) {
          return { build: { sourcemap: true } };
        }
      },
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const { name, config } = this.environment;
          if (!workerEnvironments.has(name)) {
            return;
          }
          // Read from the resolved config, so a value any plugin set counts as the app's.
          const outputs = [
            config.build.rolldownOptions?.output,
            config.build.rollupOptions?.output,
          ];
          const setByApp = outputs
            .flat()
            .some((output) => output?.sourcemapExcludeSources !== undefined);
          const maps: WorkerOriginalSources['maps'] = {};
          for (const file of Object.values(bundle)) {
            if (file.type !== 'asset' || !file.fileName.endsWith('.map')) {
              continue;
            }
            const text =
              typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source);
            let map: Partial<WorkerOriginalSourceMap> | null;
            try {
              map = JSON.parse(text) as Partial<WorkerOriginalSourceMap> | null;
            } catch {
              // A plugin's own `.map` file that is no source map stays as it is.
              continue;
            }
            if (!Array.isArray(map?.sources) || !Array.isArray(map.sourcesContent)) {
              continue;
            }
            const { sources, sourcesContent, sourceRoot } = map;
            maps[file.fileName] = { sources, sourcesContent, ...(sourceRoot && { sourceRoot }) };
            if (!setByApp) {
              delete map.sourcesContent;
              file.source = JSON.stringify(map);
            }
          }
          // Each environment builds with its own plugin instances, so the Worker's buildApp step
          // reads these files to write the artifact.
          const pending = pendingOriginalSourcesDir(root);
          mkdirSync(pending, { recursive: true });
          const outDir = resolve(config.root, config.build.outDir);
          writeFileAtomic(join(pending, `${name}.json`), JSON.stringify({ outDir, maps }));
        },
      },
    },
  ];
}

export const CLOUDFLARE_OUTPUT_PLUGIN = 'void:cloudflare-build-output';

export type CloudflareOutputApi = {
  /** Where the build puts the Worker and the client files. */
  outputDirs(): BuildOutputDirs;
  /** Works out the file rules again and copies the client output, after a step added files to it. */
  finalizeAssets(): void;
};

/** Keep Void's public configuration and artifact layout while running the v2 plugin. */
export function cloudflare(options: {
  root: string;
  configPath?: string;
  config: (resolved: WorkerConfig) => Partial<WorkerConfig>;
  workerEntry?: { modules: ReadonlyMap<string, 'text' | 'data'> };
  auxiliaryWorkers?: Array<AuxiliaryWorkerConfig>;
  inspectorPort?: PluginConfig['inspectorPort'];
  d1BindingName?: string;
  persistState?: PluginConfig['persistState'];
  remoteBindings?: boolean;
  previewAuthEnabled?: () => boolean;
  viteEnvironment: NonNullable<PluginConfig['viteEnvironment']>;
  localQueueProducers?: LocalQueueProducers;
  /** The Sandbox Durable Object class, when the app uses `void/sandbox`. */
  sandboxClassName?: string;
  /** Which apps the Worker built in this environment lets call it. */
  appCallGate?: (environment: BuildEnvironment | undefined) => BuiltAppCalls | undefined;
  /** The middleware of the Worker built in this environment. */
  builtMiddleware?: (environment: BuildEnvironment | undefined) => BuiltMiddleware | undefined;
  finalizeAssets?: (
    clientDir: string,
    environment: BuildEnvironment | undefined,
    assets: NonNullable<WorkerConfig['assets']>,
    /** The folders that hold a copy of the built Worker. */
    workerDirs: Array<string>,
  ) => void;
}): Array<Plugin> {
  const { root } = options;
  const d1BindingName = options.d1BindingName ?? 'DB';
  let workerConfig: WorkerConfig;
  let native: ReturnType<typeof toNativeCloudflareConfig>;
  let pluginNative: ReturnType<typeof toNativeCloudflareConfig>;
  let localQueueBindings: Array<string> | undefined;
  let localQueueWarnings: Array<string> | undefined;
  let sandboxWarning: string | undefined;
  let usesLocalAiSearch = false;
  const previewIdsByWorker = new Map<string, D1PreviewIds>();
  let serving = false;
  let remoteBindings: boolean | undefined;
  // A build preview turns remote bindings off by default; name the bindings set to `remote: true`.
  async function warnLocalRemoteBindings(directory: string) {
    if (options.remoteBindings !== undefined || remoteBindings !== false) {
      return;
    }
    const { workers } = await readBuildOutput(directory);
    const names = new Set(
      Object.values(workers)
        .flatMap(({ config }) => Object.entries(config.env ?? {}))
        .filter(
          ([, binding]) =>
            'dev' in binding && binding.dev && 'remote' in binding.dev && binding.dev.remote,
        )
        .map(([name]) => name),
    );
    if (names.size) {
      voidWarn(
        `Prerendering uses local data for bindings with \`remote: true\`: ${[...names].join(', ')}. Builds don't connect to deployed resources.`,
      );
    }
  }
  function configureD1(worker: typeof native.worker, settings: WorkerConfig) {
    const ids: D1PreviewIds = [];
    for (const { binding, preview_database_id } of configuredD1Databases(settings, root, {
      allowMissingEnvironment: true,
    })) {
      if (
        typeof binding === 'string' &&
        typeof preview_database_id === 'string' &&
        preview_database_id
      ) {
        ids.push([binding, preview_database_id]);
      }
    }
    if (ids.length) {
      previewIdsByWorker.set(worker.name, ids);
      if (serving) {
        applyLocalD1PreviewIds(worker, ids);
      }
    }
  }
  const outputDirectories = new Map<string, string>();
  const bridge: Plugin = {
    name: 'void:cloudflare-config',
    async buildApp() {
      // Vite awaits Cloudflare's pre-build hook first. Entering its build continuation here
      // keeps prerender previews scoped to this build, even if a later plugin throws.
      buildRoot.enterWith(root);
    },
    async config(_userConfig, environment) {
      serving = environment.command === 'serve';
      const building =
        environment.command === 'build' || (environment.isPreview && buildRoot.getStore() === root);
      remoteBindings = options.remoteBindings ?? (building ? false : undefined);
      previewIdsByWorker.clear();
      localQueueBindings = undefined;
      localQueueWarnings = undefined;
      sandboxWarning = undefined;
      usesLocalAiSearch = false;
      if (environment.isPreview) {
        return;
      }
      let base = (
        options.configPath ? readGeneratedWranglerConfigFile(options.configPath) : {}
      ) as WorkerConfig;
      const raw = base;
      if (process.env.CLOUDFLARE_ENV && base.env) {
        const selected = base.env[process.env.CLOUDFLARE_ENV];
        if (!selected) {
          throw new Error(
            `Cloudflare environment ${process.env.CLOUDFLARE_ENV} is not configured.`,
          );
        }
        const original = base;
        base = convertToWranglerConfig(toNativeCloudflareConfig(base, root, environment.command));
        base.main = selected.main ?? original.main;
        base.migrations = selected.migrations ?? original.migrations;
        if (selected.durable_objects?.code_update_strategy) {
          base.durable_objects = {
            bindings: [],
            ...base.durable_objects,
            code_update_strategy: selected.durable_objects.code_update_strategy,
          };
        }
        base.assets = {
          ...base.assets,
          directory: selected.assets?.directory ?? original.assets?.directory,
        };
      }
      workerConfig = mergeCloudflareConfig(options.config(base), base);
      native = toNativeCloudflareConfig(workerConfig, root, environment.command);
      pluginNative = structuredClone(native);
      configureD1(pluginNative.worker, process.env.CLOUDFLARE_ENV && raw.env ? raw : workerConfig);
      if (environment.command === 'build') {
        deferContainerImages(pluginNative);
      } else if (environment.command === 'serve') {
        restoreLocalContainerBindings(pluginNative.worker);
        if (options.sandboxClassName && !(await isDockerReachable())) {
          // The Cloudflare plugin refuses to start without Docker when it has an image to build.
          // Start without the Sandbox image instead; getSandbox() reports why it is unavailable.
          removeLocalContainer(pluginNative, options.sandboxClassName);
          (pluginNative.worker.env ??= {})[SANDBOX_DEV_UNAVAILABLE_BINDING] = {
            type: 'text',
            value: SANDBOX_DOCKER_UNAVAILABLE_MESSAGE,
          };
          sandboxWarning =
            "Docker isn't running, so sandboxes are unavailable. Start Docker and restart the dev server to use them.";
        }
        usesLocalAiSearch = bindLocalAiSearch((pluginNative.worker.env ??= {}));
        restoreLocalD1Binding(pluginNative.worker, d1BindingName);
        localQueueBindings = addLocalQueueProducers(
          pluginNative.worker,
          options.localQueueProducers,
          (message) => (localQueueWarnings ??= []).push(message),
        );
      }
    },
    configureServer() {
      localQueueWarnings?.forEach(voidWarn);
      if (sandboxWarning) {
        voidWarn(sandboxWarning);
      }
    },
  };
  const directories: Plugin = {
    name: 'void:cloudflare-output-directories',
    enforce: 'post',
    config(userConfig, environment) {
      const environmentNames = [
        options.viteEnvironment.name ?? 'ssr',
        ...(options.viteEnvironment.childEnvironments ?? []),
      ];
      for (const name of [...environmentNames, 'client']) {
        outputDirectories.set(
          name,
          resolve(
            root,
            userConfig.environments?.[name]?.build?.outDir ??
              join(userConfig.build?.outDir ?? 'dist', name),
          ),
        );
      }
      if (environment.command === 'build') {
        assertSeparateOutputDirs(root, outputDirs());
      }
      // Use Vite's publicDir for a standalone Worker's prebuilt assets. A client
      // entry builds its own output and may start without an assets directory.
      const directory = workerConfig?.assets?.directory;
      if (!options.workerEntry || !directory || userConfig.publicDir !== undefined) {
        return;
      }
      const source = resolve(root, directory);
      const clientBuild = userConfig.environments?.client?.build;
      if (
        source === outputDirectories.get('client') ||
        existsSync(join(root, 'index.html')) ||
        clientBuild?.rolldownOptions?.input ||
        clientBuild?.rollupOptions?.input ||
        userConfig.build?.rolldownOptions?.input ||
        userConfig.build?.rollupOptions?.input
      ) {
        return;
      }
      if (environment.command === 'build') {
        // Never publish a previous Worker build or recursively copy client output.
        const input = realPathThroughMissing(source);
        for (const out of [...outputDirectories.values(), join(root, '.cloudflare/output')]) {
          const output = realPathThroughMissing(out);
          if (isPathInside(input, output) || isPathInside(output, input)) {
            throw new Error(
              `cloudflare.assets.directory (${directory}) overlaps build output. Use a separate frontend directory.`,
            );
          }
        }
        if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error(
            `Missing cloudflare.assets.directory: ${directory}. Build your assets first.`,
          );
        }
        assertAssetSymlinksInside(source);
      }
      userConfig.publicDir = source;
    },
    configureServer(server) {
      // This runs after the Cloudflare plugin has sent the browser's requests to the Worker, so it
      // sees the files that the Worker asks for. With a query such as `?import`, or for a script tag,
      // Vite answers for a file that doesn't exist, which a page may have.
      const { base } = server.config;
      server.middlewares.use((req, _res, next) => {
        const { url = '/' } = req;
        if (base !== '/' && url === `${base}index.html`) {
          // The Cloudflare plugin renders it from the original URL, and doesn't know the base.
          req.originalUrl = '/';
        }
        if (!VITE_QUERY.test(url) && req.headers['sec-fetch-dest'] !== 'script') {
          next();
          return;
        }
        void findViteModule(server, url).then((id) => {
          if (id === undefined) {
            delete req.headers['sec-fetch-dest'];
            req.url = url.replace(VITE_QUERY, '$1').replace(/[?&]$/, '');
          }
          next();
        });
      });
    },
  };
  function outputDirs(): BuildOutputDirs {
    const serverDir = outputDirectories.get(options.viteEnvironment.name ?? 'ssr');
    const clientDir = outputDirectories.get('client');
    if (!serverDir || !clientDir) {
      throw new Error('Void requires configured Worker and client output directories.');
    }
    return { serverDir, clientDir };
  }
  let finalizeAssets: (() => void) | undefined;
  const output: Plugin<CloudflareOutputApi> = {
    name: CLOUDFLARE_OUTPUT_PLUGIN,
    enforce: 'post',
    api: { outputDirs, finalizeAssets: () => finalizeAssets?.() },
    writeBundle: {
      order: 'post',
      handler() {
        if (this.environment?.name !== 'client') {
          return;
        }
        // Frameworks such as React Router read the completed client manifest while
        // building their server, before the final Build Output hook runs.
        const source = resolve(root, this.environment.config.build.outDir);
        const destination = outputDirectories.get('client');
        if (destination && source !== destination && existsSync(source)) {
          mkdirSync(destination, { recursive: true });
          cpSync(source, destination, { recursive: true });
        }
      },
    },
    buildApp: {
      order: 'post',
      async handler(builder) {
        if (Object.values(native.worker?.env ?? {}).some((binding) => binding.type === 'assets')) {
          // API-only apps still expose ASSETS. Keep an empty asset service so
          // native preview can resolve that binding even without a client build.
          mkdirSync(getWorkerAssetsDir(root), { recursive: true });
        }
        const built = await readBuildOutput(root);
        if (previewIdsByWorker.size) {
          writeFileAtomic(
            join(dirname(getRootConfigPath(root)), D1_PREVIEW_FILE),
            JSON.stringify([...previewIdsByWorker]),
          );
        }
        const worker = built.workers.default;
        const environment = options.viteEnvironment.name ?? 'ssr';
        const { serverDir: destination, clientDir: client } = outputDirs();
        if (!worker.bundleDir || !worker.config.manifest) {
          throw new Error('Void requires a built Cloudflare Worker.');
        }
        // An API-only Worker can have an intentionally empty ASSETS service.
        if (
          options.workerEntry &&
          workerConfig.assets?.directory &&
          (!worker.assetsDir || workerAssetFiles(worker.assetsDir).next().done)
        ) {
          throw new Error(
            'The built assets directory is empty. Check cloudflare.assets.directory, publicDir and .assetsignore.',
          );
        }
        if (options.workerEntry?.modules.size) {
          for (const [file, type] of options.workerEntry.modules) {
            worker.config.manifest.modules[file] = { type };
          }
          writeFileAtomic(worker.configPath, JSON.stringify(worker.config));
        }
        for (const directory of [destination, client]) {
          // Match Vite's default cleanup for output inside the project. Never erase the
          // project itself, an external directory, or the native output being copied.
          if (
            directory !== root &&
            isPathInside(root, directory) &&
            !isPathInside(directory, worker.bundleDir)
          ) {
            rmSync(directory, { recursive: true, force: true });
          }
        }
        mkdirSync(destination, { recursive: true });
        cpSync(worker.bundleDir, destination, { recursive: true });
        // A build with no original sources (maps off, or sourcemapExcludeSources: true) writes no
        // file, so its deploy doesn't need a platform that keeps one. Remove one an earlier build
        // left beside the Worker directory, which the cleanup above doesn't reach.
        const originalSources = collectOriginalSources(root, worker.bundleDir);
        const originalSourcesPath = workerOriginalSourcesPath(destination);
        if (Object.keys(originalSources.maps).length > 0) {
          writeFileAtomic(originalSourcesPath, JSON.stringify(originalSources));
        } else {
          rmSync(originalSourcesPath, { force: true });
        }
        recordBuiltAppCalls(destination, options.appCallGate?.(builder.environments[environment]));
        const middleware = options.builtMiddleware?.(builder.environments[environment]);
        if (middleware) {
          recordBuiltMiddleware(destination, middleware);
        }
        if (worker.assetsDir) {
          mkdirSync(client, { recursive: true });
          cpSync(worker.assetsDir, client, { recursive: true });
        }
        const config: WorkerConfig = {
          ...workerConfig,
          name: worker.config.name,
          account_id: native.accountId,
          compatibility_date: worker.config.compatibilityDate,
          compatibility_flags: worker.config.compatibilityFlags,
          main: worker.config.manifest.mainModule,
          no_bundle: true,
          rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }],
          ...(process.env.CLOUDFLARE_ENV ? { targetEnvironment: process.env.CLOUDFLARE_ENV } : {}),
          ...(workerConfig.assets || worker.assetsDir
            ? { assets: { ...workerConfig.assets, directory: relative(destination, client) } }
            : {}),
        };
        delete config.env;
        if (config.containers) {
          // The emitted config lives in the Worker output directory, but the input paths
          // are relative to the app root.
          const rebase = (path: string) =>
            isAbsolute(path) ? path : relative(destination, resolve(root, path)) || '.';
          config.containers = config.containers.map((container) => {
            if (!container.images) {
              return container;
            }
            const images = { ...container.images };
            for (const [name, image] of Object.entries(images)) {
              if (image.dockerfile === undefined) {
                continue;
              }
              const local = { ...image, dockerfile: rebase(image.dockerfile) };
              if (image.build_context !== undefined) {
                local.build_context = rebase(image.build_context);
              }
              images[name] = local;
            }
            return { ...container, images };
          });
        }
        const { bundleDir, assetsDir } = worker;
        finalizeAssets = () => {
          if (options.finalizeAssets && config.assets) {
            options.finalizeAssets(client, builder.environments.client, config.assets, [
              destination,
              bundleDir,
            ]);
            // Preview and prebuilt uploads must use the same rules and cache headers.
            if (worker.config.assets) {
              worker.config.assets.runWorkerFirst = config.assets.run_worker_first;
              writeFileAtomic(worker.configPath, JSON.stringify(worker.config));
            }
            if (assetsDir && existsSync(client)) {
              cpSync(client, assetsDir, { recursive: true });
              // No deploy uploads these, and preview uses whatever is in this folder. The Worker has
              // the rules of `_redirects`, which Cloudflare would apply before any page.
              for (const path of listPublicFiles(assetsDir)) {
                if (
                  isPrivateProjectFile(path.slice(1)) ||
                  path === '/_redirects' ||
                  path.endsWith('/.DS_Store')
                ) {
                  rmSync(join(assetsDir, path));
                }
              }
            }
          }
          writeFileAtomic(
            join(destination, 'wrangler.json'),
            `${JSON.stringify(config, null, 2)}\n`,
          );
        };
        finalizeAssets();
        if (native.worker?.entrypoint === join(root, '.void', 'entry.ts')) {
          recordWorkerReadiness(destination, worker.config.manifest.mainModule);
        }
        if ((native.containers?.length ?? 0) > (pluginNative.containers?.length ?? 0)) {
          writeFileAtomic(
            join(dirname(getRootConfigPath(root)), 'void-containers.json'),
            JSON.stringify({ workerDirectory: relative(root, destination) }),
          );
        }
        // Existing framework tooling still locates its built Worker through this pointer.
        const [pointer, previewPointer] = cloudflarePointerFiles(root);
        const pointerDestination =
          existsSync(join(root, 'void.config.ts')) &&
          process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] !== '1'
            ? previewPointer
            : pointer;
        mkdirSync(dirname(pointerDestination), { recursive: true });
        writeFileAtomic(
          pointerDestination,
          JSON.stringify({
            configPath: relative(dirname(pointer), join(destination, 'wrangler.json')),
          }),
        );
        for (const name of options.viteEnvironment.childEnvironments ?? []) {
          const source = builder.environments[name]?.config.build.outDir;
          const target = outputDirectories.get(name);
          if (source && target && existsSync(source)) {
            cpSync(source, target, { recursive: true });
          }
        }
      },
    },
  };
  const configuredAuxiliaryWorkers = nativeAuxiliaryWorkers(
    options.auxiliaryWorkers,
    root,
    () => localQueueBindings,
    {
      configure: configureD1,
      restoreEntryPreviewIds(entryConfig) {
        // Auxiliary callbacks may forward the entry's D1 declaration. Keep
        // both IDs without replacing unrelated bindings' local defaults.
        for (const [name, id] of previewIdsByWorker.get(native.worker.name) ?? []) {
          const entry = entryConfig.d1_databases?.find((db) => db.binding === name);
          const deployed = native.worker.env?.[name];
          if (entry && deployed?.type === 'd1') {
            entry.database_id = deployed.id;
            entry.preview_database_id = id;
          }
        }
      },
    },
  );
  return skipOnVitestServer([
    bridge,
    directories,
    ...withLocalPreviewBindings(
      withWorkerSourcemaps(
        root,
        cloudflareV2({
          inspectorPort: options.inspectorPort,
          persistState: options.persistState,
          get remoteBindings() {
            return remoteBindings;
          },
          viteEnvironment: options.viteEnvironment,
          get auxiliaryWorkers() {
            return usesLocalAiSearch
              ? [
                  ...(configuredAuxiliaryWorkers ?? []),
                  {
                    config: () => ({ ...localAiSearchWorker, entrypoint: localAiSearchEntry() }),
                    devOnly: true,
                  },
                ]
              : configuredAuxiliaryWorkers;
          },
          types: { generate: false },
          config() {
            // Replace the complete parsed configuration, including account settings
            // and Containers, without creating a provider-specific config file.
            return pluginNative;
          },
        }),
      ),
      root,
      d1BindingName,
      () => buildRoot.getStore() !== root && options.previewAuthEnabled?.() === true,
      options.localQueueProducers,
      warnLocalRemoteBindings,
    ),
    output,
  ]);
}
