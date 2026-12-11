import { parseRootWranglerConfig } from '@void/deploy-cloudflare';
import { readConfig, isNodeTarget } from '../config.ts';
import { detectFramework } from '../plugin-inference.ts';
import { hasOwnKey } from '../shared/has-own-key.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { readCloudflareCandidate } from './cloudflare-candidate.ts';
import { createCloudflareChildReporter } from './cloudflare-child-report.ts';
import { hasDeployConfigSource } from './cloudflare-deploy/classify.ts';
import { readCloudflareLink } from './cloudflare-link.ts';
import { checkCloudflarePreviewRequest } from './cloudflare-preview.ts';
import { withRecordedReadinessAccessOrigin } from './cloudflare-readiness.ts';
import {
  hasConfiguredVoidWorkerRoutingRules,
  removeDeployPointer,
} from './deploy-artifact-validation.ts';
import { buildCloudflareWorker } from './deploy-cloudflare-build.ts';
import { discoverRootWranglerConfig } from './deploy-cloudflare-helpers.ts';
import { prepareCloudflareWorkerMigrations } from './deploy-cloudflare-migrate.ts';
import {
  prepareCloudflareDeploySource,
  preflightCloudflareWorker,
} from './deploy-cloudflare-preflight.ts';
import {
  createCloudflarePreviewEnvCheck,
  publishCloudflareWorkerPreview,
} from './deploy-cloudflare-preview.ts';
import { publishCloudflareWorker } from './deploy-cloudflare-publish.ts';
import {
  resolveCloudflareStaticPreset,
  resolveCloudflareVoidStaticPreset,
  runCloudflareStaticDeploy,
} from './deploy-cloudflare-static.ts';
import { log } from './deploy-helpers.ts';
import { logD1RestoreAfterDeployFailure } from './deploy-migrations.ts';
import { DeployProgress } from './deploy-progress.ts';
import { printDeploySuccess } from './deploy-summary.ts';
import type { RunDeployOptions, CloudflareDeployDeps } from './deploy-types.ts';
import { renderAddressMap } from './email-cloudflare.ts';
import type { CliLogger } from './log-file.ts';
import { FRAMEWORK_PRESETS } from './preset.ts';
import { withRecordedWorkersBuildsEnv } from './workers-builds.ts';

/** Deploy to the user's own Cloudflare account through the guarded native Worker flow. */
export async function runCloudflareDeploy(
  root: string,
  options: RunDeployOptions,
  cliLog: CliLogger,
  deps: CloudflareDeployDeps = {},
): Promise<void> {
  // readConfig evaluates void.config.ts in this process. Record operator input before it runs.
  options = withRecordedWorkersBuildsEnv(withRecordedReadinessAccessOrigin(options));
  const initialCloudflareLink = readCloudflareLink(root);
  const initialCloudflareCandidate = readCloudflareCandidate(root);
  let d1RestoreCommand: string | undefined;
  // When migrations were applied, every later failure names the restore point again.
  const reportRestore = () => {
    const command = d1RestoreCommand;
    d1RestoreCommand = undefined;
    if (command) {
      logD1RestoreAfterDeployFailure(command);
    }
  };
  const exitProcess = deps.exit ?? ((code: number): never => process.exit(code));
  // Most failures leave through exit(), which skips the deploy_end that runDeploy writes on a
  // throw. Record it here. The logger keeps only the first deploy_end, so a path that already
  // wrote one (a failed activation) is not recorded twice.
  const exit = (code: number): never => {
    if (code === 0) {
      cliLog.info('deploy_end', { ok: true, exitCode: code });
    } else {
      reportRestore();
      cliLog.error('deploy_end', undefined, { ok: false, exitCode: code });
    }
    return exitProcess(code);
  };
  // Every step below, including the static branch, reads exit from deps.
  deps = { ...deps, exit };
  // One redactor for the whole deploy, so a bearer learned by one child is scrubbed everywhere.
  const reporter = createCloudflareChildReporter(cliLog);
  const seedConfig =
    !initialCloudflareLink && !options.reuseExistingWorker && !hasDeployConfigSource(root);
  const voidConfig = readConfig(root);
  const atomic = options.atomic === true || voidConfig.deploy?.cloudflare?.mode === 'atomic';
  const readinessAttempts =
    options.readinessAttempts ?? voidConfig.deploy?.cloudflare?.readinessAttempts;
  if (atomic && (options.reuseExistingWorker || initialCloudflareLink)) {
    log.error(
      'deploy: atomic deployment is unavailable during the existing Worker handoff. Complete the handoff first.',
    );
    return exit(1);
  }
  if (options.preview !== undefined && (options.reuseExistingWorker || initialCloudflareLink)) {
    log.error(
      'deploy: previews are unavailable during the existing Worker handoff. Complete the handoff with a production deploy first.',
    );
    return exit(1);
  }
  const detectedFramework = detectFramework(root);
  const frameworkPreset =
    detectedFramework && hasOwnKey(FRAMEWORK_PRESETS, detectedFramework.name)
      ? FRAMEWORK_PRESETS[detectedFramework.name]
      : undefined;
  cliLog.info('cloudflare_deploy_start', {
    provision: options.provision === true ? true : undefined,
  });

  // Keep this guard ahead of the static branch, so a node/bun/deno project is never
  // deployed as a Workers Assets app.
  if (isNodeTarget(voidConfig.target)) {
    log.error(
      [
        `deploy: --platform cloudflare is not supported for the "${voidConfig.target}" target.`,
        'This backend deploys Cloudflare Workers only. Deploy a node/bun/deno build with its',
        'own host/runtime, or use the default Cloudflare target for --platform cloudflare.',
      ].join('\n'),
    );
    return exit(1);
  }

  if (detectedFramework?.class === 'a' && hasConfiguredVoidWorkerRoutingRules(voidConfig.routing)) {
    log.error(
      [
        `deploy: native Cloudflare deployment cannot apply Void routing redirects, rewrites, fallbacks, or headers to ${detectedFramework.name}.`,
        'This framework owns its Worker request handler, so these rules would otherwise be ignored.',
        'Move the rules into the framework or its Cloudflare Worker, then retry.',
      ].join('\n'),
    );
    return exit(1);
  }

  const staticPreset =
    resolveCloudflareStaticPreset(root, voidConfig, options) ??
    (await resolveCloudflareVoidStaticPreset(root, voidConfig));
  if (staticPreset) {
    return runCloudflareStaticDeploy(
      root,
      { ...options, atomic: atomic && options.preview === undefined, readinessAttempts },
      voidConfig,
      staticPreset,
      cliLog,
      deps,
      initialCloudflareLink,
      initialCloudflareCandidate,
      reporter,
    );
  }

  if (options.preview !== undefined) {
    if (options.skipBuild) {
      log.error(
        'deploy: --skip-build with --preview needs an earlier static build, and none was found. Full-stack previews always build, so remove --skip-build. For a static site, build it first or pass --dir <folder>.',
      );
      return exit(1);
    }
    if (detectedFramework) {
      log.error(`deploy: --preview does not support ${detectedFramework.name} apps yet.`);
      return exit(1);
    }
    const rootConfigPath = discoverRootWranglerConfig(root);
    const problem = checkCloudflarePreviewRequest({
      previewName: options.preview,
      rootConfig: parseRootWranglerConfig(rootConfigPath),
      configPath: rootConfigPath,
    });
    if (problem) {
      log.error(problem);
      return exit(1);
    }
  }

  // After the static branch: a static framework build is served by the thin
  // edge Worker, which applies the redirect itself.
  if (detectedFramework && voidConfig.routing?.alwaysUseHttps === true) {
    log.error(
      [
        `deploy: native Cloudflare deployment cannot apply Void routing.alwaysUseHttps to ${detectedFramework.name}.`,
        'This framework owns its Worker request handler, so the HTTPS redirect would otherwise be ignored.',
        "Redirect HTTP to HTTPS in the framework, or turn on Cloudflare's Always Use HTTPS setting for your zone, then remove routing.alwaysUseHttps and retry.",
      ].join('\n'),
    );
    return exit(1);
  }

  const source = await prepareCloudflareDeploySource(root, { ...options, seedConfig }, voidConfig);
  if (!source) {
    return exit(1);
  }
  const preflight = await preflightCloudflareWorker({
    root,
    voidConfig,
    options,
    deps,
    exit,
    cliLog,
    reporter,
    initialCloudflareLink,
    detectedFramework,
    source,
  });

  // Timing starts after preflight, which can wait on the user's answers.
  const progress = DeployProgress.forCloudflare(root, { build: true });
  // Only a deploy pointer this build writes may pass the post-build checks.
  removeDeployPointer(root);
  let stagedOutput: CfBuildOutput | undefined;
  // Release the staged build and its Docker tags before process.exit().
  const stop = new Error('Cloudflare deploy stopped.');
  let exitCode: number | undefined;
  const stagedExit = (code: number): never => {
    exitCode = code;
    throw stop;
  };
  try {
    const build = await buildCloudflareWorker({
      root,
      voidConfig,
      deps,
      exit: stagedExit,
      retainOutput: (output) => {
        stagedOutput = output;
      },
      // A Preview never changes production, so the atomic mode does not apply.
      atomic: atomic && options.preview === undefined,
      skipMigrations: options.skipMigrations,
      frameworkPreset,
      detectedFramework,
      source,
      preflight,
      cliLog,
      progress,
      ...(options.preview !== undefined
        ? {
            preview: {
              dischargeEnv: createCloudflarePreviewEnvCheck({
                deps,
                source,
                preflight,
                previewName: options.preview,
              }),
            },
          }
        : {}),
    });
    const deployment = { root, deps, exit: stagedExit, cliLog, source, preflight, build };
    const migration = await prepareCloudflareWorkerMigrations({
      ...deployment,
      skipMigrations: options.skipMigrations,
      workersBuilds: options.workersBuilds,
      preview: options.preview !== undefined,
      onD1Restore: (command) => {
        d1RestoreCommand = command;
      },
    });
    if (options.preview !== undefined) {
      await publishCloudflareWorkerPreview({
        ...deployment,
        previewName: options.preview,
        rootConfigPath: discoverRootWranglerConfig(root),
        writeResult: options.writeResult,
        reporter,
        migration,
      });
      return;
    }
    progress.start('publish');
    await publishCloudflareWorker({
      ...deployment,
      progress,
      reporter,
      atomic,
      readinessAttempts,
      detectedFramework,
      initialCloudflareCandidate,
      migration,
      deployOutputFile: options.deployOutputFile,
      workersBuilds: options.workersBuilds,
    });
  } catch (error) {
    if (error !== stop) {
      reportRestore();
      throw error;
    }
  } finally {
    await stagedOutput?.dispose();
  }
  if (exitCode !== undefined) {
    return exit(exitCode);
  }
  progress.save();
  // A deploy without email setup already said so during preflight.
  if (preflight.emailMap) {
    log.message(renderAddressMap(preflight.emailMap));
  }
  printDeploySuccess();
}

export { discoverRootWranglerConfig } from './deploy-cloudflare-helpers.ts';
