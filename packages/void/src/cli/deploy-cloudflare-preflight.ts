import { existsSync } from 'node:fs';
import { isDeepStrictEqual as deepEqual } from 'node:util';
import {
  parseRootWranglerConfig,
  readStoredResourceName,
  readWranglerTopLevelString,
  assertExistingCloudflareConfig,
  isLocalWorkflow,
  readWorkflowDeclarations,
} from '@void/deploy-cloudflare';
import type {
  ExistingCloudflareWorker,
  ApprovedCloudflareKvBinding,
} from '@void/deploy-cloudflare';
import { isRecord } from '@void/deploy-core';
import { basename, dirname, relative } from 'pathslash';
import { analyzeApplicationSync } from '../application-analysis.ts';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { MATERIALIZED_CLOUDFLARE_FILE } from '../cloudflare-config.ts';
import { resolveBindingNames } from '../config.ts';
import type { VoidConfig } from '../config.ts';
import type { detectFramework } from '../plugin-inference.ts';
import { cloudflareQueueName } from '../queues/cloudflare-names.ts';
import { assertSandboxNamespaceConfig, resolveSandboxConfig } from '../sandbox/config.ts';
import { planWorkflows } from '../workflows/config.ts';
import { requestedWorkflowLimits, workflowSettingsFit } from '../workflows/limits.ts';
import type { CloudflareChildReporter } from './cloudflare-child-report.ts';
import { classifyCloudflareDeployApp } from './cloudflare-deploy/classify.ts';
import { approvedCloudflareIsrBinding, chooseCloudflareIsr } from './cloudflare-isr.ts';
import { readCloudflareLink } from './cloudflare-link.ts';
import type { CloudflareLink } from './cloudflare-link.ts';
import { requireFlagshipAppId } from './cloudflare-operations.ts';
import { isCleanCloudflareExit } from './cloudflare-process.ts';
import { writeCloudflarePreviewConfig } from './cloudflare-worker-preview.ts';
import { resolveEnvSchemaFactsDefault } from './deploy-artifact-validation.ts';
import type { verifyGeneratedDeployConfig } from './deploy-artifact-validation.ts';
import {
  snapshotBindingIdentities,
  snapshotPassthroughIdentities,
  snapshotPassthroughRawFields,
  reconstructExpectedContainers,
  reconstructExpectedDurableObjectState,
} from './deploy-binding-snapshot.ts';
import {
  isWranglerNonInteractiveOrCI,
  prepareExistingCloudflareDeployWithAuth,
} from './deploy-cloudflare-auth.ts';
import { hasVoidSendEmailBinding, runCloudflareEmailStep } from './deploy-cloudflare-email.ts';
import type { CloudflareDeployConnection } from './deploy-cloudflare-helpers.ts';
import {
  confirmCloudflareDeployAuthentication,
  connectCloudflareDeployAccount,
  discoverRootWranglerConfig,
} from './deploy-cloudflare-helpers.ts';
import { chooseCloudflareQueueNames } from './deploy-cloudflare-queues.ts';
import {
  planCloudflareTokenProbes,
  readCloudflareEnvApiToken,
  verifyCloudflareTokenPermissions,
} from './deploy-cloudflare-token.ts';
import { log } from './deploy-helpers.ts';
import {
  resolveWranglerMigrationPattern,
  formatCloudflareDriftMessage,
} from './deploy-migrations.ts';
import {
  computeDesiredCloudflareResources,
  deriveWorkerName,
  formatCloudflareSandboxUnavailable,
  resolveCloudflareWorkerName,
  toPreviewDesiredResources,
  CLOUDFLARE_RESOURCE_LABELS,
  CLOUDFLARE_WORKERS_PAID_URL,
} from './deploy-resources.ts';
import { printDeployContext } from './deploy-summary.ts';
import { buildSchemaProbeEnv } from './deploy-transport.ts';
import type {
  RunDeployOptions,
  CloudflareDeployDeps,
  EmailAddressMapInput,
} from './deploy-types.ts';
import { createNodeEmailDns, SEND_EMAIL_BINDING } from './email-cloudflare.ts';
import type { EnvSchemaProbeResult } from './env-schema-probe.ts';
import { selfHostSchemaFailureMessage } from './env-validation.ts';
import type { SelfHostSchemaFacts } from './env-validation.ts';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { CliLogger } from './log-file.ts';
import { getErrorMessage } from './output.ts';
import { checkCloudflareProvisionDrift, provisionCloudflareResources } from './provision.ts';
import type { ProvisionDriftEntry } from './provision.ts';
import { confirmWorkersBuildsWorker, workersBuildsTargetMismatch } from './workers-builds.ts';
import { sameMigrationsDir, writeProvisionedWranglerConfig } from './wrangler.ts';

/** Validate source-level native deploy inputs before account operations or project code. */
export async function prepareCloudflareDeploySource(
  root: string,
  options: RunDeployOptions & { seedConfig: boolean },
  voidConfig: VoidConfig,
): Promise<
  ({ configPath: string } & Awaited<ReturnType<typeof computeDesiredCloudflareResources>>) | null
> {
  // Every gate on this path validates the artifact the build emits, so a skipped build would
  // check a stale or missing one.
  if (options.skipBuild) {
    log.error(
      [
        'deploy: --skip-build is not supported with --platform cloudflare.',
        'This backend validates the artifact the build emits — the worker vars in',
        'dist/ssr/wrangler.json and the generated auth schema — so a skipped build would',
        'leave every check reading a stale or missing artifact instead of the worker you',
        'are about to upload. Drop --skip-build, or deploy with `void deploy` (the managed',
        'platform), which supports it.',
      ].join('\n'),
    );
    return null;
  }

  // Reject app shapes the native verifier cannot prove safe before any account operation.
  let application: ApplicationAnalysis;
  try {
    application = analyzeApplicationSync(root, { config: voidConfig, environment: 'prod' });
  } catch (error) {
    log.error(`deploy: ${getErrorMessage(error)}`);
    return null;
  }
  const classification = classifyCloudflareDeployApp(root, voidConfig, options, application);
  if (!classification.supported) {
    log.error(classification.reason);
    return null;
  }

  // The migration gates re-collect migrations after the build, because build plugins can
  // rewrite them; these pre-build ones only fail fast.
  const configPath = discoverRootWranglerConfig(root);
  const facts = await computeDesiredCloudflareResources(root, voidConfig, configPath, application);
  const { desired, dialect, migrations: preBuildMigrations, migrationsDir } = facts;

  if (
    !options.skipMigrations &&
    dialect !== 'sqlite' &&
    preBuildMigrations.length > 0 &&
    !process.env.DATABASE_URL
  ) {
    log.error(
      [
        `deploy: ${dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} migrations require DATABASE_URL for --platform cloudflare.`,
        'Set the production connection string in the deploy environment. Void uses it only to',
        'provision Hyperdrive and apply checked-in migrations before uploading the Worker; it is',
        'never written to wrangler.jsonc or the generated Worker config.',
      ].join('\n'),
    );
    return null;
  }

  // Void generates and applies migrations from one folder only, and the provisioner never
  // rewrites a set migrations_dir. Any spelling of that folder matches; another folder stops
  // the deploy here. A handoff applies no migrations, so it is kept.
  const storedDir =
    desired.d1 &&
    readStoredResourceName(
      parseRootWranglerConfig(configPath),
      'd1_databases',
      desired.d1.binding,
      'migrations_dir',
    );
  if (
    !(options.reuseExistingWorker || readCloudflareLink(root)) &&
    desired.d1?.migrationsDir !== undefined &&
    storedDir !== undefined &&
    !sameMigrationsDir(configPath, storedDir, desired.d1.migrationsDir)
  ) {
    const expected = JSON.stringify(desired.d1.migrationsDir);
    let fix = `Set migrations_dir to ${expected} in d1_databases of ${basename(configPath)}, or remove it and Void will fill it in.`;
    if (basename(configPath) === MATERIALIZED_CLOUDFLARE_FILE) {
      // Removing helps only for an authored value; one Void filled in lives in void.lock.json.
      const authored = readStoredResourceName(
        voidConfig.cloudflare ?? {},
        'd1_databases',
        desired.d1.binding,
        'migrations_dir',
      );
      fix = `Set migrations_dir to ${expected} in cloudflare.d1_databases of void.config.ts${authored === undefined ? '.' : ', or remove it and Void will fill it in.'}`;
    }
    log.error(
      `deploy: D1 binding ${JSON.stringify(desired.d1.binding)} sets migrations_dir ${JSON.stringify(storedDir)}, but Void generates and applies migrations from ${expected}. ${fix}`,
    );
    return null;
  }

  // Custom migration patterns must stay under migrations_dir, as written: Wrangler checks the
  // pattern against that spelling.
  if (desired.d1) {
    const migrationsPattern = resolveWranglerMigrationPattern(
      parseRootWranglerConfig(configPath),
      desired.d1.binding,
      storedDir ?? desired.d1.migrationsDir ?? relative(dirname(configPath), migrationsDir),
    );
    if (!migrationsPattern.ok) {
      log.error(migrationsPattern.reason);
      return null;
    }
  }

  if (options.preview !== undefined) {
    const unsupported = facts.needsSandbox
      ? 'Sandbox'
      : facts.analysis.queues.length > 0
        ? 'Queues'
        : facts.analysis.workflows.length > 0
          ? 'Workflows'
          : facts.desired.hyperdrive
            ? `${dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} databases`
            : undefined;
    if (unsupported) {
      log.error(`deploy: Previews do not support ${unsupported} yet.`);
      return null;
    }
    const productionConfig = parseRootWranglerConfig(configPath);
    const workerName = resolveCloudflareWorkerName(root, productionConfig);
    const previewDesired = toPreviewDesiredResources(desired, workerName);
    let previewConfigPath: string;
    try {
      previewConfigPath = writeCloudflarePreviewConfig({
        root,
        productionConfigPath: configPath,
        workerName,
        desired: previewDesired,
      });
    } catch (error) {
      log.error(getErrorMessage(error));
      return null;
    }
    const previews = isRecord(productionConfig.previews) ? productionConfig.previews : {};
    if (facts.needsEmail) {
      log.warn(
        Array.isArray(previews.send_email)
          ? 'Previews receive no inbound email.'
          : 'Previews receive no inbound email and send none. To send email from Previews, add a send_email binding to `cloudflare.previews` in void.config.ts.',
      );
    }
    if (facts.expectedCrons.length > 0) {
      log.info('Previews run no Cron Triggers.');
    }
    return {
      ...facts,
      configPath: previewConfigPath,
      desired: previewDesired,
      expectedCrons: [],
      needsEmail: false,
    };
  }

  return { configPath, ...facts };
}

export type CloudflareDeploySource = NonNullable<
  Awaited<ReturnType<typeof prepareCloudflareDeploySource>>
>;

export type CloudflarePreflight = Omit<CloudflareDeployConnection, 'rootConfig'> & {
  workerName: string;
  /** The Worker tag Workers Builds confirmed for this deploy, or null. */
  workersBuildsWorkerTag: string | null;
  /** The dashboard placeholder version this Workers Builds deploy may replace, or null. */
  workersBuildsPlaceholderVersionId: string | null;
  emailMap: EmailAddressMapInput | null;
  schemaFacts: SelfHostSchemaFacts;
  existingWorker: ExistingCloudflareWorker | null;
  pinnedHandoffLink: CloudflareLink | null;
  approvedHandoffKv: Array<ApprovedCloudflareKvBinding>;
  flagshipAppId?: string;
  hasLocalWorkflows: boolean;
  verification: Parameters<typeof verifyGeneratedDeployConfig>[1] & {
    bindingIdentitySnapshot: ReturnType<typeof snapshotBindingIdentities>;
  };
};

/** Pin the account and uploader, set up email, provision resources and snapshot the pins. */
export async function preflightCloudflareWorker(input: {
  readonly root: string;
  readonly voidConfig: VoidConfig;
  readonly options: RunDeployOptions;
  readonly deps: CloudflareDeployDeps;
  readonly exit: (code: number) => never;
  readonly cliLog: CliLogger;
  readonly reporter: CloudflareChildReporter;
  readonly initialCloudflareLink: CloudflareLink | null;
  readonly detectedFramework: ReturnType<typeof detectFramework>;
  readonly source: CloudflareDeploySource;
}): Promise<CloudflarePreflight> {
  const {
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
  } = input;
  const {
    configPath,
    needsSandbox,
    needsEmail,
    emailHandlers,
    authEnabled,
    needsAI,
    inferredBrowserBinding,
    expectedCrons,
    desired,
    migrations: preBuildMigrations,
    reasons,
    needsLive,
  } = source;

  let rootConfig = parseRootWranglerConfig(configPath);
  const flagshipAppId = source.analysis.bindings.needsFlags
    ? requireFlagshipAppId(voidConfig.cloudflare)
    : undefined;
  if (flagshipAppId && requireFlagshipAppId(rootConfig) !== flagshipAppId) {
    throw new Error('The Cloudflare config must preserve the authored FLAGS app ID.');
  }
  if (needsSandbox) {
    try {
      assertSandboxNamespaceConfig(rootConfig, resolveSandboxConfig(voidConfig, root));
    } catch (error) {
      log.error(`deploy: ${getErrorMessage(error)}`);
      return exit(1);
    }
  }

  // One transport, account and uploader for every credentialed command of this deploy.
  const connection = await connectCloudflareDeployAccount({
    root,
    configPath,
    rootConfig,
    deps,
    persistAccount: !(options.reuseExistingWorker || initialCloudflareLink),
    readinessAccessOrigin: options.readinessAccessOrigin,
    reporter,
    workersBuilds: options.workersBuilds,
  });
  if (!connection) {
    return exit(1);
  }
  const { rootConfig: connectedConfig, ...target } = connection;
  const { apiBaseUrl, complianceRegion, accountId, runWrangler, assertUploaderStillPinned } =
    target;
  rootConfig = connectedConfig;
  const configuredWorkerName = readWranglerTopLevelString(rootConfig, 'name');
  const workerName = configuredWorkerName ?? deriveWorkerName(root);
  const buildsMismatch = workersBuildsTargetMismatch(options.workersBuilds, {
    workerName,
    workerNameSource: configuredWorkerName ? 'config' : 'package',
  });
  if (buildsMismatch) {
    log.error(buildsMismatch);
    return exit(1);
  }
  const { entries: expectedWorkflows } = planWorkflows(
    rootConfig,
    source.analysis.workflows,
    workerName,
  );
  const buildsWorker = await confirmWorkersBuildsWorker({
    builds: options.workersBuilds,
    workerName,
    accountId,
    apiBaseUrl,
    token: readCloudflareEnvApiToken(),
    fetchImpl: deps.tokenProbeFetch,
  });
  if ('error' in buildsWorker) {
    log.error(buildsWorker.error);
    return exit(1);
  }
  printDeployContext(
    workerName,
    options.preview === undefined ? 'Cloudflare' : `Cloudflare Preview ${options.preview}`,
  );

  const localWorkflows = readWorkflowDeclarations({
    ...rootConfig,
    name: workerName,
    workflows: expectedWorkflows,
  }).filter((workflow) => isLocalWorkflow(workflow, workerName));
  const required = requestedWorkflowLimits(localWorkflows);
  const checkWorkflowPlan = !workflowSettingsFit(required);
  const authenticateEarly = checkWorkflowPlan || flagshipAppId !== undefined;
  if (authenticateEarly) {
    if (
      !(await confirmCloudflareDeployAuthentication(connection, configPath)) ||
      !assertUploaderStillPinned()
    ) {
      return exit(1);
    }
  }
  if (flagshipAppId !== undefined) {
    const app = await runWrangler(
      { type: 'flagship.app.get', appId: flagshipAppId, configPath },
      { capture: true },
    );
    if (!isCleanCloudflareExit(app) || app.data !== flagshipAppId) {
      throw new Error(
        'Could not verify FLAGS in the pinned Cloudflare account. Check the app ID and grant the deploy token Flagship Read or Flagship App Read.',
      );
    }
  }
  if (checkWorkflowPlan) {
    const checked = await runWrangler(
      {
        type: 'workflows.entitlement',
        ...required,
        configPath,
        fedramp: complianceRegion === 'fedramp_high',
      },
      { capture: true },
    );
    if (!isCleanCloudflareExit(checked) || checked.data !== true) {
      log.error(
        [
          `deploy: could not confirm the requested Workflow settings for Cloudflare account ${accountId}.`,
          'Workers Free supports unscheduled Workflows with up to 1,024 steps, 100 concurrent instances and 3 days of retention.',
          'Workers Paid supports schedules, up to 25,000 steps and up to 30 days of retention.',
          `Enable Workers Paid at ${CLOUDFLARE_WORKERS_PAID_URL} or use settings within your account limits.`,
          'The deploy token needs Account Settings: Read to check entitlements and Workers Scripts: Edit to publish.',
        ].join('\n'),
      );
      return exit(1);
    }
  }

  // Email setup makes credentialed calls, so it runs before the env-schema probe runs any
  // project code. Its config writes become part of the baseline the probe check compares.
  let emailMap: EmailAddressMapInput | null = null;
  if (needsEmail) {
    if (!assertUploaderStillPinned()) {
      return exit(1);
    }
    const email = await runCloudflareEmailStep({
      root,
      configPath,
      voidConfig,
      rootConfig,
      handlers: emailHandlers,
      workerName,
      accountId,
      apiBaseUrl,
      runWrangler,
      nonInteractive: deps.isCI ?? isWranglerNonInteractiveOrCI(),
      confirm:
        deps.confirmEmailSetup ??
        (async (message) => {
          const answer = await confirm({ message, initialValue: true });
          return !isCancel(answer) && answer === true;
        }),
      fetchImpl: deps.emailFetch ?? fetch,
      dns: deps.emailDns ?? (await createNodeEmailDns()),
    });
    if (email.abortDeploy) {
      return exit(1);
    }
    if (options.requireEmail && !email.satisfied) {
      log.error(
        [
          'deploy: --require-email — email is not fully set up for this deploy (see above); refusing to deploy.',
          'Nothing was built or uploaded. Set email up, or drop --require-email.',
        ].join('\n'),
      );
      return exit(1);
    }
    if (email.configWritten) {
      rootConfig = parseRootWranglerConfig(configPath);
    }
    emailMap = email.map;
  } else if (!options.preview) {
    // The app stopped using email, but its routing rules still point at this Worker. Warn only:
    // removing the config would orphan the live rules, and `[]` would delete them.
    const staleAddresses = Array.isArray(rootConfig.addresses)
      ? (rootConfig.addresses as Array<unknown>).filter((a): a is string => typeof a === 'string')
      : [];
    const staleBinding = hasVoidSendEmailBinding(rootConfig);
    if (staleAddresses.length > 0 || staleBinding) {
      log.warn(
        [
          'deploy: this app no longer declares email handlers or imports void/email, but the Cloudflare config still carries the email setup Void wrote:',
          ...staleAddresses.map(
            (a) =>
              `  • ${a} — still routed to worker "${workerName}", which no longer exports email(); inbound mail there will fail.`,
          ),
          ...(staleBinding ? [`  • send_email ${SEND_EMAIL_BINDING} binding`] : []),
          'Deploying as-is. To detach: remove `addresses`, `send_email`, and `vars.__VOID_EMAIL_FROM` from `resolved` in void.lock.json (and any authored overrides in void.config.ts), then delete the rules in the Cloudflare dashboard (Email → Email Routing → Routing rules).',
        ].join('\n'),
      );
    }
  }

  // env.ts is project code, so read its key names in an uncredentialed subprocess. Running it
  // before provisioning makes a broken env.ts fail fast.
  const schemaProbeEnv = buildSchemaProbeEnv(accountId, apiBaseUrl);
  let schemaResult: EnvSchemaProbeResult;
  try {
    schemaResult = await (deps.resolveSchemaFacts ?? resolveEnvSchemaFactsDefault)(
      { root },
      schemaProbeEnv,
    );
  } catch (err) {
    log.error(`deploy: could not derive the env schema — ${getErrorMessage(err)}`);
    return exit(1);
  }
  if (schemaResult.kind === 'schema-error') {
    log.error(`deploy: ${selfHostSchemaFailureMessage(schemaResult.reason)}`);
    return exit(1);
  }
  const schemaFacts: SelfHostSchemaFacts = schemaResult.facts;

  // The probe can still rewrite files. Check the root config before any credentialed command,
  // and before the provisioner makes its own legitimate writes.
  if (!deepEqual(rootConfig, parseRootWranglerConfig(configPath))) {
    log.error(
      [
        'deploy: the root wrangler config changed during the pre-build env-schema probe.',
        'Refusing to run an authenticated Cloudflare command with a config rewritten by project',
        'code. Rebuild from a clean checkout, then rerun.',
      ].join('\n'),
    );
    return exit(1);
  }

  // The probe ran project code, so the uploader is re-checked before this credentialed run.
  if (
    authenticateEarly
      ? !assertUploaderStillPinned()
      : !(await confirmCloudflareDeployAuthentication(connection, configPath))
  ) {
    return exit(1);
  }

  let existingWorker: ExistingCloudflareWorker | null = null;
  let pinnedHandoffLink: CloudflareLink | null = null;
  let approvedHandoffKv: Array<ApprovedCloudflareKvBinding> = [];
  if (options.reuseExistingWorker || initialCloudflareLink) {
    if (
      authEnabled ||
      needsSandbox ||
      needsAI ||
      inferredBrowserBinding !== undefined ||
      expectedCrons.length ||
      desired.queues.length ||
      preBuildMigrations.length
    ) {
      throw new Error(
        'Link the existing site without adding runtime features, auth setup, or database migrations. Make those changes in a later deployment.',
      );
    }
    approvedHandoffKv = approvedCloudflareIsrBinding(voidConfig, rootConfig);
    existingWorker = await prepareExistingCloudflareDeployWithAuth(
      {
        root,
        configPath,
        accountId,
        reuse: options.reuseExistingWorker,
        pinnedLink: initialCloudflareLink,
        runWrangler,
        readExistingWorker: deps.readExistingWorker,
        approvedKv: approvedHandoffKv,
        flagshipAppId,
      },
      assertUploaderStillPinned,
    );
    pinnedHandoffLink = readCloudflareLink(root);
    if (!pinnedHandoffLink) {
      throw new Error('The pending Cloudflare handoff was not saved before deployment.');
    }
    rootConfig = parseRootWranglerConfig(configPath);

    // Resolve the cache choice now. The saved setting applies to retries and later deploys.
    const isrNamespace = desired.kvNamespaces.find(
      (namespace) => namespace.binding === 'ISR_CACHE',
    );
    if (
      existingWorker &&
      !existingWorker.bindings.some((binding) => binding.name === 'ISR_CACHE') &&
      resolveBindingNames(voidConfig.inference?.bindings)?.kv !== 'ISR_CACHE' &&
      isrNamespace
    ) {
      const missing = checkCloudflareProvisionDrift(configPath, desired).missing.filter(
        (entry) => entry.binding !== 'ISR_CACHE',
      );
      if (missing.length) {
        throw new Error(
          formatCloudflareDriftMessage(
            missing,
            reasons,
            'Linking cannot provision these inferred resources:',
            'Keep new application resources separate from this migration.',
          ),
        );
      }
      const enabled = await chooseCloudflareIsr(root, voidConfig, {
        interactive: !(deps.isCI ?? isWranglerNonInteractiveOrCI()),
        confirm: deps.confirmIsrSetup,
      });
      if (!enabled) {
        desired.kvNamespaces = desired.kvNamespaces.filter(
          (namespace) => namespace.binding !== 'ISR_CACHE',
        );
      } else {
        if (approvedHandoffKv.length === 0) {
          if (!assertUploaderStillPinned()) {
            return exit(1);
          }
          await (deps.provision ?? provisionCloudflareResources)(
            root,
            configPath,
            {
              kvNamespaces: [isrNamespace],
              queues: [],
            },
            {
              accountId,
              log: { info: (message) => log.info(message), warn: (message) => log.warn(message) },
            },
          );
          rootConfig = parseRootWranglerConfig(configPath);
          approvedHandoffKv = approvedCloudflareIsrBinding(voidConfig, rootConfig);
          if (approvedHandoffKv.length !== 1) {
            throw new Error(
              'ISR setup did not record a valid cache namespace. Rerun `void deploy` to retry.',
            );
          }
        }
        assertExistingCloudflareConfig(
          existingWorker,
          rootConfig,
          false,
          approvedHandoffKv,
          flagshipAppId,
        );
      }
      cliLog.info('cloudflare_handoff_isr_choice', { enabled });
    }
  }

  // An API token can lack a product this app uses: older Workers Builds tokens have no D1,
  // Queues or Hyperdrive permission. Read-only probes name every missing permission before provisioning
  // or the build. A browser session and an app without these products run no probe.
  const apiToken = readCloudflareEnvApiToken();
  const tokenProbes =
    apiToken && !existingWorker
      ? planCloudflareTokenProbes({
          desired,
          configPath,
          provision: options.provision === true,
          appliesD1Migrations: preBuildMigrations.length > 0 && options.skipMigrations !== true,
        })
      : [];
  if (apiToken && tokenProbes.length > 0) {
    if (!assertUploaderStillPinned()) {
      return exit(1);
    }
    const tokenFailure = await verifyCloudflareTokenPermissions({
      probes: tokenProbes,
      accountId,
      apiBaseUrl,
      token: apiToken,
      runWrangler,
      fetchImpl: deps.tokenProbeFetch,
      workersBuilds: Boolean(options.workersBuilds),
    });
    if (tokenFailure) {
      log.error(tokenFailure);
      return exit(1);
    }
    cliLog.info('cloudflare_token_permissions', {
      products: tokenProbes.map((probe) => probe.kind),
    });
  }

  // Sandbox needs Workers Paid. A read-only Containers probe checks the plan and token before
  // provisioning; its failure cannot tell the two apart, so the message covers both. Apps
  // without Sandbox never run it.
  if (needsSandbox) {
    if (!assertUploaderStillPinned()) {
      return exit(1);
    }
    const containers = await Promise.resolve(
      runWrangler(
        {
          type: 'containers.list',
          configPath: existsSync(configPath) ? configPath : undefined,
        },
        { capture: true },
      ),
    );
    if (!isCleanCloudflareExit(containers)) {
      log.error(formatCloudflareSandboxUnavailable({ preflight: true }));
      return exit(1);
    }
    cliLog.info('cloudflare_sandbox_available');
  }

  // Whether the root config lacks the D1 migrations_dir. A set one for another folder already
  // stopped the deploy in prepareCloudflareDeploySource.
  const d1MigrationsDirMissing = (): boolean =>
    desired.d1?.migrationsDir !== undefined &&
    readStoredResourceName(
      parseRootWranglerConfig(configPath),
      'd1_databases',
      desired.d1.binding,
      'migrations_dir',
    ) === undefined;

  // Create missing inferred resources. Missing ids trigger this directly, absent queues after
  // the probe below; `--provision` forces it. The provisioner is read-first and idempotent.
  const provisionAndVerify = async (): Promise<void> => {
    if (existingWorker) {
      const { missing } = checkCloudflareProvisionDrift(configPath, desired);
      throw new Error(
        missing.length > 0
          ? formatCloudflareDriftMessage(
              missing,
              reasons,
              'Linking cannot provision these inferred resources:',
              `Check the existing Worker's binding names and resource IDs in void.config.ts and inference.bindings there, then rerun \`void deploy\`. Keep new resources for a later deployment.`,
            )
          : 'Linking cannot provision resources. Remove --provision and rerun `void deploy` to reuse the existing Worker.',
      );
    }
    if (!assertUploaderStillPinned()) {
      return exit(1);
    }
    const provision = deps.provision ?? provisionCloudflareResources;
    let result;
    try {
      result = await provision(root, configPath, desired, {
        accountId,
        log: { info: (msg) => log.info(msg), warn: (msg) => log.warn(msg) },
      });
      cliLog.info('cloudflare_provisioned', {
        resources: result.resources.map((r) => `${r.kind}:${r.action}`),
      });
    } catch (err) {
      log.error(`deploy: provisioning failed — ${getErrorMessage(err)}`);
      return exit(1);
    }
    // A skipped resource (e.g. Hyperdrive with no connection source) would ship a Worker that
    // fails on first use.
    const skipped = result.resources.filter((r) => r.action === 'skipped');
    if (skipped.length > 0) {
      log.error(
        [
          'deploy: these required resources were skipped during provisioning and are NOT available:',
          ...skipped.map((r) => {
            const label =
              CLOUDFLARE_RESOURCE_LABELS[r.kind as ProvisionDriftEntry['kind']] ?? r.kind;
            return `  • ${r.binding ?? r.name} (${label})${r.reason ? ` — ${r.reason}` : ''}`;
          }),
          'Resolve the connection source (e.g. set DATABASE_URL for Hyperdrive, or adopt an',
          'existing config), then rerun. Nothing was built or deployed — but provisioning runs',
          'before this check, so any resource listed as created above already exists in your',
          'account (rerunning adopts it rather than duplicating it).',
        ].join('\n'),
      );
      return exit(1);
    }
    const { missing } = checkCloudflareProvisionDrift(configPath, desired);
    if (missing.length > 0) {
      log.error(
        formatCloudflareDriftMessage(
          missing,
          reasons,
          'deploy: provisioning did not satisfy every required resource:',
          'Retry `void deploy --platform cloudflare`, or provision the listed resources manually.',
        ),
      );
      return exit(1);
    }
    if (desired.d1 && d1MigrationsDirMissing()) {
      log.error(
        `deploy: provisioning did not set migrations_dir for D1 binding ${desired.d1.binding}. Retry \`void deploy --platform cloudflare\`.`,
      );
      return exit(1);
    }
  };

  // Queues have no id in the config, so the drift check cannot see a missing one. Naming reads
  // each queue by name; only a confirmed not-found triggers provisioning.
  let queueNames: Awaited<ReturnType<typeof chooseCloudflareQueueNames>>;
  try {
    queueNames = await chooseCloudflareQueueNames({
      desired,
      workerName,
      configPath,
      runWrangler,
      info: (message) => log.info(message),
    });
  } catch (error) {
    log.error(getErrorMessage(error));
    return exit(1);
  }
  if (!queueNames.ok) {
    log.error(queueNames.message);
    return exit(1);
  }
  const absentQueues = queueNames.absent;

  const { missing: initiallyMissing } = checkCloudflareProvisionDrift(configPath, desired);
  // A handoff applies no migrations, so preserve the existing local migration settings.
  // Reconciling migrations_dir must not send an already-bound database to the provisioner.
  const d1NeedsConfigReconciliation = !existingWorker && d1MigrationsDirMissing();
  if (
    options.provision ||
    initiallyMissing.length > 0 ||
    d1NeedsConfigReconciliation ||
    (!existingWorker && desired.d1?.readReplication !== undefined) ||
    absentQueues.length > 0
  ) {
    await provisionAndVerify();
  }

  // Persist the Worker name and account before the build. The CF Vite plugin copies
  // `account_id` only from the config file, so an env-only account would otherwise leave the
  // artifact without one, and the secret gate resolves the Worker from the root `name`.
  const frameworkQueues = detectedFramework ? source.analysis.queues : [];
  writeProvisionedWranglerConfig(
    root,
    {
      name: workerName,
      accountId,
      ...(detectedFramework
        ? {
            queues: {
              producers: frameworkQueues.map((queue) => ({
                queue: cloudflareQueueName(queue.name, desired.queueNames),
                binding: queue.bindingName,
              })),
              consumers: frameworkQueues.map((queue) => ({
                queue: cloudflareQueueName(queue.name, desired.queueNames),
                ...(queue.maxBatchSize !== null &&
                  queue.maxBatchSize !== undefined && { max_batch_size: queue.maxBatchSize }),
                ...(queue.maxBatchTimeout !== null &&
                  queue.maxBatchTimeout !== undefined && {
                    max_batch_timeout: queue.maxBatchTimeout,
                  }),
                ...(queue.maxRetries !== null &&
                  queue.maxRetries !== undefined && { max_retries: queue.maxRetries }),
                ...(queue.maxConcurrency !== null &&
                  queue.maxConcurrency !== undefined && { max_concurrency: queue.maxConcurrency }),
                ...(queue.retryDelay !== null &&
                  queue.retryDelay !== undefined && { retry_delay: queue.retryDelay }),
              })),
              reconcileVoidOwned: true,
            },
          }
        : {}),
    },
    { configPath },
  );

  // Snapshot the config before the build runs project code. A build can only edit files, so
  // the remote migration and the emitted-config check compare against these pins to catch a
  // binding, container or migration it added, dropped or retargeted. Astro's generated session
  // namespace is pinned separately after the build, once Void has provisioned it.
  const preBuildRootConfig = parseRootWranglerConfig(configPath);
  if (flagshipAppId && requireFlagshipAppId(preBuildRootConfig) !== flagshipAppId) {
    throw new Error('The Cloudflare FLAGS app ID changed before the build.');
  }
  const expectedDurableObjectState = reconstructExpectedDurableObjectState(
    voidConfig,
    root,
    preBuildRootConfig,
    { needsSandbox, needsLive, analysis: source.analysis },
  );
  return {
    ...target,
    workerName,
    workersBuildsWorkerTag: buildsWorker.workerTag,
    workersBuildsPlaceholderVersionId: buildsWorker.placeholderVersionId,
    emailMap,
    schemaFacts,
    existingWorker,
    pinnedHandoffLink,
    approvedHandoffKv,
    flagshipAppId,
    verification: {
      workerName,
      accountId,
      desired,
      authEnabled,
      needsAI,
      aiBindingName: source.aiBindingName,
      inferredBrowserBinding: source.inferredBrowserBinding,
      expectedCrons,
      expectedContainers: reconstructExpectedContainers(
        voidConfig,
        root,
        preBuildRootConfig,
        needsSandbox,
      ),
      expectedMigrations: expectedDurableObjectState.migrations,
      expectedDurableObjectBindings: expectedDurableObjectState.bindings,
      bindingIdentitySnapshot: snapshotBindingIdentities(preBuildRootConfig),
      passthroughIdentitySnapshot: snapshotPassthroughIdentities({
        ...preBuildRootConfig,
        workflows: expectedWorkflows,
      }),
      passthroughRawFields: snapshotPassthroughRawFields(preBuildRootConfig),
    },
    hasLocalWorkflows: localWorkflows.length > 0,
  };
}
