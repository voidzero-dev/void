import { readConfig, isNodeTarget } from '../config.ts';
import { runMySqlMigrations } from '../migrations/runner-mysql.ts';
import { runPgMigrations } from '../migrations/runner-pg.ts';
import { detectFramework } from '../plugin-inference.ts';
import { frameworkAppCallsRefusal } from '../router/app-callers.ts';
import { hasOwnKey } from '../shared/has-own-key.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { readCloudflareCandidate } from './cloudflare-candidate.ts';
import { createCloudflareChildReporter } from './cloudflare-child-report.ts';
import { hasDeployConfigSource } from './cloudflare-deploy/classify.ts';
import { executeCloudflareOperation } from './cloudflare-executor.ts';
import { confirmCloudflareIsrSetup } from './cloudflare-isr.ts';
import { readCloudflareLink } from './cloudflare-link.ts';
import { withRecordedReadinessEnv } from './cloudflare-readiness.ts';
import {
  hasConfiguredVoidWorkerRoutingRules,
  removeDeployPointer,
  resolveEnvSchemaFactsDefault,
  validateEmittedVarsDefault,
} from './deploy-artifact-validation.ts';
import { runDeployBuild } from './deploy-build.ts';
import { isWranglerNonInteractiveOrCI } from './deploy-cloudflare-auth.ts';
import { buildCloudflareWorker } from './deploy-cloudflare-build.ts';
import { prepareCloudflareWorkerMigrations } from './deploy-cloudflare-migrate.ts';
import {
  prepareCloudflareDeploySource,
  preflightCloudflareWorker,
} from './deploy-cloudflare-preflight.ts';
import { publishCloudflareWorker } from './deploy-cloudflare-publish.ts';
import {
  resolveCloudflareStaticPreset,
  resolveCloudflareVoidStaticPreset,
  runCloudflareStaticDeploy,
} from './deploy-cloudflare-static.ts';
import { log, resolveFullDeployBuildCommand, WORKERD_DEPLOY_ERROR } from './deploy-helpers.ts';
import { logD1RestoreAfterDeployFailure } from './deploy-migrations.ts';
import { DeployProgress } from './deploy-progress.ts';
import { printDeploySuccess } from './deploy-summary.ts';
import type {
  RunDeployOptions,
  CloudflareDeployDeps,
  ResolvedCloudflareDeployDeps,
} from './deploy-types.ts';
import { createNodeEmailDns, renderAddressMap } from './email-cloudflare.ts';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { CliLogger } from './log-file.ts';
import { FRAMEWORK_PRESETS } from './preset.ts';

/** Deploy to the user's own Cloudflare account through the guarded native Worker flow. */
export async function runCloudflareDeploy(
  root: string,
  options: RunDeployOptions,
  cliLog: CliLogger,
  deps: CloudflareDeployDeps = {},
): Promise<void> {
  // readConfig evaluates void.config.ts in this process. Record operator input before it runs.
  options = withRecordedReadinessEnv(options);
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
  // Every step below, including the static branch, reads these instead of its own defaults.
  const boundaries: ResolvedCloudflareDeployDeps = {
    runCloudflare:
      deps.runCloudflare ??
      ((operation, execution) => executeCloudflareOperation(operation, { ...execution, root })),
    stagesBuildOutput: deps.runCloudflare === undefined,
    runBuild:
      deps.runBuild ??
      ((env, progress) => {
        const { command, label } = resolveFullDeployBuildCommand(
          root,
          voidConfig.inference?.build,
          frameworkPreset?.buildCommand,
        );
        return runDeployBuild({
          command,
          label,
          cwd: root,
          env,
          cliLog,
          usualMs: progress?.usual('build'),
          step: progress?.step(),
        });
      }),
    runStaticBuild:
      deps.runStaticBuild ??
      ((command, env, progress) =>
        runDeployBuild({
          command,
          label: command,
          cwd: root,
          env,
          cliLog,
          usualMs: progress?.usual('build'),
          step: progress?.step(),
        })),
    resolveSchemaFacts: deps.resolveSchemaFacts ?? resolveEnvSchemaFactsDefault,
    validateEmittedVars: deps.validateEmittedVars ?? validateEmittedVarsDefault,
    applyPostgresMigrations: deps.applyPostgresMigrations ?? runPgMigrations,
    applyMySqlMigrations: deps.applyMySqlMigrations ?? runMySqlMigrations,
    confirmIsrSetup: deps.confirmIsrSetup ?? confirmCloudflareIsrSetup,
    confirmEmailSetup:
      deps.confirmEmailSetup ??
      (async (message) => {
        const answer = await confirm({ message, initialValue: true });
        return !isCancel(answer) && answer === true;
      }),
    isCI: deps.isCI ?? isWranglerNonInteractiveOrCI(),
    emailDns: deps.emailDns ?? (await createNodeEmailDns()),
    exit,
  };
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

  // A workerd build is the same Worker, but its owner chose to run it on their own machine.
  if (voidConfig.target === 'workerd') {
    log.error(WORKERD_DEPLOY_ERROR);
    return exit(1);
  }

  if (voidConfig.routing?.subdomains) {
    log.error(
      [
        'deploy: routing.subdomains needs a Void platform with a domain.',
        'In your own Cloudflare account, create a proxied DNS record for "*.my-app.example.com", order a certificate for it, and add the route "*.my-app.example.com/*" to cloudflare.routes. Then remove routing.subdomains and retry.',
      ].join('\n'),
    );
    return exit(1);
  }

  const appCallsRefusal = frameworkAppCallsRefusal(root, voidConfig);
  if (appCallsRefusal) {
    log.error(appCallsRefusal.message);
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
    if (atomic && options.preview !== undefined) {
      log.error('deploy: --atomic is unavailable for static previews.');
      return exit(1);
    }
    return runCloudflareStaticDeploy(
      root,
      { ...options, atomic, readinessAttempts },
      voidConfig,
      staticPreset,
      cliLog,
      boundaries,
      initialCloudflareLink,
      initialCloudflareCandidate,
      reporter,
    );
  }

  if (options.preview !== undefined) {
    log.error(
      [
        'deploy: --preview currently supports static sites and single-page apps only.',
        'This app needs a Worker (server routes, bindings, migrations or secrets), and a Preview would share or skip them. Deploy it without --preview.',
        // Without a build there is nothing to recognize a static site by.
        ...(options.skipBuild
          ? [
              'If this is a static site, no earlier build was found: build it first, or pass --dir <folder>.',
            ]
          : []),
      ].join('\n'),
    );
    return exit(1);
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
    deps: boundaries,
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
      deps: boundaries,
      exit: stagedExit,
      retainOutput: (output) => {
        stagedOutput = output;
      },
      atomic,
      skipMigrations: options.skipMigrations,
      frameworkPreset,
      detectedFramework,
      source,
      preflight,
      cliLog,
      progress,
    });
    const deployment = {
      root,
      deps: boundaries,
      exit: stagedExit,
      cliLog,
      source,
      preflight,
      build,
    };
    const migration = await prepareCloudflareWorkerMigrations({
      ...deployment,
      skipMigrations: options.skipMigrations,
      onD1Restore: (command) => {
        d1RestoreCommand = command;
      },
    });
    progress.start('publish');
    await publishCloudflareWorker({
      ...deployment,
      voidConfig,
      progress,
      reporter,
      atomic,
      readinessAttempts,
      detectedFramework,
      initialCloudflareCandidate,
      migration,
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
