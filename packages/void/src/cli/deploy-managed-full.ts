import { existsSync, readFileSync } from 'node:fs';
import type { AppCallGate } from '@void/deploy-core';
import { join } from 'pathslash';
import { findBuildFolder } from '../app-files.ts';
import { analyzeApplicationSync } from '../application-analysis.ts';
import { analyzeApplication } from '../application-routing.ts';
import {
  hasApiRoutes as routeScanHasApiRoutes,
  hasDocumentRoutes as routeScanHasDocumentRoutes,
} from '../asset-routing.ts';
import { readFingerprintedFiles } from '../client-asset-manifest.ts';
import { isNodeTarget } from '../config.ts';
import type { VoidConfig } from '../config.ts';
import { collectRevalidate } from '../isr-config.ts';
import type { DetectedFramework } from '../plugin-inference.ts';
import { assertNoPrerenderFailures } from '../prerender-render.ts';
import {
  collectPrerenderPaths,
  collectPrerenderPathsNode,
  prerenderPages,
  prerenderPagesNode,
} from '../prerender.ts';
import { appCallEntryPoints } from '../router/app-call-entry-points.ts';
import { appCallGate, appCallTargets } from '../router/app-callers.ts';
import { hasEmailHandlers } from '../router/email.ts';
import {
  largeSandboxWarning,
  sandboxDefaultInstanceType,
  sandboxImageNames,
} from '../sandbox/config.ts';
import { deployedAppCalls } from '../shared/built-app-calls.ts';
import { listPageMiddleware, readBuiltMiddleware } from '../shared/built-middleware.ts';
import { resolveRemoteMode } from '../shared/env.ts';
import { workerOriginalSourcesPath } from '../shared/original-sources.ts';
import { buildEnv } from '../shared/untrusted-env.ts';
import { hasWorkerReadiness } from '../shared/worker-readiness.ts';
import { validateSsrEntry } from '../ssr/entry.ts';
import { managedWorkflowDefinitions } from '../workflows/config.ts';
import { resolveDistDir, resolveWorkerDirName } from './build-output-dir.ts';
import type { PlatformClient, ProjectSubdomains } from './client.ts';
import { buildOrExit, runDeployBuild } from './deploy-build.ts';
import { assertDeploySchemaDriftFree } from './deploy-drift.ts';
import {
  resolveDeployedAssetConfig,
  resolveFullDeployBuildCommand,
  log,
  resolveManagedSandboxConfig,
  hasNonPageBackend,
  hasPrerenderSources,
  resolveDeployWranglerCompat,
  resolveDeployWorkerMain,
  generateDeployWrapperIfNeeded,
  assertWorkerMainUploaded,
  validateDeployMigrations,
  assertEnvSchemaValid,
  ensureManagedHyperdrive,
  toManifestSchedulesAndQueues,
} from './deploy-helpers.ts';
import {
  mergeAndLintRoutingRules,
  streamDirectR2Deploy,
  warnUnpublishedRouting,
} from './deploy-managed-events.ts';
import { runStaticDeploy, assembleVoidManifest } from './deploy-managed-static.ts';
import { DeployProgress, withDeployEstimate } from './deploy-progress.ts';
import { printDeploySecurityNotice } from './deploy-security-notice.ts';
import { printDeploySuccess, printDeploySummary } from './deploy-summary.ts';
import { MANAGED_DEPLOY_BUILD_ENV } from './deploy-transport.ts';
import type { GitDeployMetadata } from './git-metadata.ts';
import type { CliLogger } from './log-file.ts';
import { resolveManagedCloudflareSettings } from './managed-cloudflare-support.ts';
import { noteMiddlewareStarts, warnSkippedMiddleware } from './middleware-note.ts';
import { createSpinner } from './output.ts';
import {
  collectAndHashAssets,
  collectWorkerFiles,
  detectNonSpaFallbackWarning,
} from './package.ts';
import { formatProjectCommand } from './preset.ts';
import type { FrameworkPreset } from './preset.ts';
import type { ProjectConfig } from './project.ts';
import type { DeployManifest } from './types.ts';
import { resolveAppLiveBindingConfig } from './wrangler.ts';
import type { WrapperFeatures } from './wrapper.ts';
import { needsWrapper } from './wrapper.ts';

export async function runFullDeploy(
  root: string,
  config: ProjectConfig,
  client: PlatformClient,
  /**
   * The already-read `void.config.ts`, threaded from `runDeploy` the same way
   * `runFrameworkDeploy` receives it. The build step reads `inference.build`
   * from it, so it must be available BEFORE the build.
   */
  voidConfig: VoidConfig,
  fwPreset?: FrameworkPreset,
  skipBuild?: boolean,
  gitMetadata?: GitDeployMetadata,
  detected?: DetectedFramework,
  cliLog?: CliLogger,
  skipMigrations?: boolean,
  assertCloudflareBindingsProvided?: (manifest: DeployManifest) => void,
  /** Set when `routing.subdomains` is on. */
  subdomains?: ProjectSubdomains,
): Promise<void> {
  cliLog?.info('deploy_mode', {
    mode: 'full',
    framework: detected?.name,
  });

  // Before the build: an older platform refuses this app's manifest only after the upload starts.
  const preBuild = analyzeApplicationSync(root, { config: voidConfig, environment: 'prod' });
  const preBuildBindings = preBuild.bindings;
  const requireAppCallSockets = async (gate: AppCallGate | undefined) => {
    if (gate?.appCallSocketRoutes) {
      await client.requireCapability(
        'appCallSockets',
        'deploy: This Void platform does not support WebSockets from other apps, which a .ws.ts file with allowApps takes. Ask its administrator to upgrade with `void platform upgrade`.',
      );
    }
  };
  if (!skipBuild) {
    await requireAppCallSockets(
      appCallGate(voidConfig, [], { auth: false, webSockets: preBuild.websockets }),
    );
  }
  for (const { platform } of resolveManagedCloudflareSettings(voidConfig, preBuildBindings)) {
    await client.requireCapability(platform.capability, platform.unavailable);
  }
  if (preBuildBindings.needsSandbox) {
    const images = sandboxImageNames(voidConfig).length;
    if (images > 0) {
      await client.requireCapability(
        'sandboxImages',
        `deploy: This Void platform runs one Sandbox image per app, and void.config.ts lists ${images + 1}. Ask its administrator to upgrade with \`void platform upgrade\`.`,
      );
    }
    if (typeof sandboxDefaultInstanceType(voidConfig) !== 'string') {
      await client.requireCapability(
        'sandboxSizes',
        "deploy: This Void platform takes only Cloudflare's named Sandbox sizes, and void.config.ts sets its own. Ask its administrator to upgrade with `void platform upgrade`.",
      );
    }
    const warning = largeSandboxWarning(voidConfig);
    if (warning) {
      log.warn(warning);
    }
  }
  if (preBuildBindings.needsFlags) {
    await client.requireFlagsSupport();
  }

  const progress = DeployProgress.forProject(client.apiUrl, config.projectId, {
    build: !skipBuild,
  });

  // Build in a child process to avoid Vite API side effects on bundle output.
  if (!skipBuild) {
    const { label: buildCmd, command: buildExec } = resolveFullDeployBuildCommand(
      root,
      voidConfig.inference?.build,
    );
    progress.start('build');
    await buildOrExit(
      () =>
        runDeployBuild({
          command: buildExec,
          label: buildCmd,
          cwd: root,
          // VOID_DEPLOY_PROJECT_ID marks a managed build: platform dispatch owns routing and ISR.
          env: buildEnv(
            { VOID_DEPLOY_PROJECT_ID: config.projectId, ...MANAGED_DEPLOY_BUILD_ENV },
            { localBinRoot: root },
          ),
          cliLog,
          usualMs: progress.usual('build'),
          step: progress.step(),
        }),
      (code) => process.exit(code),
    );
  } else {
    cliLog?.info('build_skipped', { reason: 'skipBuild' });
  }
  // Everything from here to the change check, including prerendering and analysis.
  progress.start('check');

  // Resolve output paths from build artifacts instead of re-resolving the Vite
  // config here; plugins run only once, inside the build.
  const frameworkBuildCmd = fwPreset
    ? formatProjectCommand(root, fwPreset.buildCommand)
    : undefined;
  const distDir = resolveDistDir(root, fwPreset, frameworkBuildCmd);
  const workerDirName = resolveWorkerDirName(distDir, fwPreset, frameworkBuildCmd);

  // The folder of the app's scripts. A build that Void didn't mark has Vite's default.
  const outputDir = join(distDir, 'client');
  const marked = readFingerprintedFiles(outputDir);
  const assetsPrefix =
    marked.size > 0
      ? findBuildFolder(
          [...marked].map((path) => ({ path, source: path, fingerprinted: true })),
        )?.slice(1, -1)
      : 'assets';

  // Class A framework mode, detected by runDeploy.
  const isFrameworkMode = detected !== null && detected !== undefined;

  // Managed static prerender is deliberately outside the Vite subprocess. The
  // build runs arbitrary project plugins with every platform credential
  // scrubbed; only this trusted parent receives the proxy-only token and
  // injects it into the built worker's Miniflare bindings.
  if (voidConfig.output === 'static' && !isFrameworkMode) {
    const result = isNodeTarget(voidConfig.target)
      ? await prerenderPagesNode({
          root,
          ssrDir: join(distDir, 'ssr'),
          clientDir: join(distDir, 'client'),
        })
      : await prerenderPages({
          root,
          workerDir: join(distDir, workerDirName),
          clientDir: join(distDir, 'client'),
          persistDir: join(root, '.void'),
          remoteMode: resolveRemoteMode(voidConfig.remote),
          projectId: config.projectId,
          voidToken: await client.createPrerenderToken(config.projectId),
        });

    if (result.paths.length === 0) {
      log.info('No pages to prerender');
    } else {
      assertNoPrerenderFailures(result.failed);
    }
  }

  const analysis = await analyzeApplication(root, { config: voidConfig, environment: 'prod' });
  const { paths, dialect, bindings, authEnabled, scan: routeScan } = analysis;
  // Check the same grants we send, including the source fallback for older builds.
  const { gate: appCalls, webSockets } = deployedAppCalls(join(distDir, workerDirName), analysis);
  await requireAppCallSockets(appCalls);

  if (isFrameworkMode && authEnabled) {
    throw new Error(
      "Void-managed Better Auth is only supported in Void apps. Use Better Auth's official integration for this framework instead.",
    );
  }

  const sandboxConfig = resolveManagedSandboxConfig(root, voidConfig, {
    isFrameworkMode,
    needsSandbox: bindings.needsSandbox,
  });
  if (isFrameworkMode && bindings.needsLive) {
    throw new Error('deploy: void/live is currently supported in Void apps only.');
  }

  // Merge user/framework `_headers` / `_redirects` in the built client dir with
  // `void.config.ts` routing rules.
  const clientDir = join(distDir, 'client');
  const { headerRules, redirectRules, fallbackRules } = mergeAndLintRoutingRules(
    clientDir,
    voidConfig.routing,
  );

  assertDeploySchemaDriftFree(root, dialect);

  // Validate migrations before the Hyperdrive check so migrations can gate provisioning.
  const validatedMigrations = validateDeployMigrations(
    paths.migrationsDir,
    analysis.migrations,
    dialect,
    paths.sourceRelative,
  );

  const rawJobs = analysis.jobs;
  const rawQueues = analysis.queues;
  const { schedules, queues } = toManifestSchedulesAndQueues(rawJobs, rawQueues);
  const liveConfig = bindings.needsLive
    ? resolveAppLiveBindingConfig(root, analysis, sandboxConfig?.className)
    : undefined;
  const hasPages = existsSync(paths.pagesDir);
  const hasRoutes = routeScan.routes.length > 0;
  const hasApiRoutes =
    routeScanHasApiRoutes(routeScan.routes) || routeScanHasApiRoutes(webSockets) || authEnabled;
  const hasDocumentRoutes = routeScanHasDocumentRoutes(routeScan.routes);
  const hasMiddleware = routeScan.middleware.length > 0;
  const hasWebSockets = webSockets.length > 0;
  // A Class-A framework app has no Void SSR entry to validate.
  const ssrEntry = isFrameworkMode ? null : validateSsrEntry(root, paths);
  const isSsr = isFrameworkMode
    ? true
    : Boolean(ssrEntry) || (hasPages && voidConfig.output !== 'static');

  // Resolve revalidate config from void.config.ts + per-page .server.ts exports.
  // The page scan is also reused by the fully-static optimization below.
  const pageScan = hasPages ? routeScan.pages : null;
  const revalidate = collectRevalidate(voidConfig, pageScan);

  // Fully-static optimization: if output: "static" and all pages are prerendered
  // with no backend features, deploy as a static site (no worker needed)
  if (voidConfig.output === 'static' && pageScan && !isSsr) {
    const allPrerenderable = pageScan.pages.every(
      (p) =>
        p.shouldPrerender && ((p.params.length === 0 && !p.catchAll) || p.hasGetPrerenderPaths),
    );
    const nonPageBackend = hasNonPageBackend({
      hasRoutes,
      hasMiddleware,
      hasWebSockets,
      hasEmail: routeScan.email !== undefined && hasEmailHandlers(routeScan.email),
      authEnabled,
      hasLive: liveConfig !== undefined,
    });
    if (
      allPrerenderable &&
      !nonPageBackend &&
      !paths.workerExports &&
      analysis.durableObjects.length === 0 &&
      analysis.workflows.length === 0 &&
      schedules.length === 0 &&
      queues.length === 0
    ) {
      log.info('All pages prerendered — deploying as static site');
      cliLog?.info('full_to_static_redirect', { reason: 'all_pages_prerendered' });
      return runStaticDeploy(
        root,
        config,
        client,
        {
          buildCommand: null,
          outputDir: clientDir,
          appType: 'static',
        },
        true,
        gitMetadata,
        assetsPrefix,
        headerRules,
        redirectRules,
        fallbackRules,
        // Rules were already merged above.
        undefined,
        cliLog,
        assertCloudflareBindingsProvided,
        voidConfig.routing?.notFound,
        voidConfig.routing?.alwaysUseHttps,
        progress,
        subdomains,
      );
    }
  }

  // This app ships a Worker. The build can write env.ts or make a key required, so check the final
  // schema before Hyperdrive and the upload. A static-output app is checked here for the first time.
  await assertEnvSchemaValid(root, client, config.projectId, voidConfig.worker?.vars);

  // Pre-deploy: ensure Hyperdrive is provisioned for external SQL projects.
  // Migrations on disk also gate this — even if inference says needsD1: false,
  // buildVoidManifest will add the hyperdrive binding when migrations are present.
  if (dialect !== 'sqlite' && analysis.needsDatabase) {
    await ensureManagedHyperdrive(client, config.projectId, dialect);
  }

  // Resolve prerender paths. Skip in three cases:
  //   - output: "static" — pages are already built as static assets.
  //   - framework mode (Class A) — the framework's own worker entry has no
  //     /__void/prerender-paths endpoint (only compileWorkerEntry /
  //     compileNodeApp emit it for Void apps). Class-A frameworks handle
  //     prerendering through their own build pipelines.
  //   - the app has no prerender source at all (no `pages/`, no SSR entry, no
  //     `routing.prerender`) — the collector provably returns `[]`, so booting
  //     the worker in Miniflare can only fail, never contribute. See
  //     `hasPrerenderSources` for why that failure mode matters.
  const prerenderSourcesPresent = hasPrerenderSources({
    hasPages,
    hasSsrEntry: ssrEntry !== null,
    explicitPrerenderPaths: voidConfig.routing?.prerender,
  });
  const uniquePrerenderPaths =
    voidConfig.routing?.isr === false ||
    voidConfig.output === 'static' ||
    isFrameworkMode ||
    !prerenderSourcesPresent
      ? []
      : isNodeTarget(voidConfig.target)
        ? await collectPrerenderPathsNode({
            root,
            ssrDir: join(distDir, 'ssr'),
            clientDir,
          })
        : await collectPrerenderPaths({
            root,
            workerDir: join(distDir, workerDirName),
            clientDir,
            persistDir: join(root, '.void'),
            // Match the runtime remote-mode switch so getPrerenderPaths()
            // reads real D1/KV/R2 during deploy-time path discovery when
            // the project is in remote mode. Without this the manifest
            // would be built from local bindings even for remote projects.
            remoteMode: resolveRemoteMode(voidConfig.remote),
            projectId: config.projectId,
            voidToken: await client.createPrerenderToken(config.projectId),
          });

  const wranglerCompat = resolveDeployWranglerCompat(
    root,
    voidConfig,
    join(distDir, workerDirName),
    {
      authEnabled,
      dialect,
      needsSandbox: bindings.needsSandbox,
    },
  );
  const workerMain = resolveDeployWorkerMain(voidConfig, join(distDir, workerDirName));

  const s = withDeployEstimate(createSpinner(), progress);
  const onProgress = (msg: string) => s.message(msg);

  const sendsFilesFirst = !isFrameworkMode && (await client.sendsFilesFirst());
  const assetConfig = resolveDeployedAssetConfig(join(distDir, workerDirName), sendsFilesFirst, {
    isSsr,
    hasPages,
    hasApiRoutes,
    hasDocumentRoutes,
    hasMiddleware,
    hasWebSockets: routeScanHasDocumentRoutes(webSockets),
    authEnabled,
    liveEnabled: liveConfig !== undefined,
    notFound: voidConfig.routing?.notFound,
  });

  const builtMiddleware = isFrameworkMode
    ? undefined
    : readBuiltMiddleware(join(distDir, workerDirName));
  if (builtMiddleware) {
    const deployed = {
      middleware: builtMiddleware,
      pages: routeScan.pages,
      config: voidConfig,
      clientDir: outputDir,
      runsForStoredPages: sendsFilesFirst,
    };
    const note = noteMiddlewareStarts(deployed);
    if (note) {
      log.info(note);
    }
    const warning = sendsFilesFirst ? undefined : warnSkippedMiddleware(deployed);
    if (warning) {
      log.warn(warning);
    }
  }

  // Preflight: hash assets and check which ones changed. The upload reads
  // the needed ones from `assetPaths` and checks they still match.
  s.start('Checking for changes...');
  cliLog?.info('preflight_start', { dir: clientDir });
  const { assetManifest, assetPaths } = await collectAndHashAssets(clientDir, onProgress, {
    hashedAssetsPrefix: assetsPrefix,
  });
  const { needed, skipped } = await client.preflight(config.projectId, assetManifest, true);
  s.clear();
  cliLog?.info('preflight_end', {
    total: Object.keys(assetManifest).length,
    needed: needed.length,
    skipped,
  });

  progress.start('package');
  s.start('Packaging...');
  cliLog?.info('package_start', {
    mode: 'full',
    isSsr,
    hasRoutes,
    hasMiddleware,
    hasWebSockets,
    authEnabled,
    framework: detected?.name,
  });
  const packageStartedAt = Date.now();
  const voidPackageOptions = {
    bindingNames: analysis.bindingNames,
    compatibilityDate: wranglerCompat?.compatibilityDate,
    compatibilityFlags: wranglerCompat?.compatibilityFlags,
    cpuMs: voidConfig.worker?.limits?.cpu_ms,
    ...(workerMain && { workerMain }),
    ...(sandboxConfig && { sandbox: sandboxConfig }),
    ...(liveConfig && { live: liveConfig }),
    revalidateQueryAllowlist: voidConfig.routing?.revalidateQueryAllowlist,
  };

  // Surface the non-SPA-fallbacks mismatch (if any) before invoking the
  // I/O-free manifest builder.
  const fallbackWarning = detectNonSpaFallbackWarning(assetConfig, fallbackRules);
  if (fallbackWarning) {
    log.warn(fallbackWarning);
  }

  const manifest = assembleVoidManifest(
    pageScan,
    isFrameworkMode,
    {
      bindings,
      alwaysUseHttps: voidConfig.routing?.alwaysUseHttps,
      subdomains: Boolean(subdomains),
      storage: voidConfig.storage,
      cloudflareSettings: resolveManagedCloudflareSettings(voidConfig, bindings),
      database: typeof voidConfig.database === 'object' ? voidConfig.database : undefined,
      hasEmailHandlers:
        !isFrameworkMode && routeScan.email !== undefined && hasEmailHandlers(routeScan.email),
      migrations: validatedMigrations,
      schedules,
      ssr: isSsr || hasRoutes || hasMiddleware || hasWebSockets || authEnabled,
      framework: isFrameworkMode ? detected.name : undefined,
      revalidate,
      pageMiddleware: builtMiddleware && listPageMiddleware(builtMiddleware),
      vars: voidConfig.worker?.vars,
      queues,
      prerender: uniquePrerenderPaths,
      assetConfig,
      options: voidPackageOptions,
      hashedAssetsPrefix: assetsPrefix,
      headerRules,
      redirectRules,
      fallbackRules,
      dialect,
      webSockets,
      durableObjects: analysis.durableObjects,
      workflows: managedWorkflowDefinitions(voidConfig.cloudflare, analysis.workflows),
      apps: appCallTargets(voidConfig),
      appCallGate: appCalls,
    },
    voidConfig.routing?.revalidate,
    voidConfig.routing?.isr !== false,
  );
  if (skipMigrations) {
    manifest.migrationMode = 'skip';
  }
  const workerDir = join(distDir, workerDirName);
  if (isFrameworkMode) {
    const wrapperFeatures: WrapperFeatures = {
      crons: rawJobs,
      queues: rawQueues,
      hasMigrations:
        validatedMigrations !== null &&
        validatedMigrations !== undefined &&
        validatedMigrations.length > 0,
      migrationDialect: dialect,
      // Always wrap: the wrapper takes the project token that platform binding calls carry before
      // the framework sees it (record 0103), and answers the readiness probe.
      readiness: true,
    };
    if (needsWrapper(wrapperFeatures)) {
      log.step('Generating wrapper...');
      const wrapperMain = fwPreset?.workerMain ?? 'index.js';
      await generateDeployWrapperIfNeeded(root, workerDir, wrapperMain, wrapperFeatures);
      if (wrapperMain === (workerMain ?? 'index.js')) {
        manifest.workerReadiness = true;
      }
      log.info('Wrapper generated');
    }
  }
  const workerFiles = collectWorkerFiles(workerDir, {
    excludePrecompressed: isNodeTarget(voidConfig.target),
  });
  const originalSourcesPath = workerOriginalSourcesPath(workerDir);
  const originalSources = existsSync(originalSourcesPath)
    ? readFileSync(originalSourcesPath)
    : undefined;
  assertWorkerMainUploaded(workerFiles, workerMain);
  if (hasWorkerReadiness(workerDir, workerMain ?? 'index.js', workerFiles)) {
    manifest.workerReadiness = true;
  }
  cliLog?.info('package_end', {
    mode: 'full',
    durationMs: Date.now() - packageStartedAt,
  });
  assertCloudflareBindingsProvided?.(manifest);
  const result = await streamDirectR2Deploy({
    client,
    projectId: config.projectId,
    manifest,
    assetManifest,
    assetPaths,
    needed,
    gitMetadata,
    preflightUsed: skipped > 0,
    workerFiles,
    originalSources,
    root,
    spinner: s,
    cliLog,
    progress,
  });
  progress.save();

  printDeploySummary(
    {
      subdomains,
      certificateWarning: result.certificateWarning,
      workers: result.workers,
      assets: result.assets,
      unchangedAssets: skipped,
      migrations: result.migrations,
      cronJobs: schedules.length,
      queues: queues.length,
      sandbox: sandboxConfig && {
        images: sandboxImageNames(voidConfig),
        instanceType: sandboxDefaultInstanceType(voidConfig),
      },
      prerenderedPages: uniquePrerenderPaths.length,
      ssr: isSsr,
      revalidate,
      framework: isFrameworkMode || undefined,
      calledBy: appCallEntryPoints(appCalls),
      timing: progress.timing(),
    },
    result.url,
  );

  warnUnpublishedRouting(result);
  printDeploySuccess(result.published !== false);
  await printDeploySecurityNotice({ client, ...config, deploymentId: result.deployment, cliLog });
}
