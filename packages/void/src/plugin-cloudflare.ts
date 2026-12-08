import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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
import { readGeneratedWranglerConfigFile } from './cli/generated-wrangler-config.ts';
import { voidWarn } from './log.ts';
import {
  VOID_BROWSER_PROXY_VIRTUAL_ID,
  VOID_BROWSER_PROXY_WORKER_NAME,
  applyDevVoidBrowserProxy,
  buildVoidBrowserProxyVars,
  createVoidBrowserProxyVirtualPlugin,
} from './plugin-browser-proxy.ts';
import type {
  CloudflareBrowserRemoteOptions,
  VoidDevBrowserCredentials,
} from './plugin-browser-proxy.ts';
import {
  addLocalQueueProducers,
  mergeCloudflareConfig,
  nativeAuxiliaryWorkers,
  restoreLocalContainerBindings,
  toNativeCloudflareConfig,
} from './plugin-cloudflare-config.ts';
import type {
  AuxiliaryWorkerConfig,
  LocalQueueProducers,
  WorkerConfig,
} from './plugin-cloudflare-config.ts';
import { withLocalPreviewBindings } from './plugin-cloudflare-preview.ts';
import { isVitestServer } from './plugin-dev-config.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from './shared/browser-compat.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from './shared/env.ts';

export type { WorkerConfig, AuxiliaryWorkerConfig } from './plugin-cloudflare-config.ts';

function isInside(directory: string, path: string): boolean {
  const child = relative(directory, path);
  return child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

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

/** Keep Void's public configuration and artifact layout while running the v2 plugin. */
export function cloudflare(options: {
  configPath?: string;
  config: (resolved: WorkerConfig) => Partial<WorkerConfig>;
  auxiliaryWorkers?: Array<AuxiliaryWorkerConfig>;
  inspectorPort?: PluginConfig['inspectorPort'];
  persistState?: PluginConfig['persistState'];
  viteEnvironment: NonNullable<PluginConfig['viteEnvironment']>;
  localQueueProducers?: LocalQueueProducers;
  browserRemote?: CloudflareBrowserRemoteOptions;
  finalizeAssets?: (clientDir: string, environment: BuildEnvironment | undefined) => void;
}): Array<Plugin> {
  const root = process.cwd();
  let workerConfig: WorkerConfig;
  let native: ReturnType<typeof toNativeCloudflareConfig>;
  let pluginNative: ReturnType<typeof toNativeCloudflareConfig>;
  let localQueueBindings: Array<string> | undefined;
  let localQueueWarnings: Array<string> | undefined;
  let devBrowserProxyCreds: VoidDevBrowserCredentials | undefined;
  const outputDirectories = new Map<string, string>();
  const bridge: Plugin = {
    name: 'void:cloudflare-config',
    config(userConfig, environment) {
      localQueueBindings = undefined;
      localQueueWarnings = undefined;
      devBrowserProxyCreds = undefined;
      if (environment.isPreview) {
        return;
      }
      let base = (
        options.configPath ? readGeneratedWranglerConfigFile(options.configPath) : {}
      ) as WorkerConfig;
      if (process.env.CLOUDFLARE_ENV && base.env) {
        const selected = base.env[process.env.CLOUDFLARE_ENV];
        if (!selected) {
          throw new Error(
            `Cloudflare environment ${process.env.CLOUDFLARE_ENV} is not configured.`,
          );
        }
        const original = base;
        base = convertToWranglerConfig(toNativeCloudflareConfig(base, root));
        base.main = selected.main ?? original.main;
        base.migrations = selected.migrations ?? original.migrations;
        base.assets = {
          ...base.assets,
          directory: selected.assets?.directory ?? original.assets?.directory,
        };
      }
      workerConfig = mergeCloudflareConfig(options.config(base), base);
      native = toNativeCloudflareConfig(workerConfig, root);
      pluginNative = structuredClone(native);
      if (environment.command === 'build' && (native.containers?.length ?? 0) > 0) {
        // Void builds images during deployment preparation. Managed builds consume
        // the Worker bundle and must not acquire a local Docker prerequisite.
        pluginNative.containers = [];
        for (const declaration of Object.values(pluginNative.worker?.exports ?? {})) {
          if ('container' in declaration) {
            delete declaration.container;
          }
        }
      } else if (environment.command === 'serve') {
        restoreLocalContainerBindings(pluginNative.worker);
        localQueueBindings = addLocalQueueProducers(
          pluginNative.worker,
          options.localQueueProducers,
          (message) => (localQueueWarnings ??= []).push(message),
        );
        if (options.browserRemote?.enableVoidDevBrowserProxy) {
          const projectRoot = userConfig.root ? resolve(userConfig.root) : root;
          devBrowserProxyCreds = applyDevVoidBrowserProxy(
            pluginNative.worker,
            projectRoot,
            options.browserRemote.readVoidCredentials,
          );
        }
      }
    },
    configureServer() {
      localQueueWarnings?.forEach(voidWarn);
    },
  };
  const directories: Plugin = {
    name: 'void:cloudflare-output-directories',
    enforce: 'post',
    config(userConfig) {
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
    },
  };
  const output: Plugin = {
    name: 'void:cloudflare-build-output',
    enforce: 'post',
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
        const worker = built.workers.default;
        const environment = options.viteEnvironment.name ?? 'ssr';
        const destination = outputDirectories.get(environment);
        const client = outputDirectories.get('client');
        if (!destination || !client) {
          throw new Error('Void requires configured Worker and client output directories.');
        }
        if (!worker.bundleDir || !worker.config.manifest) {
          throw new Error('Void requires a built Cloudflare Worker.');
        }
        for (const directory of [destination, client]) {
          // Match Vite's default cleanup for output inside the project. Never erase the
          // project itself, an external directory, or the native output being copied.
          if (
            directory !== root &&
            isInside(root, directory) &&
            !isInside(directory, worker.bundleDir)
          ) {
            rmSync(directory, { recursive: true, force: true });
          }
        }
        mkdirSync(destination, { recursive: true });
        cpSync(worker.bundleDir, destination, { recursive: true });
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
        writeFileAtomic(join(destination, 'wrangler.json'), `${JSON.stringify(config, null, 2)}\n`);
        if (options.finalizeAssets) {
          options.finalizeAssets(client, builder.environments.client);
          const finalized = JSON.parse(
            readFileSync(join(destination, 'wrangler.json'), 'utf8'),
          ) as WorkerConfig;
          // Preview and prebuilt uploads must use the same asset routing and cache
          // headers as the validated dist output, including free static requests.
          if (worker.config.assets && finalized.assets) {
            worker.config.assets.runWorkerFirst = finalized.assets.run_worker_first;
            writeFileAtomic(worker.configPath, JSON.stringify(worker.config));
          }
          if (worker.assetsDir && existsSync(client)) {
            cpSync(client, worker.assetsDir, { recursive: true });
          }
        }
        if ((native.containers?.length ?? 0) > 0) {
          writeFileAtomic(
            join(dirname(getRootConfigPath(root)), 'void-containers.json'),
            JSON.stringify({ workerDirectory: relative(root, destination) }),
          );
        }
        // Existing framework tooling still locates its built Worker through this pointer.
        const pointer = join(root, '.wrangler/deploy/config.json');
        const pointerDestination =
          existsSync(join(root, 'void.config.ts')) &&
          process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] !== '1'
            ? join(root, '.void/preview-deploy-config.json')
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
  const auxiliaryWorkers: Array<AuxiliaryWorkerConfig> | undefined = options.browserRemote
    ?.enableVoidDevBrowserProxy
    ? [
        ...(options.auxiliaryWorkers ?? []),
        {
          devOnly: true,
          config(_config, { entryWorkerConfig }) {
            return {
              name: VOID_BROWSER_PROXY_WORKER_NAME,
              main: VOID_BROWSER_PROXY_VIRTUAL_ID,
              compatibility_date:
                entryWorkerConfig.compatibility_date ?? DEFAULT_WORKER_COMPAT_DATE,
              ...(devBrowserProxyCreds
                ? { vars: buildVoidBrowserProxyVars(devBrowserProxyCreds) }
                : {}),
            };
          },
        },
      ]
    : options.auxiliaryWorkers;

  return skipOnVitestServer([
    ...(options.browserRemote?.enableVoidDevBrowserProxy
      ? [createVoidBrowserProxyVirtualPlugin()]
      : []),
    bridge,
    directories,
    ...withLocalPreviewBindings(
      cloudflareV2({
        inspectorPort: options.inspectorPort,
        persistState: options.persistState,
        viteEnvironment: options.viteEnvironment,
        auxiliaryWorkers: nativeAuxiliaryWorkers(auxiliaryWorkers, root, () => localQueueBindings),
        types: { generate: false },
        config() {
          // Replace the complete parsed configuration, including account settings
          // and Containers, without creating a provider-specific config file.
          return pluginNative;
        },
      }),
      root,
      options.localQueueProducers,
      options.browserRemote,
    ),
    output,
  ]);
}
