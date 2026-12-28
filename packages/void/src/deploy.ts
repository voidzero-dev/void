import { existsSync, readFileSync } from 'node:fs';
import { createDeployArtifact } from '@void/deploy-core';
import type { DeployArtifact, DeployManifest } from '@void/deploy-core';
import { resolve, join } from 'pathslash';
import { analyzeApplication } from './application-routing.ts';
import { hasApiRoutes, hasDocumentRoutes } from './asset-routing.ts';
import { resolveDistDir, resolveWorkerDirName } from './cli/build-output-dir.ts';
import { prepareCfBuildOutput as prepareInternalCfBuildOutput } from './cli/cf-build-output.ts';
import { assertDeploySchemaDriftFree } from './cli/deploy-drift.ts';
import {
  resolveDeployedAssetConfig,
  resolveDeployWorkerMain,
  resolveDeployWranglerCompat,
  assertWorkerMainUploaded,
  validateDeployMigrations,
  toManifestSchedulesAndQueues,
  resolveStaticDeployPreset,
  resolveManagedSandboxConfig,
} from './cli/deploy-helpers.ts';
import { mergeAndLintRoutingRules } from './cli/deploy-managed-events.ts';
import { assembleVoidManifest } from './cli/deploy-managed-static.ts';
import {
  findRefusedManagedCloudflareKeys,
  checkManagedCloudflareBindings,
  managedCloudflareLeftoverNote,
  managedCloudflareRefusal,
  managedCloudflareSkipNotes,
  managedRunWorkerFirstRefusal,
  managedVoidConfig,
} from './cli/managed-cloudflare-config.ts';
import { resolveManagedCloudflareSettings } from './cli/managed-cloudflare-support.ts';
import { buildStaticManifest, collectAndHashAssets, collectWorkerFiles } from './cli/package.ts';
import { detectPreset } from './cli/preset.ts';
import { findStaticOutputProblem } from './cli/static-output.ts';
import { resolveAppLiveBindingConfig } from './cli/wrangler.ts';
import { readHashedAssetsPrefix } from './client-asset-manifest.ts';
import { readConfig, isNodeTarget } from './config.ts';
import { collectRevalidate } from './isr-config.ts';
import { appCallTargets, frameworkAppCallsRefusal } from './router/app-callers.ts';
import { hasEmailHandlers } from './router/email.ts';
import { deployedAppCalls } from './shared/built-app-calls.ts';
import { listPageMiddleware, readBuiltMiddleware } from './shared/built-middleware.ts';
import { hasWorkerReadiness } from './shared/worker-readiness.ts';
import { validateSsrEntry } from './ssr/entry.ts';
import { managedWorkflowDefinitions } from './workflows/config.ts';
import { FRAMEWORK_WORKFLOWS_ERROR } from './workflows/platform.ts';

/**
 * A disposable Cloudflare Build Output directory. Experimental: it follows Cloudflare's draft
 * Build Output format, which can change between Void releases.
 */
export type CfBuildOutput = {
  directory: string;
  /** The input's static assets, when the Worker has any. */
  assetsDirectory?: string;
  dispose(): Promise<void>;
};

export type PrepareCfBuildOutputOptions = {
  /** The app's package root. Defaults to the input directory. */
  projectRoot?: string | undefined;
  /** The Cloudflare account the build must target. */
  accountId?: string | undefined;
  /** The Vite build mode. Native output must match it; legacy output defaults to production. */
  mode?: string | undefined;
};

/**
 * Convert an existing Cloudflare Worker build into a disposable Cloudflare Build Output directory.
 * Experimental. Returns null for an unsupported build or a conflicting account or mode.
 */
export async function prepareCfBuildOutput(
  directory: string,
  options: PrepareCfBuildOutputOptions = {},
): Promise<CfBuildOutput | null> {
  const prepared = await prepareInternalCfBuildOutput(
    directory,
    options.accountId,
    options.mode,
    options.projectRoot,
  );
  // A fresh object keeps internal deploy state off the public result.
  return (
    prepared && {
      directory: prepared.directory,
      ...(prepared.assetsDirectory ? { assetsDirectory: prepared.assetsDirectory } : {}),
      dispose: prepared.dispose,
    }
  );
}

export type PreparedDeployArtifact = {
  artifact: DeployArtifact;
  /** Static asset bytes keyed by URL path, encoded as base64. */
  assets: Record<string, string>;
  /**
   * Human-readable notices about the app's configuration, such as `cloudflare` settings a Void
   * platform skips. Settings it cannot honor throw instead.
   */
  warnings: Array<string>;
};

export type PrepareDeployArtifactOptions = {
  /**
   * Whether the platform that the artifact is for has `filesFirst` in its `GET /capabilities`. It then
   * sends files without starting the app. Without this, every file starts the app, as an older
   * platform needs, and an SPA with `routing.fallbacks` sends `index.html` as a file for every other
   * missing URL, with the header rules of `/`.
   */
  filesFirst?: boolean | undefined;
};

/** Package an already-built app for managed deployment, without platform credentials. */
export async function prepareDeployArtifact(
  root: string = process.cwd(),
  options: PrepareDeployArtifactOptions = {},
): Promise<PreparedDeployArtifact> {
  root = resolve(root);
  const authoredConfig = readConfig(root);
  if (isNodeTarget(authoredConfig.target) || authoredConfig.output === 'static') {
    throw new Error('Artifact preparation requires a Void Cloudflare Worker build.');
  }
  const refusal =
    managedCloudflareRefusal(findRefusedManagedCloudflareKeys(authoredConfig)) ??
    managedRunWorkerFirstRefusal(authoredConfig) ??
    frameworkAppCallsRefusal(root, authoredConfig);
  if (refusal) {
    throw refusal;
  }
  const config = managedVoidConfig(authoredConfig);
  function warningsFor(manifest: DeployManifest): Array<string> {
    const { unprovided, leftovers } = checkManagedCloudflareBindings(config, manifest);
    const error = managedCloudflareRefusal(unprovided);
    if (error) {
      throw error;
    }
    const leftoverNote = managedCloudflareLeftoverNote(leftovers);
    return [...managedCloudflareSkipNotes(config), ...(leftoverNote ? [leftoverNote] : [])];
  }
  let preset = resolveStaticDeployPreset(root, config);
  let analysis: Awaited<ReturnType<typeof analyzeApplication>> | undefined;
  if (!preset) {
    analysis = await analyzeApplication(root, { config, environment: 'prod' });
    if (
      !config.inference?.appType &&
      !analysis.framework &&
      !analysis.durableObjects.length &&
      !analysis.workflows.length &&
      !analysis.websockets.length &&
      !Object.values(analysis.bindings).some(Boolean)
    ) {
      preset = detectPreset(root, { strictBackend: true });
    }
  }
  if (preset) {
    const outputProblem = findStaticOutputProblem(root, preset.outputDir);
    if (outputProblem) {
      throw new Error(outputProblem);
    }
    if (!existsSync(preset.outputDir)) {
      throw new Error('Static build output is missing. Run the app build first.');
    }
    const rules = mergeAndLintRoutingRules(preset.outputDir, config.routing);
    const { assetManifest, assetPaths } = await collectAndHashAssets(preset.outputDir);
    if (!assetPaths.size) {
      throw new Error('Static build output is empty. Run the app build first.');
    }
    const manifest = buildStaticManifest({
      appType: preset.appType,
      alwaysUseHttps: config.routing?.alwaysUseHttps,
      subdomains: config.routing?.subdomains,
      hashedAssetsPrefix: readHashedAssetsPrefix(preset.outputDir),
      notFound: config.routing?.notFound,
      sendsFilesFirst: options.filesFirst,
      ...rules,
    });
    return {
      artifact: createDeployArtifact({ manifest, assetManifest }),
      assets: Object.fromEntries(
        [...assetPaths].map(([path, file]) => [path, readFileSync(file).toString('base64')]),
      ),
      warnings: warningsFor(manifest),
    };
  }
  analysis ??= await analyzeApplication(root, { config, environment: 'prod' });
  if (analysis.framework && analysis.workflows.length) {
    throw new Error(FRAMEWORK_WORKFLOWS_ERROR);
  }
  // A Sandbox ships as a reference to its pushed platform image; preparation never builds one.
  const sandboxConfig = resolveManagedSandboxConfig(root, config, {
    isFrameworkMode: analysis.framework !== null && analysis.framework !== undefined,
    needsSandbox: analysis.bindings.needsSandbox,
  });
  if (analysis.framework && analysis.bindings.needsLive) {
    throw new Error('void/live is currently supported in Void apps only.');
  }
  if (config.routing?.prerender?.length || config.remote) {
    throw new Error(
      'Artifact preparation requires a build without remote data or deploy-time prerendering.',
    );
  }
  const dist = resolveDistDir(root);
  const workerDir = join(dist, resolveWorkerDirName(dist));
  const clientDir = join(dist, 'client');
  const { paths, dialect, bindings, authEnabled, scan } = analysis;
  const { gate, webSockets: websockets } = deployedAppCalls(workerDir, analysis);
  const builtMiddleware = readBuiltMiddleware(workerDir);
  const liveConfig = bindings.needsLive
    ? resolveAppLiveBindingConfig(root, analysis, sandboxConfig?.className)
    : undefined;
  assertDeploySchemaDriftFree(root, dialect);
  const migrations = validateDeployMigrations(
    paths.migrationsDir,
    analysis.migrations,
    dialect,
    paths.sourceRelative,
  );
  const { schedules, queues } = toManifestSchedulesAndQueues(analysis.jobs, analysis.queues);
  const pages = existsSync(paths.pagesDir);
  const ssr = Boolean(validateSsrEntry(root, paths)) || pages;
  const compat = resolveDeployWranglerCompat(root, config, workerDir, {
    authEnabled,
    dialect,
    needsSandbox: bindings.needsSandbox,
  });
  const workerMain = resolveDeployWorkerMain(config, workerDir);
  const workerFiles = collectWorkerFiles(workerDir);
  if (!workerFiles.size) {
    throw new Error('Worker build output is missing. Run the app build first.');
  }
  assertWorkerMainUploaded(workerFiles, workerMain);
  const rules = mergeAndLintRoutingRules(clientDir, config.routing);
  const manifest = assembleVoidManifest(
    pages ? scan.pages : null,
    false,
    {
      bindings,
      cloudflareSettings: resolveManagedCloudflareSettings(config, bindings),
      alwaysUseHttps: config.routing?.alwaysUseHttps,
      subdomains: config.routing?.subdomains,
      storage: config.storage,
      database: typeof config.database === 'object' ? config.database : undefined,
      vars: config.worker?.vars,
      hasEmailHandlers: scan.email !== undefined && hasEmailHandlers(scan.email),
      migrations,
      schedules,
      queues,
      dialect,
      webSockets: websockets,
      durableObjects: analysis.durableObjects,
      workflows: managedWorkflowDefinitions(config.cloudflare, analysis.workflows),
      apps: appCallTargets(config),
      appCallGate: gate,
      ssr:
        ssr ||
        scan.routes.length > 0 ||
        scan.middleware.length > 0 ||
        websockets.length > 0 ||
        authEnabled,
      revalidate: collectRevalidate(config, pages ? scan.pages : null),
      pageMiddleware: builtMiddleware && listPageMiddleware(builtMiddleware),
      assetConfig: resolveDeployedAssetConfig(workerDir, options.filesFirst === true, {
        isSsr: ssr,
        hasPages: pages,
        hasApiRoutes: hasApiRoutes(scan.routes) || hasApiRoutes(websockets) || authEnabled,
        hasDocumentRoutes: hasDocumentRoutes(scan.routes),
        hasMiddleware: scan.middleware.length > 0,
        hasWebSockets: hasDocumentRoutes(websockets),
        authEnabled,
        liveEnabled: liveConfig !== undefined,
        notFound: config.routing?.notFound,
      }),
      options: {
        bindingNames: analysis.bindingNames,
        compatibilityDate: compat?.compatibilityDate,
        compatibilityFlags: compat?.compatibilityFlags,
        cpuMs: config.worker?.limits?.cpu_ms,
        workerMain,
        ...(sandboxConfig && { sandbox: sandboxConfig }),
        ...(liveConfig && { live: liveConfig }),
        revalidateQueryAllowlist: config.routing?.revalidateQueryAllowlist,
      },
      sendsFilesFirst: options.filesFirst,
      ...rules,
    },
    config.routing?.revalidate,
    config.routing?.isr !== false,
  );
  if (hasWorkerReadiness(workerDir, workerMain ?? 'index.js', workerFiles)) {
    manifest.workerReadiness = true;
  }
  const { assetManifest, assetPaths } = await collectAndHashAssets(clientDir);
  return {
    artifact: createDeployArtifact({
      manifest,
      assetManifest,
      workerFiles: Object.fromEntries(
        [...workerFiles].map(([path, bytes]) => [path, bytes.toString('base64')]),
      ),
    }),
    assets: Object.fromEntries(
      [...assetPaths].map(([path, file]) => [path, readFileSync(file).toString('base64')]),
    ),
    warnings: warningsFor(manifest),
  };
}
