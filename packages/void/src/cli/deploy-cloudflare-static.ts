import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readBuildOutput } from '@cloudflare/build-output-utils';
import {
  activateCloudflareVersion,
  encodeCloudflareVersionMessage,
  parseRootWranglerConfig,
  readCloudflareTriggerConfig,
  readWranglerTopLevelString,
  renderCloudflareStaticEntry,
  stageCloudflareStaticAssets,
  writeCloudflareFrameworkDeployConfig,
  writeCloudflareStaticDeployConfig,
  assertExistingCloudflareConfig,
  previewStaticWorkerConfig,
} from '@void/deploy-cloudflare';
import { basename, dirname, join, relative, resolve } from 'pathslash';
import { analyzeApplicationSync } from '../application-analysis.ts';
import { analyzeApplication } from '../application-routing.ts';
import { edgeRulesNeedWorker, VOID_INTERNAL_WORKER_FIRST } from '../asset-routing.ts';
import { convertHeadersConfig } from '../config.ts';
import type { RoutingConfig, VoidConfig } from '../config.ts';
import { collectRevalidate, hasRevalidate } from '../isr-config.ts';
import { isPathInside } from '../path-inside.ts';
import { detectFramework } from '../plugin-inference.ts';
import type { DetectedFramework } from '../plugin-inference.ts';
import type { CloudflareQueueNames } from '../queues/cloudflare-names.ts';
import { hasEmailHandlers } from '../router/email.ts';
import { isPrivateProjectFile } from '../shared/cloudflare-asset-ignore.ts';
import { selectNativeVersionMetadataBinding } from '../shared/version-metadata.ts';
import { validateSsrEntry } from '../ssr/entry.ts';
import { prepareCfStaticBuildOutput } from './cf-build-output.ts';
import { createActiveSecretPinner } from './cf-version-runner.ts';
import { clearCloudflareCandidate } from './cloudflare-candidate.ts';
import type { CloudflareCandidateReceipt } from './cloudflare-candidate.ts';
import type { CloudflareChildReporter } from './cloudflare-child-report.ts';
import { readCloudflareLink } from './cloudflare-link.ts';
import type { CloudflareLink } from './cloudflare-link.ts';
import { requireFlagshipAppId } from './cloudflare-operations.ts';
import { checkCloudflarePreviewRequest, runCloudflareStaticPreview } from './cloudflare-preview.ts';
import { deduplicateGeneratedCompatibilityFlags } from './deploy-artifact-validation.ts';
import { deployPointerPath } from './deploy-binding-snapshot.ts';
import { buildOrExit, runDeployBuild } from './deploy-build.ts';
import { prepareExistingCloudflareDeployWithAuth } from './deploy-cloudflare-auth.ts';
import {
  discoverRootWranglerConfig,
  activateCloudflareVersionWithProgress,
  activeWorkflowVersionForRemoval,
  assertCloudflareDeployTargetUnchanged,
  cloudflareCandidateActivationOptions,
  confirmCloudflareDeployAuthentication,
  connectCloudflareDeployAccount,
  createCfActivationRunner,
  recordCloudflareActivation,
  reportCloudflareActivationFailure,
  describeCloudflareActivationError,
} from './deploy-cloudflare-helpers.ts';
import {
  generateDeployWrapperIfNeeded,
  resolveStaticDeployPreset,
  resolveStaticBuildCommand,
  hasNonPageBackend,
  resolveFullDeployBuildCommand,
  log,
} from './deploy-helpers.ts';
import { mergeAndLintRoutingRules } from './deploy-managed-events.ts';
import { DeployProgress, withDeployStep } from './deploy-progress.ts';
import { deriveWorkerName } from './deploy-resources.ts';
import { printDeployContext, printDeploySuccess, printDeploySummary } from './deploy-summary.ts';
import {
  scrubManagedDeployBuildMarkers,
  scrubWranglerAuthCredentials,
  deployChildEnv,
} from './deploy-transport.ts';
import type { RunDeployOptions, CloudflareDeployDeps } from './deploy-types.ts';
import { readGeneratedAssetHeadersFile } from './headers.ts';
import type { CliLogger } from './log-file.ts';
import { getErrorMessage } from './output.ts';
import { buildStaticManifest, readWranglerHtmlHandling } from './package.ts';
import { detectPreset } from './preset.ts';
import type { StaticPreset, FrameworkPreset } from './preset.ts';
import { deleteEnvVarCaseAware } from './provision.ts';
import type { AssetConfig, DeployManifest } from './types.ts';
import { readWranglerManagedQueueCleanupCandidates } from './wrangler.ts';

/** Default runtime date for static and framework Workers that set none. */
const DEFAULT_COMPATIBILITY_DATE = '2026-09-11';

/** Build the trusted Wrangler pointer for a framework that emits Worker files directly. */
export async function prepareCloudflareFrameworkArtifact(options: {
  root: string;
  nativeOutput?: string;
  configPath: string;
  accountId: string;
  workerName: string;
  voidConfig: VoidConfig;
  framework: DetectedFramework;
  preset: FrameworkPreset;
  requiredSecretNames?: ReadonlyArray<string>;
  ai?: { binding: string };
  browser?: { binding: string };
  preserveBindings?: boolean;
  cloudflareQueueNames?: CloudflareQueueNames;
}): Promise<void> {
  const { root, configPath, accountId, workerName, voidConfig, framework, preset, ai, browser } =
    options;
  const { requiredSecretNames = [], preserveBindings = false } = options;
  const native = options.nativeOutput
    ? (await readBuildOutput(options.nativeOutput)).workers.default
    : undefined;
  const workerDir = native?.bundleDir ?? join(root, preset.workerDir);
  const mainModule = native?.config.manifest?.mainModule ?? preset.workerMain;
  const workerMain = join(workerDir, mainModule);
  const assetsDirectory = join(root, preset.assetsDir);
  if (!existsSync(workerMain)) {
    throw new Error(
      `framework ${framework.name} did not emit its Worker entry at ${preset.workerDir}/${preset.workerMain}`,
    );
  }
  if (!native && !existsSync(assetsDirectory)) {
    throw new Error(
      `framework ${framework.name} did not emit its asset directory at ${preset.assetsDir}`,
    );
  }
  const analysis = analyzeApplicationSync(root, { config: voidConfig, environment: 'prod' });
  const crons = analysis.jobs;
  const queues = analysis.queues;
  const revalidate = collectRevalidate(voidConfig, null);
  const rootConfig = parseRootWranglerConfig(configPath);
  const versionMetadataBinding = selectNativeVersionMetadataBinding(rootConfig, {
    nativeBuild: true,
    preserveBindings,
  });
  await generateDeployWrapperIfNeeded(root, dirname(workerMain), basename(workerMain), {
    crons,
    queues,
    cloudflareQueueNames: options.cloudflareQueueNames,
    // Direct deployment applies migrations before upload; it does not need the
    // hosted platform's internal migration endpoint in its framework wrapper.
    hasMigrations: false,
    migrationDialect: analysis.dialect,
    readiness: true,
    versionMetadataBinding,
    ...(revalidate !== undefined &&
      hasRevalidate(revalidate) && {
        isr: {
          revalidate,
          queryAllowlist: voidConfig.routing?.revalidateQueryAllowlist,
        },
      }),
  });
  if (options.nativeOutput && native?.config.manifest) {
    // The wrapper adds JS modules. Let the native reader discover those and
    // keep the build's explicit types for Wasm, text and binary modules.
    const { mainModule, modules } = native.config.manifest;
    const { [mainModule]: _entry, ...additionalModules } = modules;
    writeFileSync(
      native.configPath,
      JSON.stringify({
        ...native.config,
        manifest: { type: 'partial', mainModule, modules: additionalModules },
      }),
    );
    const wrapped = (await readBuildOutput(options.nativeOutput)).workers.default;
    writeFileSync(wrapped.configPath, JSON.stringify(wrapped.config));
  }
  if (preset.cloudflareArtifact === 'vite-plugin') {
    return;
  }
  writeCloudflareFrameworkDeployConfig({
    configPath,
    deployPointerPath: deployPointerPath(root),
    name: workerName,
    accountId,
    main: relative(dirname(configPath), workerMain),
    assetsDirectory: relative(dirname(configPath), assetsDirectory),
    compatibilityDate:
      voidConfig.worker?.compatibility_date ??
      readWranglerTopLevelString(rootConfig, 'compatibility_date') ??
      DEFAULT_COMPATIBILITY_DATE,
    // The PostgreSQL and MySQL drivers need workerd's Node modules, as in a managed deploy.
    compatibilityFlags:
      analysis.dialect === 'sqlite'
        ? preset.cloudflareCompatibilityFlags
        : [...(preset.cloudflareCompatibilityFlags ?? []), 'nodejs_compat'],
    crons: [...new Set(crons.flatMap((job) => job.crons))],
    requiredSecrets: requiredSecretNames,
    versionMetadataBinding,
    ...(ai ? { ai: { ...ai, gateway: voidConfig.ai?.gateway } } : {}),
    ...(browser ? { browser } : {}),
    // Like the framework's own Cloudflare config, let Cloudflare serve built files and
    // prerendered pages without starting the Worker. Paths without a file still reach it through
    // `not_found_handling: 'none'`; the rule also keeps Void's internal paths on it. Read the
    // authored value: the generated config can still hold the `true` an older deploy wrote.
    runWorkerFirst: voidConfig.cloudflare?.assets?.run_worker_first ?? [
      ...VOID_INTERNAL_WORKER_FIRST,
    ],
    // Cloudflare serves any uploaded file without the Worker, so list every module Void adds here.
    ...(preset.workerDir === preset.assetsDir
      ? {
          assetsIgnore: [
            preset.workerMain,
            '_routes.json',
            // Vite names the job bundle `.js` in an ES module package, `.mjs` otherwise.
            ...['js', 'mjs'].flatMap((ext) => [`__original.${ext}`, `__void_handlers.${ext}`]),
            '__void_isr*.mjs',
            '__void_migration_handler*.mjs',
            '__void_runtime_entry*.mjs',
          ],
        }
      : {}),
  });
}

export function resolveCloudflareStaticPreset(
  root: string,
  voidConfig: VoidConfig,
  options: Pick<RunDeployOptions, 'dir' | 'spa'>,
): StaticPreset | null {
  const configured = resolveStaticDeployPreset(root, voidConfig, options);
  if (configured) {
    return {
      ...configured,
      buildCommand: resolveStaticBuildCommand(
        configured,
        voidConfig.inference?.build,
        Boolean(options.dir),
      ),
    };
  }
  // `static` and `spa` returned above, so a configured app type here means a Worker deploy.
  if (voidConfig.cloudflare?.main || detectFramework(root) || voidConfig.inference?.appType) {
    return null;
  }
  const detected = detectPreset(root, { spa: options.spa, strictBackend: true });
  return detected
    ? {
        ...detected,
        buildCommand: resolveStaticBuildCommand(detected, voidConfig.inference?.build, false),
      }
    : null;
}

/**
 * Resolve a Void Pages `output: "static"` app to the thin static edge worker
 * only when the same source-level conditions used by the managed deploy prove
 * that no request can require the application worker at runtime. Hybrid SSG
 * apps deliberately fall through to the normal Worker deploy path.
 */
export async function resolveCloudflareVoidStaticPreset(
  root: string,
  voidConfig: VoidConfig,
): Promise<StaticPreset | null> {
  if (voidConfig.output !== 'static') {
    return null;
  }

  const analysis = await analyzeApplication(root, { config: voidConfig, environment: 'prod' });
  const { paths, authEnabled, bindings, scan: routeScan } = analysis;
  if (!existsSync(paths.pagesDir) || validateSsrEntry(root, paths) !== null) {
    return null;
  }

  const pageScan = routeScan.pages;
  if (
    pageScan.pages.length === 0 ||
    !pageScan.pages.every(
      (page) =>
        page.shouldPrerender &&
        ((page.params.length === 0 && !page.catchAll) || page.hasGetPrerenderPaths),
    )
  ) {
    return null;
  }

  // The SAME predicate the managed path's fully-static optimization uses
  // (`hasNonPageBackend`), so the two static branches can never disagree on
  // whether an `email/` handler needs a worker: the thin static edge Worker
  // exports no `email()`, so inbound mail to a project routed there bounces.
  const hasRuntimeBackend =
    hasNonPageBackend({
      hasRoutes: routeScan.routes.length > 0,
      hasMiddleware: routeScan.middleware.length > 0,
      hasWebSockets: (routeScan.websockets?.length ?? 0) > 0,
      hasEmail: routeScan.email !== undefined && hasEmailHandlers(routeScan.email),
      authEnabled,
      hasLive: bindings.needsLive === true,
    }) ||
    analysis.jobs.length > 0 ||
    analysis.queues.length > 0 ||
    analysis.workflows.length > 0 ||
    paths.workerExports !== undefined;
  if (hasRuntimeBackend) {
    return null;
  }

  return {
    buildCommand: resolveFullDeployBuildCommand(root, voidConfig.inference?.build).command,
    outputDir: join(root, 'dist', 'client'),
    appType: 'static',
  };
}

export type StaticEdgeRouting = {
  assetConfig: AssetConfig;
  /** Rules the thin edge Worker applies. */
  entry: Pick<DeployManifest, 'alwaysUseHttps' | 'headerRules' | 'redirectRules' | 'fallbackRules'>;
  /** `_headers` text Cloudflare applies to asset responses itself. */
  assetHeaders: string | undefined;
};

/**
 * Route a static deploy around its thin edge Worker. Without edge rules that
 * Worker only answers `/__void/ready`, so Cloudflare serves every other request
 * from assets without starting it. The Void-generated `_headers` is not such a
 * rule: it only marks fingerprinted files immutable, which Cloudflare applies
 * itself. Any other rule keeps the Worker in front of every request.
 */
export function planStaticEdgeRouting(options: {
  outputDir: string;
  appType: StaticPreset['appType'];
  routing: RoutingConfig | undefined;
  htmlHandling: AssetConfig['html_handling'];
}): StaticEdgeRouting {
  const generatedHeaders = readGeneratedAssetHeadersFile(options.outputDir);
  const merged = mergeAndLintRoutingRules(options.outputDir, options.routing);
  const manifest = buildStaticManifest({
    appType: options.appType,
    alwaysUseHttps: options.routing?.alwaysUseHttps,
    hashedAssetsPrefix: 'assets',
    headerRules: merged.headerRules,
    redirectRules: merged.redirectRules,
    fallbackRules: merged.fallbackRules,
    notFound: options.routing?.notFound,
    html_handling: options.htmlHandling,
  });
  const assetConfig = manifest.assetConfig ?? { not_found_handling: 'none' };
  const entry = {
    alwaysUseHttps: manifest.alwaysUseHttps,
    headerRules: manifest.headerRules,
    redirectRules: manifest.redirectRules,
    fallbackRules: manifest.fallbackRules,
  };
  const userHeaderRules =
    generatedHeaders === undefined
      ? entry.headerRules
      : convertHeadersConfig(options.routing?.headers);
  if (edgeRulesNeedWorker({ ...entry, headerRules: userHeaderRules })) {
    return {
      assetConfig: { ...assetConfig, run_worker_first: true },
      entry,
      assetHeaders: undefined,
    };
  }
  return {
    assetConfig: { ...assetConfig, run_worker_first: [...VOID_INTERNAL_WORKER_FIRST] },
    entry: { ...entry, headerRules: undefined },
    assetHeaders: generatedHeaders,
  };
}

/**
 * Resolve symlinks and, on case-insensitive filesystems, the on-disk spelling. Folders that don't
 * exist yet, such as output the build has not written, keep their spelling below the deepest
 * folder that does.
 */
function realPathThroughMissing(path: string): string {
  const missing: Array<string> = [];
  let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(resolve(realpathSync.native(existing)), ...missing);
}

/**
 * Explain why a static output directory can't be deployed, or return null. Staging replaces
 * folders under `.void/deploy`, so output there would be deleted before it is copied, and output
 * that contains it would publish Void's local state. A project root would also publish files
 * such as package.json and .env. Real paths keep symlinks, case-insensitive spellings and aliases
 * such as /var and /private/var from hiding an overlap.
 */
export function findCloudflareStaticOutputProblem(root: string, outputDir: string): string | null {
  const output = realPathThroughMissing(outputDir);
  if (output === realPathThroughMissing(root)) {
    return (
      `deploy: the static site is the project root "${root}", so deploying it would publish ` +
      "package.json, .env files and .void as public assets. Move the site's files into a folder " +
      'such as public/ and deploy with `void deploy --dir public`.'
    );
  }
  const staging = join(root, '.void', 'deploy');
  const realStaging = realPathThroughMissing(staging);
  if (isPathInside(realStaging, output) || isPathInside(output, realStaging)) {
    return (
      `deploy: static output directory "${outputDir}" overlaps the staging directory ` +
      `"${staging}", which every deploy replaces. Point --dir or inference.outputDir at the ` +
      'built static folder, such as dist, outside .void.'
    );
  }
  return null;
}

export async function runCloudflareStaticDeploy(
  root: string,
  options: RunDeployOptions,
  voidConfig: VoidConfig,
  preset: StaticPreset,
  cliLog: CliLogger,
  deps: CloudflareDeployDeps,
  initialCloudflareLink: CloudflareLink | null,
  initialCloudflareCandidate: CloudflareCandidateReceipt | null,
  reporter: CloudflareChildReporter,
): Promise<void> {
  const exit = deps.exit ?? ((code: number): never => process.exit(code));
  // Void writes a static deploy's asset routing, so an app's own rules would be overwritten.
  if (voidConfig.cloudflare?.assets?.run_worker_first !== undefined) {
    log.error(
      'deploy: Void sets cloudflare.assets.run_worker_first for static deploys, so void.config.ts cannot set it. Remove it.',
    );
    return exit(1);
  }
  // Before any account call or file write, so a refused layout leaves nothing behind.
  const outputProblem = findCloudflareStaticOutputProblem(root, preset.outputDir);
  if (outputProblem) {
    log.error(outputProblem);
    return exit(1);
  }
  const configPath = discoverRootWranglerConfig(root);
  if (options.preview !== undefined) {
    const problem = checkCloudflarePreviewRequest({
      previewName: options.preview,
      rootConfig: parseRootWranglerConfig(configPath),
      configPath,
    });
    if (problem) {
      log.error(problem);
      return exit(1);
    }
  }
  const connection = await connectCloudflareDeployAccount({
    root,
    configPath,
    rootConfig: parseRootWranglerConfig(configPath),
    deps,
    persistAccount: !(options.reuseExistingWorker || initialCloudflareLink),
    readinessAccessOrigin: options.readinessAccessOrigin,
    reporter,
  });
  if (
    !connection ||
    !(await confirmCloudflareDeployAuthentication(
      connection,
      configPath,
      readWranglerTopLevelString(connection.rootConfig, 'name') ?? deriveWorkerName(root),
    ))
  ) {
    return exit(1);
  }
  const {
    apiBaseUrl,
    complianceRegion,
    usesCf,
    cfUploaderIsPinned,
    assertUploaderStillPinned,
    accountId,
    workersDevSubdomain,
    readinessAccessOrigin,
    runWrangler,
  } = connection;

  const flagshipAppId =
    (options.reuseExistingWorker || initialCloudflareLink) &&
    voidConfig.cloudflare?.flagship &&
    analyzeApplicationSync(root, { config: voidConfig, environment: 'prod' }).bindings.needsFlags
      ? requireFlagshipAppId(voidConfig.cloudflare)
      : undefined;
  const existingWorker = await prepareExistingCloudflareDeployWithAuth(
    {
      root,
      configPath,
      accountId,
      reuse: options.reuseExistingWorker,
      pinnedLink: initialCloudflareLink,
      runWrangler,
      readExistingWorker: deps.readExistingWorker,
      flagshipAppId,
    },
    assertUploaderStillPinned,
  );
  const pinnedHandoffLink = existingWorker ? readCloudflareLink(root) : null;
  if (existingWorker && !pinnedHandoffLink) {
    throw new Error('The pending Cloudflare handoff was not saved before deployment.');
  }
  const rootConfig = parseRootWranglerConfig(configPath);
  const workerName = readWranglerTopLevelString(rootConfig, 'name') ?? deriveWorkerName(root);
  let previousWorkflowVersionId: string | undefined;
  if (options.atomic) {
    try {
      previousWorkflowVersionId = await activeWorkflowVersionForRemoval(
        { runWrangler, configPath, workerName, accountId },
        deps.readExistingWorker,
      );
    } catch (error) {
      log.error(getErrorMessage(error));
      return exit(1);
    }
  }
  printDeployContext(
    workerName,
    options.preview === undefined ? 'Cloudflare' : `Cloudflare Preview ${options.preview}`,
  );
  const rootConfigBeforeBuild = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  // Timing starts after the account checks above, which can wait on the user's answers.
  const builds = Boolean(preset.buildCommand) && !options.skipBuild;
  const progress = DeployProgress.forCloudflare(root, { build: builds });
  if (preset.buildCommand && builds) {
    progress.start('build');
    const buildChildEnv = scrubManagedDeployBuildMarkers(
      scrubWranglerAuthCredentials(deployChildEnv(accountId, apiBaseUrl)),
    );
    deleteEnvVarCaseAware(buildChildEnv, 'NODE_ENV');
    buildChildEnv.NODE_ENV = 'production';
    const runStaticBuild =
      deps.runStaticBuild ??
      ((command: string, env: NodeJS.ProcessEnv) =>
        runDeployBuild({
          command,
          label: command,
          cwd: root,
          env,
          cliLog,
          usualMs: progress.usual('build'),
          step: progress.step(),
        }));
    const command = preset.buildCommand;
    await buildOrExit(() => runStaticBuild(command, buildChildEnv), exit);
  }
  progress.start('prepare');
  log.step(withDeployStep(progress, 'Preparing deployment...'));
  if (!existsSync(preset.outputDir)) {
    log.error(`deploy: Output directory '${preset.outputDir}' not found. Run the build first.`);
    return exit(1);
  }
  if (!assertUploaderStillPinned()) {
    return exit(1);
  }
  const rootConfigAfterBuild = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  if (rootConfigAfterBuild !== rootConfigBeforeBuild) {
    log.error(
      [
        'deploy: the root Wrangler config changed during the static build.',
        'Refusing to upload a config rewritten by project build code. Restore the config and retry.',
      ].join('\n'),
    );
    return exit(1);
  }

  const edgeRouting = planStaticEdgeRouting({
    outputDir: preset.outputDir,
    appType: preset.appType,
    routing: voidConfig.routing,
    htmlHandling: readWranglerHtmlHandling(rootConfig),
  });
  // A preview stages apart from production: its config drops the bindings, and a production
  // deploy running at the same time in this folder must never upload the preview's config.
  const stagingDirectory = join(
    root,
    '.void',
    'deploy',
    options.preview === undefined ? 'cloudflare' : 'cloudflare-preview',
  );
  const entryPath = join(stagingDirectory, 'static-edge.mjs');
  mkdirSync(dirname(entryPath), { recursive: true });

  // Write the static config separately so the root config, with its Worker-only bindings and
  // comments, stays untouched for a later switch back to a Worker app.
  const staticConfigPath = join(dirname(entryPath), 'wrangler-static.json');
  // A preview gets none of the Worker's bindings, vars or migrations.
  writeFileSync(
    staticConfigPath,
    `${JSON.stringify(options.preview === undefined ? rootConfig : previewStaticWorkerConfig(rootConfig), null, 2)}\n`,
    { mode: 0o600 },
  );
  writeCloudflareStaticDeployConfig({
    configPath: staticConfigPath,
    name: workerName,
    accountId,
    main: relative(dirname(staticConfigPath), entryPath),
    assetsDirectory: relative(dirname(staticConfigPath), preset.outputDir),
    compatibilityDate:
      voidConfig.worker?.compatibility_date ??
      readWranglerTopLevelString(rootConfig, 'compatibility_date') ??
      DEFAULT_COMPATIBILITY_DATE,
    assetConfig: edgeRouting.assetConfig,
  });
  deduplicateGeneratedCompatibilityFlags(staticConfigPath, configPath);
  const staticConfig = parseRootWranglerConfig(staticConfigPath);
  const versionMetadataBinding = selectNativeVersionMetadataBinding(staticConfig, {
    nativeBuild: true,
    preserveBindings: existingWorker !== null,
  });
  if (versionMetadataBinding && staticConfig.version_metadata === undefined) {
    writeFileSync(
      staticConfigPath,
      `${JSON.stringify({ ...staticConfig, version_metadata: { binding: versionMetadataBinding } }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  writeFileSync(
    entryPath,
    renderCloudflareStaticEntry({
      runtimeImport: 'void/edge',
      ...edgeRouting.entry,
      versionMetadataBinding,
    }),
  );

  if (existingWorker) {
    assertExistingCloudflareConfig(
      existingWorker,
      parseRootWranglerConfig(staticConfigPath),
      true,
      [],
      flagshipAppId,
    );
  }

  const stagedAssetsDirectory = join(stagingDirectory, 'assets');
  stageCloudflareStaticAssets({
    sourceDirectory: preset.outputDir,
    destinationDirectory: stagedAssetsDirectory,
    headers: edgeRouting.assetHeaders,
    // Wrangler uploads everything its own ignore rules allow, which don't cover these.
    exclude: isPrivateProjectFile,
  });

  const queueConsumerCleanup = readWranglerManagedQueueCleanupCandidates(configPath);
  assertCloudflareDeployTargetUnchanged({
    root,
    existingWorker,
    pinnedHandoffLink,
    initialCloudflareCandidate,
    accountId,
    workerName,
  });
  if (usesCf && !cfUploaderIsPinned()) {
    return exit(1);
  }
  const message =
    options.preview === undefined
      ? encodeCloudflareVersionMessage([], {
          ...readCloudflareTriggerConfig(staticConfigPath, configPath),
          ...(existingWorker ? { preserve: true } : {}),
        })
      : '';
  const cfOutput = usesCf
    ? await prepareCfStaticBuildOutput({
        projectRoot: root,
        configPath: staticConfigPath,
        assetsDirectory: stagedAssetsDirectory,
        accountId,
        isPreview: options.preview !== undefined,
      })
    : null;
  if (!cfOutput && usesCf) {
    log.error('deploy: cf could not prepare the static Worker for deployment.');
    return exit(1);
  }
  const activationRunner = createCfActivationRunner({
    root,
    cfOutput,
    accountId,
    apiBaseUrl,
    workerName,
    configPath: staticConfigPath,
    runWrangler,
    cfUploaderIsPinned,
    verifyCompatibilityRunner: assertUploaderStillPinned,
    reporter,
  });
  const typeLabel = preset.appType === 'spa' ? 'Static SPA' : 'Static Site';
  // A Preview uploads without activating, so it is neither estimated nor saved.
  progress.start('publish');
  if (options.preview !== undefined) {
    log.step(withDeployStep(progress, `Deploying Preview ${options.preview}...`));
    return runCloudflareStaticPreview({
      runWrangler: activationRunner,
      cfOutput,
      workerName,
      previewName: options.preview,
      accountId,
      configPath,
      staticConfigPath,
      verifyUploader: cfOutput ? cfUploaderIsPinned : assertUploaderStillPinned,
      typeLabel,
      writeResult: options.writeResult,
      reporter,
      cliLog,
      exit,
    });
  }
  const execution = await activateCloudflareVersionWithProgress(
    deps.activateVersion ?? activateCloudflareVersion,
    {
      ...cloudflareCandidateActivationOptions({
        root,
        rootConfigPath: configPath,
        uploadConfigPath: staticConfigPath,
        accountId,
        apiBaseUrl,
        complianceRegion,
        workerName,
        workersDevSubdomain,
        readinessAccessOrigin,
        runWrangler,
        readExistingWorker: deps.readExistingWorker,
        existingWorker,
        pinnedHandoffLink,
        initialCloudflareCandidate,
        assertUploaderStillPinned,
        approvedKv: [],
        staticAssetsBinding: 'ASSETS',
        previousWorkflowVersionId,
        queueConsumerCleanup,
      }),
      runWrangler: activationRunner,
      verifyUploader: cfOutput ? cfUploaderIsPinned : assertUploaderStillPinned,
      readinessAttempts: options.readinessAttempts,
      requireVersionMetadata: existingWorker === null || versionMetadataBinding !== undefined,
      requirePreviewForReadiness: existingWorker !== null && versionMetadataBinding === undefined,
      message,
      assetsDirectoryOverride: stagedAssetsDirectory,
      ...(options.atomic
        ? {
            atomic: true,
            pinActiveSecrets: createActiveSecretPinner({
              output: cfOutput,
              handoffPending: false,
              requiredNames: [],
            }),
          }
        : {}),
    },
    progress,
  ).finally(() => cfOutput?.dispose());
  if (!execution.ok) {
    if (
      execution.reason === 'atomic-readiness-failed' ||
      execution.reason === 'atomic-readiness-access-denied'
    ) {
      clearCloudflareCandidate(root);
    }
    await reportCloudflareActivationFailure(
      reporter,
      await describeCloudflareActivationError(execution, { accountId, configPath, runWrangler }),
      execution,
    );
    return exit(1);
  }
  recordCloudflareActivation({
    root,
    configPath,
    accountId,
    workerName,
    existingWorker,
    queueConsumerCleanup,
    execution,
    cliLog,
  });
  progress.save();
  printDeploySummary({ workerName, typeLabel, timing: progress.timing() }, execution.previewUrl);
  printDeploySuccess();
}
