import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'pathslash';
import pc from 'picocolors';
import type { BuildEnvironment, BuildEnvironmentOptions, Plugin, Rolldown } from 'vite';
import {
  analyzeApplicationBindings,
  analyzeApplicationSync,
  getNativeWorkerSourceFiles,
} from './application-analysis.ts';
import type { ApplicationAnalysis } from './application-analysis.ts';
import { applyBindingOverrides } from './application-features.ts';
import {
  hasApiRoutes as routeScanHasApiRoutes,
  hasDocumentRoutes as routeScanHasDocumentRoutes,
  resolveAssetRoutingPolicy,
} from './asset-routing.ts';
import type { AssetRoutingPolicy } from './asset-routing.ts';
import { mergeRoutingRules } from './cli/headers.ts';
import { usesWorkerEntry } from './cli/preset.ts';
import { readDeploymentPlatform } from './cli/project.ts';
import {
  DEFAULT_LIVE_CLASS,
  normalizeWranglerCompatibilityFlags,
  readWranglerCompat,
  readWranglerDurableObjectTombstones,
  readExistingLiveBindingConfig,
  resolveAppLiveBindingConfig,
  syncWranglerDurableObjects,
  syncWranglerWebSockets,
} from './cli/wrangler.ts';
import {
  materializeCloudflareConfig,
  restoreCloudflarePreviewPointer,
  stashCloudflareDeployPointer,
} from './cloudflare-config.ts';
import { syncAppNameTypes } from './codegen/app-name-types.ts';
import { syncBindingTypes } from './codegen/binding-types.ts';
import { syncTypeInProjectTsconfig } from './codegen/project-tsconfig.ts';
import { getDatabaseCasing, readConfig, isNodeTarget, precompressesAssets } from './config.ts';
import { localDataMatcher, resolveLocalD1Target, writeLocalD1PersistState } from './local-d1.ts';
import { voidLog, voidWarn } from './log.ts';
import { pagesDevCssAssetsPlugin } from './pages/dev-css-assets.ts';
import { pagesRenderImportsPlugin } from './pages/render-imports-plugin.ts';
import { listPagePatternsSync } from './pages/scan.ts';
import { readVoidDevCredentials, runAiSetupPrompt } from './plugin-ai-setup.ts';
import { bindingRuntimePlugin } from './plugin-binding-runtime.ts';
import { createClientStubsPlugin } from './plugin-client-stubs.ts';
import { cloudflare } from './plugin-cloudflare.ts';
import type { WorkerConfig, AuxiliaryWorkerConfig } from './plugin-cloudflare.ts';
import {
  afterServerReady,
  isViteBuildOrPreview,
  getOrCreateDevTriggerToken,
  devTriggerSecretGuardPlugin,
  isVitestServer,
  onServerListening,
  selectVoidCloudflareLogin,
} from './plugin-dev-config.ts';
import { devTriggersHintPlugin } from './plugin-dev-triggers-hint.ts';
import { drizzlePlugin } from './plugin-drizzle.ts';
import { emailDevInboxPlugin } from './plugin-email-dev-inbox.ts';
import { envClientFoldPlugin } from './plugin-env-client-fold.ts';
import { envClientGuardPlugin } from './plugin-env-client-guard.ts';
import { envSchemaPlugin } from './plugin-env-schema.ts';
import type { EnvSchemaFacts } from './plugin-env-schema.ts';
import {
  findTanStackStartPackage,
  getFrameworkEntry,
  generateClassATriggerWrapper,
  hasVinextMiddleware,
  getOriginalFrameworkEntry,
  reactRouterEdgeEntryPlugin,
} from './plugin-framework-entry.ts';
import { frameworkTriggersPlugin } from './plugin-framework-triggers.ts';
import { createFrameworkPlugins } from './plugin-framework.ts';
import {
  DEFAULT_SCAN_DIRS,
  FRAMEWORK_SCAN_DIRS,
  detectFrameworkPackage,
  inferFileBindings,
} from './plugin-inference.ts';
import type { Framework } from './plugin-inference.ts';
import { migrationPlugin } from './plugin-migration.ts';
import { nodeTargetPlugin } from './plugin-node-target.ts';
import { prerenderPlugin } from './plugin-prerender.ts';
import { configRestartPlugin, restartPlugin } from './plugin-restart.ts';
import { routingPlugin } from './plugin-routing.ts';
import { mergeWorkerBindings } from './plugin-worker-bindings.ts';
import {
  createBareVoidRedirectPlugin,
  createServerRuntimeOptimizerPlugin,
  DEV_ASSET_ROUTING_EXCLUSIONS,
  coversSourceModules,
  resolveDevSourceRoutingExclusions,
  createCloudflareBuiltinsExternalPlugin,
  createWorkerEnvironmentSanitizerPlugin,
  createWranglerCompatPersistPlugin,
  createDefaultWorkerEnvironmentPlugin,
  createHonoCompressionPlugin,
  createUnresolvedImportRecoveryPlugin,
  DEFAULT_WORKER_ENVIRONMENT_NAME,
  createSandboxSdkResolvePlugin,
} from './plugin-worker-environment.ts';
import { cloudflareWithModuleRules } from './plugin-worker-modules.ts';
import { workerdPreviewPlugin } from './plugin-workerd-preview.ts';
import {
  findWorkerdBuildProblems,
  viteOutputDirectories,
  workerdDevWarningPlugin,
  workerdInferredFields,
  workerdOutputPlugin,
  workerdTargetGuardPlugin,
} from './plugin-workerd-target.ts';
import type {
  WorkerdBuildSource,
  WorkerdDevWorkerConfig,
  WorkerdOutputDirectory,
  WorkerdResolvedViteConfig,
  WorkerdTargetFacts,
} from './plugin-workerd-target.ts';
import { assertNoRootSourceConventionConflicts } from './project-paths.ts';
import { onProjectChange } from './project/index.ts';
import { appCallers, appCallTargets } from './router/app-callers.ts';
import { hasEmailHandlers } from './router/email.ts';
import { isRouteEnabledForEnvironment } from './router/parse-filename.ts';
import type { RouteEnvironment } from './router/parse-filename.ts';
import { resolveSandboxConfig } from './sandbox/config.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV, loadLocalEnv, resolveRemoteMode } from './shared/env.ts';
import { getSsrServerEntryPath, validateSsrEntry } from './ssr/entry.ts';
import { workerdServerEnvKeys } from './workerd-config.ts';
import type { WorkerdServerEnvKey } from './workerd-config.ts';
import { FRAMEWORK_WORKFLOWS_ERROR } from './workflows/platform.ts';

const scheduledPointerCleanups = new Set<string>();

const scheduledPreviewPointerCleanups = new Set<string>();

/** Preserve names only while this output is using Void's default Oxc minifier. */
function withFrameworkNameDefaults(output: Rolldown.OutputOptions = {}): Rolldown.OutputOptions {
  if (output.minify !== undefined || output.keepNames !== undefined) {
    return output;
  }
  const keepNames = { function: true, class: true };
  const defaultMinifier = { compress: { keepNames }, mangle: { keepNames } };
  const configured: Rolldown.OutputOptions = {
    ...output,
    plugins: [
      {
        name: 'void:framework-keep-names',
        outputOptions: {
          order: 'pre',
          handler(options) {
            if (
              configured.minify === undefined &&
              options.minify === true &&
              options.keepNames === undefined
            ) {
              return { ...options, minify: defaultMinifier };
            }
          },
        },
      },
      output.plugins,
      {
        name: 'void:framework-keep-names-override',
        outputOptions: {
          order: 'post',
          handler(options) {
            // Oxc's nested keepNames settings override Rolldown's top-level option.
            if (options.minify === defaultMinifier && options.keepNames !== undefined) {
              return { ...options, minify: true };
            }
          },
        },
      },
    ],
  };
  return configured;
}

const SOLID_START_MODE_ERROR =
  'config: inference.framework "solid-start" needs solid({ start: true, ssr: true }). Remove it from void.config.ts for client start mode or a SPA.';

/** Returns the Vite plugins that build and serve a Void app for its configured target. */
export function voidPlugin(options?: {
  persistTo?: string | undefined;
  auxiliaryWorkers?: Array<AuxiliaryWorkerConfig> | undefined;
  remoteBindings?: boolean | undefined;
}): Array<Plugin> {
  // Resolve root relative to CWD — this runs at config time
  const root = process.cwd();
  const deploymentPlatform = readDeploymentPlatform(root);
  const directCloudflareDestination = deploymentPlatform === 'cloudflare';
  if (directCloudflareDestination) {
    // Here, not in a hook: `astro preview` runs no plugin hooks. Every command
    // needs it, because build prerendering can open a remote session too.
    selectVoidCloudflareLogin();
  }
  // Token only matters in serve — the dispatch module that uses it is
  // DCE'd from production worker bundles. In build/preview we still need
  // *some* string (the wrapper embeds it for completeness), but we skip
  // persisting it so build-only CI workflows don't materialize dev state.
  const devTriggerToken = isViteBuildOrPreview()
    ? crypto.randomUUID()
    : getOrCreateDevTriggerToken(root);
  const config = readConfig(root);
  // Minify worker bundles for smaller deploys (skip when output: "static"
  // because prerendering runs the SSR bundle in Miniflare, which cannot
  // resolve template-literal dynamic imports produced by the minifier)
  const minifyWorkers = !isNodeTarget(config.target) && config.output !== 'static';
  const projectCloudflareConfigPath = !isNodeTarget(config.target)
    ? materializeCloudflareConfig(root)
    : undefined;
  const cloudflareConfigPath =
    projectCloudflareConfigPath && existsSync(projectCloudflareConfigPath)
      ? projectCloudflareConfigPath
      : undefined;
  let previewing = false;
  // A preview reads the build's Wrangler deploy config, which the build moved aside. Put it back
  // until the preview exits.
  const restorePreviewPointer = () => {
    if (
      !existsSync(join(root, 'void.config.ts')) ||
      process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] === '1'
    ) {
      return;
    }
    if (restoreCloudflarePreviewPointer(root) && !scheduledPreviewPointerCleanups.has(root)) {
      scheduledPreviewPointerCleanups.add(root);
      process.once('exit', () => {
        rmSync(join(root, '.wrangler', 'deploy', 'config.json'), { force: true });
      });
    }
  };
  const implicitDeployGuard: Plugin = {
    name: 'void:remove-implicit-cloudflare-deploy-pointer',
    enforce: 'pre',
    config(_config, environment) {
      previewing = environment.isPreview === true;
      if (hasFlagsSource) {
        const mode = environment.command === 'serve' && !previewing ? 'dev' : 'prod';
        const { workflows, bindings } = getApplicationAnalysis(mode);
        syncBindingTypes(root, config, workflows, bindings.needsFlags);
        syncTypeInProjectTsconfig(root, 'bindings.d.ts');
      }
      // A workerd preview reads only `.void/workerd/` and writes no file.
      if (previewing && !previewsWithWorkerd) {
        restorePreviewPointer();
      }
    },
    closeBundle() {
      if (
        !previewing &&
        existsSync(join(root, 'void.config.ts')) &&
        process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] !== '1'
      ) {
        const removePointer = () => stashCloudflareDeployPointer(root);
        if (detected?.name === 'astro') {
          // Astro previews the built Worker after Vite closes its bundle.
          if (!scheduledPointerCleanups.has(root)) {
            scheduledPointerCleanups.add(root);
            process.once('exit', removePointer);
          }
        } else {
          removePointer();
        }
      }
    },
  };
  let application = analyzeApplicationSync(root, { config });
  const hasFlagsSource = application.bindings.needsFlags;
  syncBindingTypes(root, config, application.workflows, hasFlagsSource);
  syncAppNameTypes(root, config);
  const { paths, dialect, bindingNames, authConfigPath } = application;
  const analyses = new Map<RouteEnvironment, ApplicationAnalysis>();
  const getApplicationAnalysis = (environment: RouteEnvironment, refresh = false) => {
    let result = refresh ? undefined : analyses.get(environment);
    if (!result) {
      result = analyzeApplicationSync(root, { config, environment });
      analyses.set(environment, result);
    }
    application = result;
    return result;
  };
  let routeEnvironment: RouteEnvironment = 'prod';
  assertNoRootSourceConventionConflicts(paths);
  const detected = application.framework;
  const framework = detected?.class === 'a' ? (detected.name as Framework) : undefined;
  if (detected?.name === 'astro' && process.argv[2] === 'preview') {
    // `astro preview` loads this config but starts the adapter's preview server without its
    // Vite plugins, after the adapter checks for the deploy config.
    restorePreviewPointer();
  }

  const scanDirs = config.inference?.scanDirs ?? (detected ? FRAMEWORK_SCAN_DIRS : undefined);
  const frameworkOwnsCloudflareRuntime =
    detected !== undefined && (detected.class === 'b' || detected.class === 'c');
  // `vite preview` of a `target: "workerd"` app serves `.void/workerd/` with standalone workerd,
  // wherever Void runs the Cloudflare plugin.
  const previewsWithWorkerd = config.target === 'workerd' && !frameworkOwnsCloudflareRuntime;
  const localD1PersistRoot = frameworkOwnsCloudflareRuntime
    ? join(root, '.wrangler', 'state')
    : (options?.persistTo ?? join(root, '.void'));
  const localD1 = resolveLocalD1Target(root, {
    bindingName: bindingNames?.d1 ?? 'DB',
    persistRoot: localD1PersistRoot,
  });
  writeLocalD1PersistState(
    root,
    !isNodeTarget(config.target) && !frameworkOwnsCloudflareRuntime
      ? options?.persistTo
      : undefined,
  );
  let bindings = application.bindings;
  const sandboxConfig = bindings.needsSandbox ? resolveSandboxConfig(config, root) : undefined;
  let authEnabled = application.authEnabled;

  if (detected && authEnabled) {
    throw new Error(
      "auth: Void-managed Better Auth is only supported in Void apps. Use Better Auth's official integration for this framework instead.",
    );
  }
  if (detected && bindings.needsSandbox) {
    throw new Error('sandbox: Cloudflare Sandboxes are currently supported in Void apps only.');
  }
  if (detected && bindings.needsLive) {
    throw new Error('live: void/live is currently supported in Void apps only.');
  }
  // Inbound handlers compile into the worker's `email()` export via `routingPlugin`, which
  // framework mode never installs. Outbound `sendEmail` is a binding and works everywhere.
  const hasInboundEmail = hasEmailHandlers(application.email);
  if (detected && hasInboundEmail) {
    throw new Error(
      'email: inbound email handlers are only supported in Void apps. Remove the email/ directory — `sendEmail` from void/email keeps working.',
    );
  }

  // `target: "workerd"` rearranges the Cloudflare build for standalone workerd. A build of an
  // app that uses a feature workerd cannot run fails, and `vp dev`, which stays on Miniflare,
  // warns about it. The Worker config fields are checked only in a Void app: a framework app
  // fails for its framework first.
  const workerdTarget = (sources?: {
    /** The app keeps its own Worker entrypoint (`cloudflare.main`). */
    keepsWorkerEntry?: boolean;
    readServerEnvKeys?: () => ReadonlyArray<string>;
    /** Where a build writes each Vite environment, for the config that Vite resolved. */
    readOutputDirectories?: (
      resolved: WorkerdResolvedViteConfig,
    ) => ReadonlyArray<WorkerdOutputDirectory>;
    /** The Worker config of the dev server, for an app whose build has the bindings `built`. */
    readDevWorkerConfig?: (
      built: ApplicationAnalysis['bindings'],
    ) => WorkerdDevWorkerConfig | undefined;
  }): Array<Plugin> => {
    if (config.target !== 'workerd') {
      return [];
    }
    // `used` are the features of the files that a build reads. A build is the running command
    // of the guard, so the features of that command are the ones it checks.
    const getFacts = (
      resolved: WorkerdResolvedViteConfig,
      used: Pick<ApplicationAnalysis, 'bindings' | 'authEnabled'> = { bindings, authEnabled },
    ): WorkerdTargetFacts => ({
      root,
      framework: detected?.name,
      keepsWorkerEntry: sources?.keepsWorkerEntry === true,
      // A framework app has an entry of its framework, which leaves the file out.
      hasWorkerExports: !detected && paths.workerExports !== undefined,
      output: config.output,
      usesDatabase: used.bindings.needsD1,
      hasDatabaseDirectory: existsSync(paths.dbDir),
      dialect,
      authEnabled: used.authEnabled,
      usesEmail: used.bindings.needsEmail === true,
      hasInboundEmail,
      callsApps: Object.keys(appCallTargets(config)).length > 0,
      acceptsAppCalls: appCallers(config) !== undefined,
      serverEnvKeys: sources?.readServerEnvKeys?.() ?? [],
      outputDirectories: sources?.readOutputDirectories?.(resolved) ?? [],
    });
    return [
      workerdTargetGuardPlugin(root, (resolved) => getFacts(resolved)),
      workerdDevWarningPlugin((resolved) => {
        // The dev server reads the routes and pages of its own environment (`.dev.ts`), and a
        // build those of production (`.prod.ts`). The warning gives the reasons of a build, so
        // it reads the files of one.
        const built = analyzeApplicationBindings(root, {
          config,
          environment: 'prod',
          hasWorkflows: application.workflows.length > 0,
        });
        return findWorkerdBuildProblems(
          getFacts(resolved, built),
          sources?.readDevWorkerConfig?.(built.bindings),
        );
      }),
    ];
  };

  // Server-only void/* imports (db, kv, ai, etc.) must not pull in
  // cloudflare:workers or node: builtins when bundled for the browser.
  // Resolve them to empty stubs in any client environment.
  const clientStubsPlugin = createClientStubsPlugin();

  // Generated server entries import the env module by its resolved file path.
  // Prebundling a bare `void` runtime subpath creates another package module
  // graph and therefore another envContext, so request bindings disappear for
  // the prebundled copy. Every return path includes this plugin, including
  // framework and Node targets that do not all use bindingRuntimePlugin.
  const serverRuntimeOptimizerPlugin = createServerRuntimeOptimizerPlugin(
    dialect,
    () => readWranglerCompat(root, config),
    framework ? null : getSsrServerEntryPath(root),
    detected || isNodeTarget(config.target)
      ? undefined
      : { root, scan: () => getNativeWorkerSourceFiles(application) },
    () => ({
      auth: authEnabled,
      authContext: authEnabled || bindings.needsLive === true || application.websockets.length > 0,
      database: application.needsDatabase,
    }),
  );
  // Scan queues/websocket routes early so both framework-mode and default-mode
  // branches can safely close over these bindings.
  const queues = framework ? [] : application.queues;
  // Deliberately scanned with NO environment: this list is the superset used to
  // RESERVE binding and Durable Object class names below, and reservation must
  // not depend on which command is running. A filtered list would let the live
  // DO resolve to `VOID_LIVE` under `vite dev` and `VOID_LIVE_2` under
  // `vite build` for the same project. Consumers that emit config rather than
  // reserve names re-filter by `routeEnvironment` (see `mergeBindings` and
  // `resolveConfiguredAssetRoutingPolicy`).
  const websocketRoutes = framework ? [] : application.allWebsockets;
  const durableObjects = application.durableObjects;
  if (detected && durableObjects.length > 0) {
    throw new Error(
      'durable: durable-objects/ is currently supported in Void apps only, not framework adapter mode.',
    );
  }
  const workflows = application.workflows;
  if (detected && workflows.length > 0) {
    throw new Error(FRAMEWORK_WORKFLOWS_ERROR);
  }
  const reservedResources = websocketRoutes.map(({ bindingName, className, filePath }) => ({
    bindingName,
    className,
    source: `WebSocket route '${filePath}'`,
  }));
  for (const module of [...durableObjects, ...workflows]) {
    const { bindingName, className, filePath } = module;
    const existing = reservedResources.find(
      (resource) => resource.bindingName === bindingName || resource.className === className,
    );
    const sandboxCollision =
      sandboxConfig &&
      (bindingName === sandboxConfig.binding || className === sandboxConfig.className);
    if (existing || sandboxCollision) {
      const source =
        'relativePath' in module
          ? `workflows: workflows/${module.relativePath}`
          : `durable: durable-objects/${filePath.split('/').pop()}`;
      throw new Error(
        `${source} conflicts with ${existing?.source ?? 'the configured Sandbox binding or class'}. Rename the conflicting resource.`,
      );
    }
    reservedResources.push({ bindingName, className, source: `'${filePath}'` });
  }
  const productionWebSocketRoutes = websocketRoutes.filter((route) =>
    isRouteEnabledForEnvironment(route, 'prod'),
  );
  if (!isNodeTarget(config.target)) {
    syncWranglerDurableObjects(root, durableObjects);
    syncWranglerWebSockets(root, productionWebSocketRoutes);
  }
  const existingLiveConfig = !isNodeTarget(config.target)
    ? readExistingLiveBindingConfig(root)
    : undefined;
  const liveConfig = !isNodeTarget(config.target)
    ? bindings.needsLive
      ? resolveAppLiveBindingConfig(
          root,
          { allWebsockets: websocketRoutes, durableObjects, workflows },
          sandboxConfig?.className,
        )
      : existingLiveConfig
    : undefined;
  const shouldEmitLive = () => bindings.needsLive || existingLiveConfig !== undefined;
  const durableObjectTombstones = isNodeTarget(config.target)
    ? []
    : readWranglerDurableObjectTombstones(root, [
        ...productionWebSocketRoutes,
        ...durableObjects,
        ...(sandboxConfig ? [sandboxConfig] : []),
        // The route module always exports the live class under its default name.
        ...(liveConfig ? [liveConfig, { className: DEFAULT_LIVE_CLASS }] : []),
      ]);

  // Class B/C: the framework's own adapter handles the CF worker build and dev
  // server. Void adds only its supporting plugins (see `createFrameworkPlugins`).
  if (detected && (detected.class === 'b' || detected.class === 'c')) {
    return [
      ...createFrameworkPlugins({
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
      }),
      ...workerdTarget(),
    ];
  }

  // Remote mode — use platform proxy for D1/KV/R2 instead of local miniflare.
  const remoteMode = resolveRemoteMode(config.remote);
  let flagsCredentials: ReturnType<typeof readVoidDevCredentials> | undefined;

  // Core worker config — always set by voidPlugin (main, triggers, assets).
  // Bindings are handled separately in the config function below.
  const workerConfig: Record<string, unknown> = {};
  const jobs = application.jobs;
  if (jobs.length > 0) {
    workerConfig.triggers = {
      crons: [...new Set(jobs.flatMap((job) => job.crons))],
    };
  }
  let envSchemaFacts: EnvSchemaFacts | undefined;
  // The secrets that the Worker config requires, known once `mergeBindings` ran.
  let requiredSecrets: ReadonlyArray<string> = [];
  // The server env values that workerd passes to a `target: "workerd"` app: its build binds
  // them, and its Worker entry loads them and does not run the app without a required one.
  // Complete after the `config` hooks, which read `env.ts` and merge the bindings.
  const readWorkerdServerEnv = (): Array<WorkerdServerEnvKey> =>
    workerdServerEnvKeys({ secrets: { required: requiredSecrets } }, envSchemaFacts?.serverKeys);
  const readWorkerdServerEnvKeys = (): Array<string> =>
    readWorkerdServerEnv().map(({ key }) => key);
  let assetRouting: AssetRoutingPolicy;
  if (config.worker?.vars) {
    workerConfig.vars = { ...config.worker.vars };
  }

  // Tracks whether vite is running in dev or build mode. Set early in
  // envPlugin.config so mergeBindings can gate credential injection on 'serve'.
  let viteCommand: 'serve' | 'build' = 'build';
  let versionMetadataBinding: string | undefined;

  // Merge curated wrangler fields from void.config.ts
  const wranglerCompat = isNodeTarget(config.target) ? undefined : readWranglerCompat(root, config);
  if (wranglerCompat) {
    workerConfig.compatibility_date = wranglerCompat.compatibilityDate;
    if (wranglerCompat.compatibilityFlags) {
      workerConfig.compatibility_flags = wranglerCompat.compatibilityFlags;
    }
  }
  if (config.worker?.limits?.cpu_ms) {
    workerConfig.limits = { cpu_ms: config.worker.limits.cpu_ms };
  }
  const inspectorPortEnv = process.env.VOID_INSPECTOR_PORT;
  const inspectorPort =
    inspectorPortEnv === 'false'
      ? false
      : typeof inspectorPortEnv === 'string' && inspectorPortEnv.length > 0
        ? Number.parseInt(inspectorPortEnv, 10)
        : undefined;

  const inspectorPortOption: { inspectorPort?: number | false } =
    inspectorPort === false
      ? { inspectorPort: false }
      : typeof inspectorPort === 'number'
        ? { inspectorPort }
        : {};

  const outDir = join(root, '.void');
  mkdirSync(outDir, { recursive: true });

  // Config function that merges inferred bindings with the resolved Cloudflare
  // config. Bindings already declared there (with real IDs) take precedence;
  // placeholders are added only for inferred bindings that are missing.
  function mergeBindings(resolved: WorkerConfig): Partial<WorkerConfig> {
    const merged = mergeWorkerBindings(resolved, {
      websocketRoutes,
      routeEnvironment,
      workerConfig,
      envSchemaFacts,
      authEnabled,
      viteCommand,
      bindingNames,
      dialect,
      application,
      bindings,
      directCloudflareDestination,
      config,
      devTriggerToken,
      queues,
      durableObjects,
      sandboxConfig,
      shouldEmitLive,
      liveConfig,
      root,
      remoteMode,
      flagsCredentials,
    });
    versionMetadataBinding = merged.versionMetadataBinding;
    // The Cloudflare plugin puts the names of the patch before the config's own.
    requiredSecrets = [
      ...(merged.patch.secrets?.required ?? []),
      ...(resolved.secrets?.required ?? []),
    ];
    return merged.patch;
  }

  function applyEnvSchema(facts: EnvSchemaFacts): void {
    envSchemaFacts = facts;
  }

  const workerMinifyPlugin: Plugin = {
    name: 'void:worker-minify',
    enforce: 'post',
    apply: 'build',
    configEnvironment: {
      order: 'post',
      handler(name, { build }) {
        // Vite normalizes the server default to false. Record whether the app
        // selected a minifier before resolution, without changing Vite's defaults.
        if (
          minifyWorkers &&
          name === DEFAULT_WORKER_ENVIRONMENT_NAME &&
          build?.minify === undefined
        ) {
          const defaults: BuildEnvironmentOptions & { voidDefaultWorkerMinify: true } = {
            voidDefaultWorkerMinify: true,
          };
          return { build: defaults };
        }
      },
    },
    outputOptions(output) {
      if (!minifyWorkers || this.environment.name !== DEFAULT_WORKER_ENVIRONMENT_NAME) {
        return;
      }
      const { build } = this.environment.config;
      if (
        build.minify !== false ||
        build.lib ||
        !('voidDefaultWorkerMinify' in build) ||
        build.voidDefaultWorkerMinify !== true ||
        (output.minify !== 'dce-only' && output.minify !== undefined)
      ) {
        return;
      }
      // Late overrides belong on the output. Even an explicit dce-only
      // setting must take precedence over the default.
      const outputs = [build.rolldownOptions?.output, build.rollupOptions?.output].flat();
      if (outputs.some((options) => options?.minify !== undefined)) {
        return;
      }
      const keepNames = { function: true, class: true };
      return {
        ...output,
        minify:
          output.keepNames === undefined
            ? { compress: { keepNames }, mangle: { keepNames } }
            : true,
      };
    },
  };

  const standalone = !isNodeTarget(config.target) && usesWorkerEntry(application);
  // Plugin that loads the single local `.env` file into worker bindings for
  // local dev and preview only. Production values come from remote secrets;
  // builds never turn local dotenv entries into deployable Worker vars.
  const envPlugin: Plugin = {
    name: 'void:env',
    config(userConfig, { command, isPreview }) {
      viteCommand = command;
      // `dev` is the Vite dev server only. Every build, `void deploy`, and
      // `vite preview` (which reports `command: 'serve'`) is `prod`.
      routeEnvironment = command === 'serve' && !isPreview ? 'dev' : 'prod';
      application = getApplicationAnalysis(routeEnvironment);
      bindings = application.bindings;
      authEnabled = application.authEnabled;
      flagsCredentials = undefined;
      if (
        !detected &&
        routeEnvironment === 'dev' &&
        remoteMode &&
        bindings.needsFlags &&
        !directCloudflareDestination &&
        deploymentPlatform !== 'none'
      ) {
        try {
          flagsCredentials = readVoidDevCredentials(root, true);
        } catch {
          // A local binding can still serve reads when the managed proxy is unavailable.
        }
      }
      // Re-resolve for the real environment. Framework and node-target branches return before
      // `ssrEntry` is declared (TDZ) and must leave `workerConfig.assets` unset.
      if (!framework && !standalone && !isNodeTarget(config.target)) {
        managedCloudflareBuild = command === 'build' && Boolean(process.env.VOID_DEPLOY_PROJECT_ID);
        assetRoutingPublicDir =
          userConfig.publicDir === false
            ? null
            : typeof userConfig.publicDir === 'string'
              ? resolve(root, userConfig.publicDir)
              : join(root, 'public');
        assetRouting = resolveConfiguredAssetRoutingPolicy();
        applyAssetRoutingPolicy(assetRouting);
      }
      // Exclude the .void cache directory and the local data from the file watcher so that
      // miniflare SQLite writes don't trigger infinite HMR refreshes.
      const ignored = ['**/.void/**', localDataMatcher(localD1.persistRoot)];
      if (command === 'serve') {
        const local = loadLocalEnv(root, { onWarn: (message) => voidWarn(message) });
        // Keep the dev Worker on the same values that env-schema validation
        // sees. Shell values override .env, and shell-only values are included
        // only when declared by the schema. Never copy unrelated host secrets.
        // envSchemaPlugin rejects `__VOID_*` names in .env and env.ts, so no
        // reserved key can enter here.
        const env = { ...local };
        for (const key of new Set([...Object.keys(local), ...(envSchemaFacts?.keys ?? [])])) {
          if (process.env[key] !== undefined) {
            env[key] = process.env[key];
          }
        }
        workerConfig.vars = {
          ...(workerConfig.vars as Record<string, string> | undefined),
          ...env,
        };
        // The Cloudflare preview server runs the already-built wrangler
        // artifact and sources its declared secrets from process.env instead
        // of the in-memory worker config. Populate only missing entries so the
        // shell still wins and `.env` remains a local runtime input. A workerd
        // preview passes the values to the workerd it starts, under the names
        // that workerd reads (`workerdPreviewPlugin`).
        if (isPreview && !previewsWithWorkerd) {
          for (const [key, value] of Object.entries(env)) {
            process.env[key] ??= value;
          }
        }
      }

      // In dev, keep document requests on the user worker. If this is deleted,
      // the CF router may route a page request to the user worker, the dev
      // override sends that request back through Vite middleware, and Vite's
      // final Cloudflare handler routes it to the CF router again. Workerd
      // reports that loop as a hung request.
      //
      // Vite's own module URLs still need to bypass the worker so HMR,
      // virtual modules, and dev CSS are served by Vite middleware directly.
      // So do the app's own source modules, unless a route or a routing rule
      // covers their directory (see `resolveDevSourceRoutingExclusions`).
      const assets = workerConfig.assets as { run_worker_first?: Array<string> } | undefined;
      if (command === 'serve' && !isPreview && assets?.run_worker_first?.includes('/**')) {
        devSourceExclusions = resolveDevSourceExclusions();
        assets.run_worker_first = [...DEV_ASSET_ROUTING_EXCLUSIONS, ...devSourceExclusions, '/**'];
      }

      // A Void app answers CORS, preflights included, from its own middleware.
      // Vite adds its CORS middleware ahead of every plugin's and ends each
      // OPTIONS request there, so with it on no preflight reaches the app in
      // dev or preview. `preview.cors` falls back to `server.cors`, so preview
      // follows this unless the config sets it. Framework apps keep Vite's default.
      const turnOffViteCors = !framework && userConfig.server?.cors === undefined;
      const serverConfig = {
        server: { watch: { ignored }, ...(turnOffViteCors && { cors: false }) },
      };

      if (!minifyWorkers) {
        return serverConfig;
      }

      const rootMinify = userConfig.build?.minify;
      const environments: NonNullable<typeof userConfig.environments> = {};
      for (const name of framework === 'vinext-app' ? ['rsc', 'ssr'] : ['ssr']) {
        const minify = userConfig.environments?.[name]?.build?.minify;
        const useOxcFallback = framework && minify === 'esbuild' && rootMinify !== 'esbuild';
        if (useOxcFallback && command === 'build') {
          voidWarn(
            `Using Oxc for environments.${name}.build.minify. Vite only enables the esbuild minifier when build.minify is "esbuild" at the root.`,
          );
        }
        if (!framework || (minify ?? rootMinify) === undefined || useOxcFallback) {
          environments[name] = {
            build: {
              minify: true,
              ...(framework && !useOxcFallback && { voidKeepFrameworkNames: true }),
            },
          };
        }
      }
      return { ...serverConfig, environments };
    },
    configResolved(resolved) {
      if (resolved.command === 'build') {
        for (const { build } of Object.values(resolved.environments)) {
          if ('voidKeepFrameworkNames' in build) {
            const options = build.rolldownOptions;
            options.output = Array.isArray(options.output)
              ? options.output.map(withFrameworkNameDefaults)
              : withFrameworkNameDefaults(options.output);
          }
        }
      }
    },
    configEnvironment(name) {
      if (name === DEFAULT_WORKER_ENVIRONMENT_NAME && flagsCredentials?.status === 'ok') {
        return { define: { 'globalThis.__VOID_FLAGS_PROXY__': 'true' } };
      }
    },
    configureServer(server) {
      // Remote mode status — log which bindings are using the proxy
      const remoteResources =
        remoteMode && (bindings.needsD1 || bindings.needsKV || bindings.needsR2);
      const credentials = remoteResources ? readVoidDevCredentials(root) : flagsCredentials;
      if (credentials) {
        if (credentials.status === 'ok') {
          const lines = [pc.blue('Remote bindings active')];
          if (bindings.needsD1) {
            lines.push(`  DB      ${pc.dim('→ remote D1')}`);
          }
          if (bindings.needsKV) {
            lines.push(`  KV      ${pc.dim('→ remote KV')}`);
          }
          if (bindings.needsR2) {
            lines.push(`  STORAGE ${pc.dim('→ remote R2')}`);
          }
          if (flagsCredentials?.status === 'ok') {
            lines.push('  FLAGS   ' + pc.dim('→ remote feature flags'));
          }
          afterServerReady(server, () => {
            console.log();
            voidLog(lines.join('\n         '));
          });
        } else if (credentials.status === 'no-token') {
          afterServerReady(server, () => {
            console.log();
            voidWarn(
              'Remote mode requires authentication. Run `void account login`, then restart.',
            );
            voidWarn('Falling back to local bindings.');
          });
        } else {
          afterServerReady(server, () => {
            console.log();
            voidWarn('Remote mode requires a linked project. Run `void project link` first.');
            voidWarn('Falling back to local bindings.');
          });
        }
      }

      // AI onboarding: detect missing credentials early and guide users
      if (bindings.needsAI && !directCloudflareDestination) {
        const credentials = readVoidDevCredentials(root);
        if (credentials.status === 'no-token') {
          afterServerReady(server, () => {
            console.log();
            voidWarn(
              'AI requires authentication. Run `void account login`, then restart the dev server.',
            );
          });
        } else if (credentials.status === 'no-project') {
          // A test run must not stop for questions, and Vitest's watch mode reads keys from
          // the terminal, so Vitest's server gets the hint below.
          if (process.stdin.isTTY && !isVitestServer(server.config)) {
            // Fire-and-forget interactive setup
            afterServerReady(server, () => {
              console.log();
              void runAiSetupPrompt(root, credentials.token, credentials.apiUrl, server);
            });
          } else {
            afterServerReady(server, () => {
              console.log();
              voidWarn('AI requires a linked project. Run `void project link` to set one up.');
            });
          }
        }
      }
    },
  };

  // Binding watch plugin — detects new binding imports mid-session and
  // notifies the developer via terminal log + browser toast.
  const autoDetectAuth = !authEnabled;
  const bindingWatchPlugin: Plugin = {
    name: 'void:binding-watch',
    apply: 'serve',
    configureServer(server) {
      const effectiveDirs = scanDirs ?? [
        ...DEFAULT_SCAN_DIRS,
        ...(workflows.length > 0 ? ['workflows'] : []),
      ];
      const watchDirs = [...new Set([...effectiveDirs, 'src'])].map((d) => join(root, d));
      let hintShown = false;
      const check = (path: string) => {
        if (hintShown) {
          return;
        }
        if (!watchDirs.some((d) => path.startsWith(d))) {
          return;
        }
        try {
          // The analysis the next rescan reads too, so the saved file is parsed once.
          const fileBindings = applyBindingOverrides(
            inferFileBindings(path),
            config.inference?.bindings,
          );
          const newBindings: Array<string> = [];
          if (fileBindings.needsD1 && !bindings.needsD1) {
            newBindings.push('D1 (void/db)');
          }
          if (fileBindings.needsKV && !bindings.needsKV) {
            newBindings.push('KV (void/kv)');
          }
          if (fileBindings.needsR2 && !bindings.needsR2) {
            newBindings.push('R2 (void/storage)');
          }
          if (fileBindings.needsAI && !bindings.needsAI) {
            newBindings.push('AI (void/ai)');
          }
          if (fileBindings.needsSandbox && !bindings.needsSandbox) {
            newBindings.push('Sandbox (void/sandbox)');
          }
          if (fileBindings.needsEmail && !bindings.needsEmail) {
            newBindings.push('Email (void/email)');
          }
          if (fileBindings.needsBrowser && !bindings.needsBrowser) {
            newBindings.push('Browser Run (void/image)');
          }
          if (fileBindings.needsFlags && !bindings.needsFlags) {
            newBindings.push('Feature flags (void/flags)');
          }
          if (autoDetectAuth && fileBindings.needsAuth) {
            newBindings.push('Auth (void/auth)');
          }
          if (newBindings.length > 0) {
            hintShown = true;
            const detected = newBindings.join(', ');
            setTimeout(() => {
              voidLog(`New ${detected} binding detected. Restart to apply.`);
            }, 300);
            server.hot.send({
              type: 'custom',
              event: 'void:new-binding',
              data: { message: `New ${detected} binding detected.` },
            });
          }
        } catch {
          // Ignore transient read errors while files are being written or removed.
        }
      };
      // Attach after the HTTP server is listening so initial plugin file
      // writes (typegen, entry generation) don't trigger a spurious check.
      const attach = () => {
        onProjectChange(server, ({ event, path }) => {
          if (event !== 'unlink') {
            check(path);
          }
        });
      };
      onServerListening(server, attach);
    },
  };

  const cloudflareOptions = {
    configPath: cloudflareConfigPath,
    ...inspectorPortOption,
    persistState: { path: localD1.persistRoot },
    d1BindingName: localD1.bindingName,
    auxiliaryWorkers: options?.auxiliaryWorkers,
    remoteBindings: options?.remoteBindings,
    previewAuthEnabled: () => authEnabled,
    viteEnvironment: { name: DEFAULT_WORKER_ENVIRONMENT_NAME },
    config: mergeBindings,
    preview: !previewsWithWorkerd,
  };

  if (standalone) {
    return [
      createCloudflareBuiltinsExternalPlugin(),
      createDefaultWorkerEnvironmentPlugin(),
      envPlugin,
      envSchemaPlugin(root, { onSchema: applyEnvSchema }),
      configRestartPlugin(root),
      serverRuntimeOptimizerPlugin,
      ...cloudflareWithModuleRules(root, cloudflareOptions),
      workerMinifyPlugin,
      implicitDeployGuard,
      ...workerdTarget({ keepsWorkerEntry: true }),
      ...(previewsWithWorkerd ? [workerdPreviewPlugin(root)] : []),
    ];
  }

  if (framework) {
    if ((framework === 'vinext-app' || framework === 'vinext-pages') && hasVinextMiddleware(root)) {
      workerConfig.assets = {
        binding: 'ASSETS',
        not_found_handling: 'none',
        run_worker_first: ['/*'],
      };
    }
    workerConfig.main = getFrameworkEntry(
      framework,
      root,
      devTriggerToken,
      dialect,
      config.routing?.notFound,
      config.cloudflare?.main,
    );
    // Class A builds write no `assets` config, and `not_found_handling` alone would keep
    // unmatched requests from the framework worker. Managed `void deploy` supplies the policy.
    let notFoundIgnoredWarned = false;
    const frameworkBuildWrapperPlugin: Plugin = {
      name: 'void:framework-build-wrapper',
      resolveId: {
        // Reached only when no plugin resolved it: Solid registers it in start mode alone.
        order: 'post',
        handler(id) {
          if (framework === 'solid-start' && id === 'virtual:solid-ssr-handler') {
            this.error(SOLID_START_MODE_ERROR);
          }
        },
      },
      async config(userConfig) {
        // Client start mode registers the handler too, then prerenders the Worker bundle in Node.
        // If Solid renames this plugin, the build fails as before instead of rejecting valid apps.
        if (framework !== 'solid-start') {
          return;
        }
        const pending: Array<unknown> = [...(userConfig.plugins ?? [])];
        while (pending.length > 0) {
          const plugin: unknown = await pending.pop();
          if (Array.isArray(plugin)) {
            pending.push(...(plugin as Array<unknown>));
          } else if ((plugin as { name?: unknown } | null)?.name === 'solid:start/prerender') {
            throw new Error(SOLID_START_MODE_ERROR);
          }
        }
      },
      configResolved(resolved) {
        // package.json can list a TanStack Start package that the app no longer uses, such as
        // React's in an app moved to Solid. The loaded Vite plugin names the one in use.
        const startPackage =
          framework === 'tanstack-start' ? findTanStackStartPackage(resolved.plugins) : undefined;
        if (resolved.command !== 'build') {
          // The wrapper written above took its entry from package.json.
          if (startPackage !== undefined && startPackage !== detectFrameworkPackage(root)) {
            getFrameworkEntry(
              framework,
              root,
              devTriggerToken,
              dialect,
              config.routing?.notFound,
              config.cloudflare?.main,
              startPackage,
            );
          }
          return;
        }
        if (
          config.routing?.notFound !== undefined &&
          !process.env.VOID_DEPLOY_BUILD &&
          !notFoundIgnoredWarned
        ) {
          notFoundIgnoredWarned = true;
          voidWarn(
            `Void generates no asset routing policy for a ${framework} build, so "routing.notFound" in ` +
              'void.config.ts is not written to the built worker config. During a self-hosted build and ' +
              'direct Cloudflare deployment, it takes effect only if your own Cloudflare config declares a complete ' +
              '`assets` policy (`binding`, `directory`, `not_found_handling`, `run_worker_first`); ' +
              "otherwise Cloudflare's default applies. Managed `void deploy` supplies the policy for you.",
          );
        }
        generateClassATriggerWrapper(
          root,
          framework,
          getOriginalFrameworkEntry(framework, root, config.cloudflare?.main, startPackage),
          true,
          dialect,
          resolved.build.assetsDir,
          config.routing?.notFound,
        );
      },
    };
    const existingFlags = (workerConfig.compatibility_flags as Array<string> | undefined) ?? [];
    if (!existingFlags.includes('nodejs_compat')) {
      workerConfig.compatibility_flags = [...existingFlags, 'nodejs_compat'];
    }

    // vinext App Router uses RSC with SSR as child environment;
    // all other Class A frameworks and vinext Pages Router use plain SSR.
    const viteEnvironment: { name: string; childEnvironments?: Array<string> } =
      framework === 'vinext-app' ? { name: 'rsc', childEnvironments: ['ssr'] } : { name: 'ssr' };
    const redirectDbTypePaths = framework !== 'vinext-app' && framework !== 'vinext-pages';

    // vinext injects vite-tsconfig-paths which spams warnings for every
    // tsconfig that extends a non-existent .void/tsconfig.json. Void
    // already generates its own tsconfig — the plugin is unnecessary.
    const vinextCompat: import('vite').Plugin | undefined =
      framework === 'vinext-app' || framework === 'vinext-pages'
        ? {
            name: 'void:vinext-compat',
            enforce: 'pre',
            config(userConfig) {
              // Neuter vite-tsconfig-paths before Vite wires up hooks.
              // Must happen in `config` — by `configResolved` hooks are
              // already cached and can't be removed.
              const plugins = Array.isArray(userConfig.plugins) ? userConfig.plugins : [];
              for (const p of plugins) {
                if (
                  p &&
                  typeof p === 'object' &&
                  !Array.isArray(p) &&
                  'name' in p &&
                  (p as { name?: unknown }).name === 'vite-tsconfig-paths'
                ) {
                  const plugin = p as Record<string, unknown>;
                  for (const key of Object.keys(plugin)) {
                    if (key !== 'name' && typeof plugin[key] === 'function') {
                      plugin[key] = () => {};
                    }
                  }
                }
              }
            },
          }
        : undefined;

    // vinext's `config` hook sets the worker environment's build input to its
    // own RSC entry. Vite merges `config` results in plugin order, so with
    // `[voidPlugin(), vinext()]` that input replaced the Cloudflare plugin's
    // worker entry, and the build shipped vinext's bare handler instead of
    // `workerConfig.main` (Void's trigger wrapper). Restore the Cloudflare
    // entry after every plugin's config is applied so plugin order does not
    // matter. The entry id is the Cloudflare plugin's own virtual module, which
    // re-exports `main` and injects its nodejs_compat globals.
    const vinextWorkerEntry: import('vite').Plugin | undefined =
      framework === 'vinext-app' || framework === 'vinext-pages'
        ? {
            name: 'void:vinext-worker-entry',
            enforce: 'post',
            configEnvironment(name, environmentConfig) {
              if (name !== viteEnvironment.name) {
                return;
              }
              environmentConfig.build ??= {};
              environmentConfig.build.rolldownOptions = {
                ...environmentConfig.build.rolldownOptions,
                input: { index: 'virtual:cloudflare/worker-entry' },
              };
            },
          }
        : undefined;

    return [
      createCloudflareBuiltinsExternalPlugin(),
      createBareVoidRedirectPlugin(),
      createUnresolvedImportRecoveryPlugin(),
      createWorkerEnvironmentSanitizerPlugin([
        viteEnvironment.name,
        ...(viteEnvironment.childEnvironments ?? []),
      ]),
      createWranglerCompatPersistPlugin(root, config),
      devTriggerSecretGuardPlugin(),
      configRestartPlugin(root),
      restartPlugin(),
      bindingWatchPlugin,
      ...(bindings.needsEmail ? [emailDevInboxPlugin({ devTriggerToken })] : []),
      envPlugin,
      envSchemaPlugin(root, { onSchema: applyEnvSchema }),
      envClientGuardPlugin(root),
      envClientFoldPlugin(),
      clientStubsPlugin,
      serverRuntimeOptimizerPlugin,
      bindingRuntimePlugin(bindingNames),
      drizzlePlugin(root, false, dialect, {
        d1BindingName: bindingNames?.d1,
        forceVirtualDb: authEnabled || bindingNames?.d1 !== undefined,
        casing: getDatabaseCasing(config),
        localD1DatabaseId: localD1.databaseId,
        localD1PersistRoot: localD1.persistRoot,
        redirectDbTypePaths,
      }),
      migrationPlugin(root, dialect, localD1.databaseId, localD1.persistRoot),
      ...(vinextCompat ? [vinextCompat] : []),
      ...(vinextWorkerEntry ? [vinextWorkerEntry] : []),
      frameworkBuildWrapperPlugin,
      frameworkTriggersPlugin(root, { devTriggerToken }),
      devTriggersHintPlugin(root, devTriggerToken),
      ...(framework === 'react-router' ? [reactRouterEdgeEntryPlugin()] : []),
      ...cloudflare({
        ...cloudflareOptions,
        viteEnvironment,
        localQueueProducers: () => ({
          queues: application.queues,
          reserved: envSchemaFacts?.serverKeys ?? [],
        }),
      }),
      implicitDeployGuard,
      ...workerdTarget(),
      ...(previewsWithWorkerd ? [workerdPreviewPlugin(root)] : []),
    ];
  }

  // Default mode: full Hono routing + generated entry

  const pagesClientInput: Plugin = {
    name: 'void:pages-client-input',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name !== 'client',
    options: {
      order: 'post',
      handler(options) {
        const { input } = options;
        if (
          input &&
          typeof input === 'object' &&
          !Array.isArray(input) &&
          input['pages-client'] === 'virtual:void-pages-client'
        ) {
          const entries = { ...input };
          delete entries['pages-client'];
          return { ...options, input: entries };
        }
      },
    },
  };

  // Non-CF targets: skip binding inference, D1, migrations, wrangler
  if (isNodeTarget(config.target)) {
    if (authEnabled) {
      throw new Error(
        'auth: Void-managed Better Auth is only supported in Cloudflare Void apps. Use Better Auth directly for this target instead.',
      );
    }
    if (config.inference?.bindings) {
      voidWarn(
        '"inference.bindings" in void.config.ts is ignored with target: "' + config.target + '"',
      );
    }
    if (config.worker) {
      voidWarn('"worker" in void.config.ts is ignored with target: "' + config.target + '"');
    }
    if (config.remote) {
      voidWarn('"remote" in void.config.ts is ignored with target: "' + config.target + '"');
    }
    if (bindings.needsSandbox) {
      throw new Error(
        `sandbox: Cloudflare Sandboxes require target: "cloudflare". They are not available with target: '${config.target}'.`,
      );
    }
    if (bindings.needsLive) {
      throw new Error(
        `live: void/live requires target: "cloudflare". It is not available with target: '${config.target}'.`,
      );
    }
    if (durableObjects.length > 0) {
      throw new Error(
        `durable: durable-objects/ requires target: "cloudflare". It is not available with target: '${config.target}'.`,
      );
    }
    if (workflows.length > 0) {
      throw new Error(
        `workflows: workflows/ requires target: "cloudflare". It is not available with target: '${config.target}'.`,
      );
    }
    // `compileNodeApp` imports only the Hono app from the route table; the
    // `__emailHandler` the table exports for `email/` is never invoked, so
    // without this the build succeeds and every inbound handler is dead code.
    if (hasInboundEmail) {
      throw new Error(
        `email: inbound email handlers (email/) require target: "cloudflare". They are not available with target: '${config.target}'.`,
      );
    }
    if (config.routing?.revalidate) {
      voidWarn(
        '"routing.revalidate" in void.config.ts is ignored with target: "' +
          config.target +
          '" (edge caching is CF-only)',
      );
    }

    return [
      devTriggerSecretGuardPlugin(),
      configRestartPlugin(root),
      restartPlugin(),
      envPlugin,
      serverRuntimeOptimizerPlugin,
      envSchemaPlugin(root),
      ...pagesDevCssAssetsPlugin(root, devTriggerToken),
      pagesRenderImportsPlugin(root, paths.pagesDir),
      pagesClientInput,
      routingPlugin(root, {
        getApplicationAnalysis,
        isAuthEnabled: () => false,
        devTriggerToken,
        headConfig: config.head,
        csp: config.csp,
        prerenderPaths: config.routing?.prerender,
        target: config.target as 'node' | 'bun' | 'deno',
        precompress: precompressesAssets(config),
        routing: config.routing,
        hasSandbox: false,
      }),
      prerenderPlugin(root, config),
      ...nodeTargetPlugin(config.target as 'node' | 'bun' | 'deno', {
        trailingSlash: config.routing?.trailingSlash,
        precompress: precompressesAssets(config),
      }),
    ];
  }

  // Void-managed auth uses native node:crypto password hashing.
  // PostgreSQL needs nodejs_compat for the `pg` driver (events, net, tls, dns, etc.).
  // Cloudflare's Sandbox SDK also imports Node built-ins.
  // Other apps only need nodejs_als for AsyncLocalStorage (isomorphic fetch context threading).
  const existingFlags = (workerConfig.compatibility_flags as Array<string> | undefined) ?? [];
  const needsNodejsCompat = authEnabled || dialect !== 'sqlite' || bindings.needsSandbox;
  const normalizedFlags = normalizeWranglerCompatibilityFlags(existingFlags, {
    needsNodejsCompat,
  });
  if (normalizedFlags && normalizedFlags !== existingFlags) {
    workerConfig.compatibility_flags = normalizedFlags;
  }

  const ssrEntry = validateSsrEntry(root, paths);
  const hasPages = existsSync(paths.pagesDir);
  let workerdBuildSource: WorkerdBuildSource | undefined;
  // The Worker config of the dev server, and the app's own Cloudflare config before Void added to it.
  let workerdDevConfig:
    | { config: Readonly<WorkerConfig>; declared: Readonly<WorkerConfig> }
    | undefined;
  let workerdOutputDirectories: ReadonlyArray<WorkerdOutputDirectory> = [];
  let assetRoutingPublicDir: string | null = join(root, 'public');
  let managedCloudflareBuild = false;
  // Set by a dev server whose Worker runs first for every path.
  let devSourceExclusions: Array<string> | undefined;

  function resolveDevSourceExclusions(): Array<string> {
    // Read the rule files each time: a rule added to `public/_redirects` or `public/_headers`
    // while the server runs can claim a directory.
    const rules = mergeRoutingRules({ dir: assetRoutingPublicDir, routing: config.routing });
    const claims = [
      ...application.routes.map((route) => route.pattern),
      ...application.allWebsockets.map((route) => route.pattern),
      ...[...rules.redirectRules, ...(rules.fallbackRules ?? [])].map((rule) => rule.source),
      ...rules.headerRules.map((rule) => rule.pattern).filter(coversSourceModules),
      ...(authEnabled ? ['/api/auth'] : []),
    ];
    try {
      claims.push(...listPagePatternsSync(paths.pagesDir));
    } catch {
      // A page name the router rejects fails the page scan, which reports it.
      return [];
    }
    const directories = readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() && join(root, entry.name) !== assetRoutingPublicDir ? [entry.name] : [],
    );
    return resolveDevSourceRoutingExclusions(directories, claims);
  }

  function resolveConfiguredAssetRoutingPolicy(): AssetRoutingPolicy {
    const routePatterns = application.routes;
    const environmentWebsocketRoutes = websocketRoutes.filter((route) =>
      isRouteEnabledForEnvironment(route, routeEnvironment),
    );
    return resolveAssetRoutingPolicy({
      isSsr: Boolean(ssrEntry),
      hasPages,
      hasApiRoutes:
        routeScanHasApiRoutes(routePatterns) ||
        routeScanHasApiRoutes(environmentWebsocketRoutes) ||
        authEnabled,
      hasDocumentRoutes: routeScanHasDocumentRoutes(routePatterns),
      hasMiddleware: application.middleware.length > 0,
      hasWebSockets: routeScanHasDocumentRoutes(environmentWebsocketRoutes),
      authEnabled,
      liveEnabled: shouldEmitLive() && liveConfig !== undefined,
      notFound: config.routing?.notFound,
      edgeRules: managedCloudflareBuild
        ? undefined
        : {
            ...mergeRoutingRules({ dir: assetRoutingPublicDir, routing: config.routing }),
            alwaysUseHttps: config.routing?.alwaysUseHttps,
          },
    });
  }

  // Provisional: `routeEnvironment` is still its `prod` default here, because no
  // `config` hook has run yet. `envPlugin.config` recomputes this before any
  // consumer reads it — `mergeBindings` runs inside the Cloudflare plugin's own
  // `config` hook, which Vite sorts after `envPlugin`'s. It is assigned here so
  // `assetRouting` is never read while unassigned.
  assetRouting = resolveConfiguredAssetRoutingPolicy();

  workerConfig.main = join(root, '.void', 'entry.ts');

  function applyAssetRoutingPolicy(policy: AssetRoutingPolicy): void {
    workerConfig.assets = {
      binding: 'ASSETS',
      ...policy.assetConfig,
    };
  }

  function updateDevAssetRoutingPolicy(next: AssetRoutingPolicy): boolean {
    const previous = assetRouting;
    const requiresRestart =
      previous.workerFirst !== next.workerFirst ||
      previous.apiWorkerFirst !== next.apiWorkerFirst ||
      previous.assetConfig.not_found_handling !== next.assetConfig.not_found_handling ||
      JSON.stringify(previous.assetConfig.run_worker_first) !==
        JSON.stringify(next.assetConfig.run_worker_first) ||
      // A page, route or routing rule that now claims an excluded directory must reach the Worker.
      (devSourceExclusions !== undefined &&
        resolveDevSourceExclusions().join() !== devSourceExclusions.join());
    assetRouting = next;
    if (requiresRestart) {
      applyAssetRoutingPolicy(next);
    }
    return requiresRestart;
  }

  applyAssetRoutingPolicy(assetRouting);

  const routes = routingPlugin(root, {
    getApplicationAnalysis,
    isAuthEnabled: () => authEnabled,
    getVersionMetadataBinding: () => versionMetadataBinding,
    ...(config.target === 'workerd' && {
      getWorkerdServerEnv: readWorkerdServerEnv,
      standaloneWorkerd: true,
    }),
    devTriggerToken,
    headConfig: config.head,
    csp: config.csp,
    prerenderPaths: config.routing?.prerender,
    remoteMode,
    // Merged with `public/_redirects` and `_headers`; managed builds omit them (dispatch owns them).
    routing: config.routing,
    bindingNames,
    get hasSandbox() {
      return bindings.needsSandbox;
    },
    sandboxBindingName: sandboxConfig?.binding,
    sandboxClassName: sandboxConfig?.className,
    sandboxInstanceType: sandboxConfig?.instanceType,
    get live() {
      return shouldEmitLive() ? liveConfig : undefined;
    },
    durableObjects,
    workflows,
    durableObjectTombstones,
    appCalls: { apps: config.apps, callers: config.callers },
    onDevAssetRoutingPolicyChange: updateDevAssetRoutingPolicy,
  });
  // Vite can create a separate plugin instance for each environment.
  const routesOf = (environment: BuildEnvironment | undefined) =>
    environment?.config.plugins.find((plugin) => plugin.name === routes.name) as
      | typeof routes
      | undefined;

  return [
    createCloudflareBuiltinsExternalPlugin(),
    createDefaultWorkerEnvironmentPlugin(),
    createHonoCompressionPlugin(),
    createUnresolvedImportRecoveryPlugin(),
    createWorkerEnvironmentSanitizerPlugin([DEFAULT_WORKER_ENVIRONMENT_NAME]),
    createWranglerCompatPersistPlugin(root, config),
    devTriggerSecretGuardPlugin(),
    configRestartPlugin(root),
    restartPlugin(),
    bindingWatchPlugin,
    ...(bindings.needsEmail ? [emailDevInboxPlugin({ devTriggerToken })] : []),
    envPlugin,
    envSchemaPlugin(root, { onSchema: applyEnvSchema }),
    envClientGuardPlugin(root),
    envClientFoldPlugin(),
    clientStubsPlugin,
    serverRuntimeOptimizerPlugin,
    bindingRuntimePlugin(bindingNames),
    ...(bindings.needsSandbox ? [createSandboxSdkResolvePlugin()] : []),
    ...pagesDevCssAssetsPlugin(root, devTriggerToken),
    pagesRenderImportsPlugin(root, paths.pagesDir),
    pagesClientInput,
    routes,
    drizzlePlugin(root, true, dialect, {
      d1BindingName: bindingNames?.d1,
      forceVirtualDb: authEnabled || bindingNames?.d1 !== undefined,
      casing: getDatabaseCasing(config),
      localD1DatabaseId: localD1.databaseId,
      localD1PersistRoot: localD1.persistRoot,
    }),
    migrationPlugin(root, dialect, localD1.databaseId, localD1.persistRoot, {
      enabled: authEnabled,
      configPath: authConfigPath,
    }),
    devTriggersHintPlugin(root, devTriggerToken),
    ...cloudflare({
      ...cloudflareOptions,
      sandboxClassName: sandboxConfig?.className,
      appCallGate: (environment) => routesOf(environment)?.api.appCallGate(),
      finalizeAssets(clientDir, environment, assets) {
        // The client instance recorded this build's immutable asset files.
        if (environment) {
          routesOf(environment)?.api.finalizeCloudflareAssets(
            clientDir,
            environment.config.build.assetsDir,
            assets,
          );
        }
      },
      onBuildOutput(output) {
        workerdBuildSource = output;
      },
      ...(config.target === 'workerd' && {
        onDevConfig(devConfig: Readonly<WorkerConfig>, declared: Readonly<WorkerConfig>) {
          workerdDevConfig = { config: devConfig, declared };
        },
        onOutputDirectories(directories: ReadonlyMap<string, string>) {
          workerdOutputDirectories = Array.from(directories, ([environment, directory]) => ({
            environment,
            directory: relative(root, directory),
          }));
        },
      }),
    }),
    prerenderPlugin(root, config),
    // After the plugins above, whose `buildApp` hooks complete `dist/`.
    ...(config.target === 'workerd'
      ? [
          ...workerdTarget({
            readServerEnvKeys: readWorkerdServerEnvKeys,
            // Where the Cloudflare build copies the output of each environment that it builds,
            // and where Vite itself writes the build of such an environment. The guard checks
            // an environment that the app builds itself when that build starts.
            readOutputDirectories: (resolved) => [
              ...workerdOutputDirectories,
              ...viteOutputDirectories(
                root,
                resolved,
                workerdOutputDirectories.map(({ environment }) => environment),
              ),
            ],
            // What Void adds to the Worker config for the files of a build, which are not
            // always those that the dev server reads.
            readDevWorkerConfig: (built) =>
              workerdDevConfig && { ...workerdDevConfig, inferred: workerdInferredFields(built) },
          }),
          workerdOutputPlugin(
            root,
            () => workerdBuildSource,
            readWorkerdServerEnvKeys,
            (builder) =>
              routesOf(builder.environments[DEFAULT_WORKER_ENVIRONMENT_NAME])?.api.emitsIsr() ===
              true,
          ),
          workerdPreviewPlugin(root, () => envSchemaFacts?.requiredServerKeys ?? []),
        ]
      : []),
    implicitDeployGuard,
    workerMinifyPlugin,
  ];
}

// The handler entry is the public `void/handler`, and the Void plugin sends a bare `void` import
// there inside an app. Re-export all of it so `void` means the same to TypeScript and Node.
export * from './runtime/handler/index.ts';

export type { AuthUser } from './runtime/auth/index.ts';

export type { QueueMap } from './runtime/queues/index.ts';

export type { DeferredState } from './pages/defer.ts';

export type { HeadConfig, HeadDescriptor } from './pages/head.ts';

export { shouldInjectEmailDevInboxVar } from './plugin-binding-utils.ts';

export { shouldBindWorkersAi, resolveWorkersAiBindingName } from './plugin-ai-setup.ts';
