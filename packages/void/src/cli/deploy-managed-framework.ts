import { existsSync } from 'node:fs';
import { join } from 'pathslash';
import { analyzeApplicationSync } from '../application-analysis.ts';
import type { VoidConfig } from '../config.ts';
import { collectRevalidate } from '../isr-config.ts';
import type { DetectedFramework } from '../plugin-inference.ts';
import { buildEnv } from '../shared/untrusted-env.ts';
import type { PlatformClient, ProjectSubdomains } from './client.ts';
import { buildOrExit, runDeployBuild } from './deploy-build.ts';
import { assertDeploySchemaDriftFree } from './deploy-drift.ts';
import {
  log,
  generateDeployWrapperIfNeeded,
  resolveDeployWranglerCompat,
  validateDeployMigrations,
  assertEnvSchemaValid,
  ensureManagedHyperdrive,
  toManifestSchedulesAndQueues,
} from './deploy-helpers.ts';
import {
  mergeAndLintRoutingRules,
  warnIgnoredNotFoundForFramework,
  streamDirectR2Deploy,
  warnUnpublishedRouting,
} from './deploy-managed-events.ts';
import { DeployProgress, withDeployEstimate } from './deploy-progress.ts';
import { printDeploySecurityNotice } from './deploy-security-notice.ts';
import { printDeploySuccess, printDeploySummary } from './deploy-summary.ts';
import { MANAGED_DEPLOY_BUILD_ENV } from './deploy-transport.ts';
import type { GitDeployMetadata } from './git-metadata.ts';
import type { CliLogger } from './log-file.ts';
import { resolveManagedCloudflareSettings } from './managed-cloudflare-support.ts';
import { createSpinner } from './output.ts';
import { collectAndHashAssets, buildFrameworkManifest, collectWorkerFiles } from './package.ts';
import { formatProjectCommand, resolveProjectCommand } from './preset.ts';
import type { FrameworkPreset } from './preset.ts';
import type { ProjectConfig } from './project.ts';
import type { DeployManifest } from './types.ts';
import type { WrapperFeatures } from './wrapper.ts';
import { needsWrapper, bundleEntry, cleanupWrapper } from './wrapper.ts';

/**
 * Class B/C framework deploy: build with framework CLI, package with preset output paths.
 */
export async function runFrameworkDeploy(
  root: string,
  config: ProjectConfig,
  client: PlatformClient,
  detected: DetectedFramework,
  fwPreset: FrameworkPreset,
  voidConfig: VoidConfig,
  skipBuild?: boolean,
  gitMetadata?: GitDeployMetadata,
  cliLog?: CliLogger,
  skipMigrations?: boolean,
  assertCloudflareBindingsProvided?: (manifest: DeployManifest) => void,
  /** Set when `routing.subdomains` is on. */
  subdomains?: ProjectSubdomains,
): Promise<void> {
  log.info(`${detected.name} framework deploy`);
  cliLog?.info('deploy_mode', { mode: 'framework', framework: detected.name });

  // Before the build: an older platform refuses this app's manifest only after the upload starts.
  const preBuildBindings = analyzeApplicationSync(root, {
    config: voidConfig,
    environment: 'prod',
  }).bindings;
  for (const { platform } of resolveManagedCloudflareSettings(voidConfig, preBuildBindings)) {
    await client.requireCapability(platform.capability, platform.unavailable);
  }
  if (preBuildBindings.needsFlags) {
    await client.requireFlagsSupport();
  }

  const progress = DeployProgress.forProject(client.apiUrl, config.projectId, {
    build: !skipBuild,
  });
  const buildCmd = voidConfig.inference?.build ?? formatProjectCommand(root, fwPreset.buildCommand);
  if (!skipBuild) {
    progress.start('build');
    await buildOrExit(
      () =>
        runDeployBuild({
          command:
            voidConfig.inference?.build ?? resolveProjectCommand(root, fwPreset.buildCommand),
          label: buildCmd,
          cwd: root,
          env: buildEnv({ ...MANAGED_DEPLOY_BUILD_ENV }, { localBinRoot: root }),
          cliLog,
          usualMs: progress.usual('build'),
          step: progress.step(),
        }),
      (code) => process.exit(code),
    );
  } else {
    cliLog?.info('build_skipped', { reason: 'skipBuild' });
  }
  // Everything from here to the change check, including the wrapper and analysis.
  progress.start('check');

  const workerDir = join(root, fwPreset.workerDir);
  const assetsDir = join(root, fwPreset.assetsDir);
  const frameworkAssetIgnorePatterns =
    fwPreset.workerDir === fwPreset.assetsDir && fwPreset.workerMain === '_worker.js'
      ? [`/${fwPreset.workerMain}`, '/_routes.json']
      : [];

  // Merge framework-generated `_headers` / `_redirects` + void.config.ts routing rules.
  // Netlify-symmetric phases:
  //   - `_redirects` `200!` + routing.rewrites  → redirectRules (always-fires)
  //   - `_redirects` `200`  + routing.fallbacks → fallbackRules (asset-miss only)
  const { headerRules, redirectRules, fallbackRules } = mergeAndLintRoutingRules(
    assetsDir,
    voidConfig.routing,
  );

  // Warn before the packaging spinner starts.
  warnIgnoredNotFoundForFramework(voidConfig.routing?.notFound, detected.name);

  if (!existsSync(workerDir)) {
    throw new Error(
      `deploy: Worker output '${fwPreset.workerDir}' not found. Run '${buildCmd}' first.`,
    );
  }

  // Resolve the same application requirements consumed by build and native planning.
  const analysis = analyzeApplicationSync(root, { config: voidConfig, environment: 'prod' });
  const { paths, bindings, authEnabled, dialect } = analysis;

  if (authEnabled) {
    throw new Error(
      "deploy: Void-managed Better Auth is only supported in Void apps. Use Better Auth's official integration for this framework instead.",
    );
  }
  if (bindings.needsLive) {
    throw new Error('deploy: void/live is currently supported in Void apps only.');
  }

  assertDeploySchemaDriftFree(root, dialect);

  // Validate migrations before the Hyperdrive check so migrations can gate provisioning.
  const validatedMigrations = validateDeployMigrations(
    paths.migrationsDir,
    analysis.migrations,
    dialect,
    paths.sourceRelative,
  );

  // The build can write env.ts or make a key required, so check the final schema before Hyperdrive
  // and the upload.
  await assertEnvSchemaValid(root, client, config.projectId, voidConfig.worker?.vars);

  // Pre-deploy: ensure Hyperdrive is provisioned for external SQL projects.
  if (dialect !== 'sqlite' && analysis.needsDatabase) {
    await ensureManagedHyperdrive(client, config.projectId, dialect);
  }

  const rawJobs = analysis.jobs;
  const rawQueues = analysis.queues;
  const originalEntry = join(workerDir, fwPreset.workerMain);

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

  let actualWorkerDir = workerDir;
  let actualWorkerMain = fwPreset.workerMain;

  // Bundle when the framework leaves bare imports unbundled (e.g. SvelteKit).
  if (fwPreset.bundle) {
    log.step('Bundling worker...');
    const bundleResult = await bundleEntry(root, originalEntry);
    actualWorkerDir = bundleResult.outputDir;
    actualWorkerMain = bundleResult.entryFilename;
    log.info('Worker bundled');
  }

  // Wrap in place, without re-bundling.
  const wrapped = needsWrapper(wrapperFeatures);
  if (wrapped) {
    log.step('Generating wrapper...');
    await generateDeployWrapperIfNeeded(root, actualWorkerDir, actualWorkerMain, wrapperFeatures);
    log.info('Wrapper generated');
  }

  // Read compat settings from the original workerDir: bundleEntry() may move
  // actualWorkerDir to a temporary output without the generated wrangler.json.
  const wranglerCompat = resolveDeployWranglerCompat(root, voidConfig, workerDir, {
    dialect,
    framework: true,
  });

  const revalidate = collectRevalidate(voidConfig, null);
  const prerender = voidConfig.routing?.isr === false ? undefined : voidConfig.routing?.prerender;

  const { schedules, queues } = toManifestSchedulesAndQueues(rawJobs, rawQueues);

  const s = withDeployEstimate(createSpinner(), progress);
  const onProgress = (msg: string) => s.message(msg);

  // Preflight: hash assets and check which ones changed. The upload reads
  // the needed ones from `assetPaths` and checks they still match.
  s.start('Checking for changes...');
  cliLog?.info('preflight_start', { dir: assetsDir });
  const { assetManifest, assetPaths } = await collectAndHashAssets(assetsDir, onProgress, {
    ignorePatterns: frameworkAssetIgnorePatterns,
    hashedAssetsPrefix: fwPreset.hashedAssetsPrefix,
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
    mode: 'framework',
    framework: detected.name,
  });
  const packageStartedAt = Date.now();
  const packageOptions = {
    bindingNames: analysis.bindingNames,
    compatibilityDate: wranglerCompat?.compatibilityDate,
    compatibilityFlags: wranglerCompat?.compatibilityFlags,
    cpuMs: voidConfig.worker?.limits?.cpu_ms,
  };

  const manifest = buildFrameworkManifest({
    frameworkName: detected.name,
    alwaysUseHttps: voidConfig.routing?.alwaysUseHttps,
    subdomains: Boolean(subdomains),
    storage: voidConfig.storage,
    cloudflareSettings: resolveManagedCloudflareSettings(voidConfig, bindings),
    database: typeof voidConfig.database === 'object' ? voidConfig.database : undefined,
    workerMain: actualWorkerMain,
    bindings,
    migrations: validatedMigrations,
    schedules,
    queues,
    revalidate,
    revalidateQueryAllowlist: voidConfig.routing?.revalidateQueryAllowlist,
    prerender,
    vars: voidConfig.worker?.vars,
    // Not `routing.notFound`; see `warnIgnoredNotFoundForFramework`.
    assetConfig: { not_found_handling: 'none' },
    packageOptions,
    hashedAssetsPrefix: fwPreset.hashedAssetsPrefix ?? 'assets',
    headerRules,
    redirectRules,
    fallbackRules,
    dialect,
  });
  if (wrapped) {
    manifest.workerReadiness = true;
  }
  if (skipMigrations) {
    manifest.migrationMode = 'skip';
  }
  const workerFiles = collectWorkerFiles(actualWorkerDir);
  cliLog?.info('package_end', {
    mode: 'framework',
    durationMs: Date.now() - packageStartedAt,
  });

  // Migration SQL bytes ride along inside the worker bundle (compiled in
  // by the framework via `runtime/db/migrations`); the deploy body only
  // needs `manifest.migrations.pending` so the platform knows to invoke
  // the worker's `/__void/migrate` endpoint after dispatch.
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
      prerenderedPages: prerender?.length,
      revalidate,
      framework: detected.name,
      timing: progress.timing(),
    },
    result.url,
  );

  // Clean up generated wrapper files
  cleanupWrapper(root);

  warnUnpublishedRouting(result);
  printDeploySuccess(result.published !== false);
  await printDeploySecurityNotice({ client, ...config, deploymentId: result.deployment, cliLog });
}
