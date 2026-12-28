import { existsSync } from 'node:fs';
import { readHashedAssetsPrefix } from '../client-asset-manifest.ts';
import type { NotFoundHandling, RoutingConfig } from '../config.ts';
import { collectPages } from '../isr-config.ts';
import type { PageScanResult } from '../pages/types.ts';
import { buildEnv } from '../shared/untrusted-env.ts';
import type { PlatformClient, ProjectSubdomains } from './client.ts';
import { buildOrExit, runDeployBuild } from './deploy-build.ts';
import {
  mergeAndLintRoutingRules,
  streamDirectR2Deploy,
  warnUnpublishedRouting,
} from './deploy-managed-events.ts';
import { DeployProgress, withDeployEstimate } from './deploy-progress.ts';
import { printDeploySecurityNotice } from './deploy-security-notice.ts';
import { printDeploySuccess, printDeploySummary } from './deploy-summary.ts';
import { MANAGED_DEPLOY_BUILD_ENV } from './deploy-transport.ts';
import type { GitDeployMetadata } from './git-metadata.ts';
import type { CliLogger } from './log-file.ts';
import { createSpinner } from './output.ts';
import { collectAndHashAssets, buildVoidManifest, buildStaticManifest } from './package.ts';
import type { StaticPreset } from './preset.ts';
import type { ProjectConfig } from './project.ts';
import { findBuiltStaticOutput, findStaticOutputProblem } from './static-output.ts';
import type { DeployManifest, DevRedirectRule, HeaderRule } from './types.ts';

/**
 * Assemble the Void deploy manifest, deriving the route-aware ISR `pages` table
 * from the page scan. This is the single production seam that forwards
 * `pageScan` → `manifest.pages`; `runFullDeploy` calls it so the wiring is
 * exercised (and regression-guarded) by a unit test.
 *
 * `pages` is a Void pages-mode concept. In framework mode (Class-A frameworks
 * routed through `runFullDeploy`) we must NOT emit it — the framework owns its
 * own routing/ISR — so `isFrameworkMode` suppresses the table.
 */
export function assembleVoidManifest(
  pageScan: PageScanResult | null,
  isFrameworkMode: boolean,
  opts: Parameters<typeof buildVoidManifest>[0],
  revalidateConfig?: number | Record<string, number>,
  isrEnabled = true,
): DeployManifest {
  return buildVoidManifest({
    ...opts,
    ...(isrEnabled ? {} : { revalidate: undefined, prerender: undefined }),
    // Bake each page's BUILD-time ISR TTL (3-state) from its own `export const
    // revalidate` first, then a global-NUMBER `routing.revalidate`. A page under
    // an OBJECT config bakes NO TTL (inherit-eligible) — see `collectPages`.
    pages: isFrameworkMode ? undefined : collectPages(pageScan, revalidateConfig, isrEnabled),
    // Ship the RAW per-path OBJECT config alongside so dispatch can resolve those
    // inherit-eligible pages against the ACTUAL request path (honoring per-path
    // `0` opt-outs a dynamic pattern straddles). Object form only: a number
    // config is already baked into every `pages` entry, so it is never consulted.
    pathRevalidate:
      !isrEnabled ||
      isFrameworkMode ||
      revalidateConfig === null ||
      revalidateConfig === undefined ||
      typeof revalidateConfig !== 'object'
        ? undefined
        : revalidateConfig,
  });
}

export type StaticDeployOptions = Readonly<{
  skipBuild?: boolean;
  gitMetadata?: GitDeployMetadata;
  headerRules?: Array<HeaderRule>;
  redirectRules?: Array<DevRedirectRule>;
  fallbackRules?: Array<DevRedirectRule>;
  /** Left out by `runFullDeploy`, which has already merged its rules. */
  routing?: RoutingConfig;
  cliLog?: CliLogger;
  assertCloudflareBindingsProvided?: (manifest: DeployManifest) => void;
  /** Wins over `routing.notFound`, for a deploy that leaves `routing` out. */
  notFound?: NotFoundHandling;
  alwaysUseHttps?: boolean;
  /** The deploy's estimate, when `runFullDeploy` has already started it. */
  progress?: DeployProgress;
  /** Set when `routing.subdomains` is on. */
  subdomains?: ProjectSubdomains;
}>;

export async function runStaticDeploy(
  root: string,
  config: ProjectConfig,
  client: PlatformClient,
  preset: StaticPreset,
  options: StaticDeployOptions = {},
): Promise<void> {
  const {
    skipBuild,
    gitMetadata,
    routing,
    cliLog,
    assertCloudflareBindingsProvided,
    notFound,
    alwaysUseHttps,
    progress = DeployProgress.forProject(client.apiUrl, config.projectId, {
      build: Boolean(preset.buildCommand) && !skipBuild,
    }),
    subdomains,
  } = options;
  let { headerRules, redirectRules, fallbackRules } = options;
  const typeLabel = preset.appType === 'spa' ? 'Static SPA' : 'Static Site';
  cliLog?.info('deploy_mode', { mode: 'static', appType: preset.appType });
  // Before the build and preflight, so a refused layout sends the platform nothing.
  const outputProblem = findStaticOutputProblem(root, preset.outputDir);
  if (outputProblem) {
    throw new Error(outputProblem);
  }

  // Build (if needed)
  const { buildCommand } = preset;
  if (buildCommand && !skipBuild) {
    progress.start('build');
    await buildOrExit(
      () =>
        runDeployBuild({
          command: buildCommand,
          label: buildCommand,
          cwd: root,
          env: buildEnv({ ...MANAGED_DEPLOY_BUILD_ENV }, { localBinRoot: root }),
          cliLog,
          usualMs: progress.usual('build'),
          step: progress.step(),
        }),
      (code) => process.exit(code),
    );
  } else if (skipBuild) {
    cliLog?.info('build_skipped', { reason: 'skipBuild' });
  }
  progress.start('check');

  const outputDir = findBuiltStaticOutput(root, preset);
  if (!existsSync(outputDir)) {
    throw new Error(`deploy: Output directory '${outputDir}' not found. Run the build first.`);
  }

  // Full deploys can supply premerged rules; standalone static deploys still
  // need file-based rules when no routing config was provided.
  if (routing || (!headerRules && !redirectRules && !fallbackRules)) {
    const merged = mergeAndLintRoutingRules(outputDir, routing);
    headerRules = merged.headerRules;
    redirectRules = merged.redirectRules;
    fallbackRules = merged.fallbackRules;
  }

  const s = withDeployEstimate(createSpinner(), progress);
  const onProgress = (msg: string) => s.message(msg);

  // Preflight: hash assets and check which ones changed. The upload reads
  // the needed ones from `assetPaths` and checks they still match.
  s.start('Checking for changes...');
  cliLog?.info('preflight_start', { dir: outputDir });
  const { assetManifest, assetPaths } = await collectAndHashAssets(outputDir, onProgress);
  const { needed, skipped } = await client.preflight(config.projectId, assetManifest);
  s.clear();
  cliLog?.info('preflight_end', {
    total: Object.keys(assetManifest).length,
    needed: needed.length,
    skipped,
  });

  progress.start('package');
  s.start('Packaging...');
  cliLog?.info('package_start', { mode: 'static' });
  const packageStartedAt = Date.now();

  const manifest = buildStaticManifest({
    appType: preset.appType,
    alwaysUseHttps: alwaysUseHttps ?? routing?.alwaysUseHttps,
    subdomains: Boolean(subdomains),
    hashedAssetsPrefix: readHashedAssetsPrefix(outputDir),
    headerRules,
    redirectRules,
    fallbackRules,
    sendsFilesFirst: Boolean(fallbackRules?.length) && (await client.sendsFilesFirst()),
    notFound: notFound ?? routing?.notFound,
  });
  cliLog?.info('package_end', {
    mode: 'static',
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
    spinner: s,
    cliLog,
    progress,
  });
  progress.save();

  printDeploySummary(
    {
      subdomains,
      certificateWarning: result.certificateWarning,
      typeLabel,
      assets: result.assets,
      unchangedAssets: skipped,
      timing: progress.timing(),
    },
    result.url,
  );

  warnUnpublishedRouting(result);
  printDeploySuccess(result.published !== false);
  await printDeploySecurityNotice({ client, ...config, deploymentId: result.deployment, cliLog });
}
