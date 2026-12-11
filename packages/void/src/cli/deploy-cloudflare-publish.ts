import { activateCloudflareVersion, parseRootWranglerConfig } from '@void/deploy-cloudflare';
import type { detectFramework } from '../plugin-inference.ts';
import { readVersionMetadataBinding } from '../shared/version-metadata.ts';
import { createActiveSecretPinner } from './cf-version-runner.ts';
import { clearCloudflareCandidate } from './cloudflare-candidate.ts';
import type { CloudflareCandidateReceipt } from './cloudflare-candidate.ts';
import type { CloudflareChildReporter } from './cloudflare-child-report.ts';
import type { CloudflareBuild } from './deploy-cloudflare-build.ts';
import {
  activateCloudflareVersionWithProgress,
  assertCloudflareDeployTargetUnchanged,
  cloudflareCandidateActivationOptions,
  createCfActivationRunner,
  recordCloudflareActivation,
  reportCloudflareActivationFailure,
  formatCloudflareActivationError,
} from './deploy-cloudflare-helpers.ts';
import type { CloudflareMigration } from './deploy-cloudflare-migrate.ts';
import type { CloudflareDeploySource, CloudflarePreflight } from './deploy-cloudflare-preflight.ts';
import { readCloudflareEnvApiToken } from './deploy-cloudflare-token.ts';
import { log } from './deploy-helpers.ts';
import type { DeployProgress } from './deploy-progress.ts';
import { formatCloudflareSandboxUnavailable, BETTER_AUTH_SECRET_NAME } from './deploy-resources.ts';
import { printDeploySummary } from './deploy-summary.ts';
import type { CloudflareDeployDeps } from './deploy-types.ts';
import type { CliLogger } from './log-file.ts';
import { reconfirmWorkersBuildsPlaceholder, writeDeployOutputEntry } from './workers-builds.ts';
import type { WorkersBuildsContext } from './workers-builds.ts';
import { readWranglerManagedQueueCleanupCandidates } from './wrangler.ts';

/** Upload the verified Worker as a candidate version, probe it, and activate it. */
export async function publishCloudflareWorker(input: {
  readonly root: string;
  readonly deps: CloudflareDeployDeps;
  readonly exit: (code: number) => never;
  readonly cliLog: CliLogger;
  readonly reporter: CloudflareChildReporter;
  readonly atomic: boolean;
  readonly readinessAttempts?: number;
  readonly detectedFramework: ReturnType<typeof detectFramework>;
  readonly initialCloudflareCandidate: CloudflareCandidateReceipt | null;
  readonly source: CloudflareDeploySource;
  readonly preflight: CloudflarePreflight;
  readonly build: CloudflareBuild;
  readonly migration: CloudflareMigration;
  /** The recorded Wrangler output file, or null. */
  readonly deployOutputFile: string | null | undefined;
  /** Workers Builds as recorded before project code ran. */
  readonly workersBuilds: WorkersBuildsContext | null | undefined;
  /** Times the publish for the deploy's estimate. */
  readonly progress?: DeployProgress;
}): Promise<void> {
  const { root, deps, exit, cliLog, reporter, atomic, detectedFramework } = input;
  const { initialCloudflareCandidate } = input;
  const { configPath, needsSandbox, desired, analysis } = input.source;
  const {
    usesCf,
    existingWorker,
    pinnedHandoffLink,
    accountId,
    workerName,
    workersBuildsWorkerTag,
    workersBuildsPlaceholderVersionId,
    cfUploaderIsPinned,
    apiBaseUrl,
    complianceRegion,
    runWrangler,
    assertUploaderStillPinned,
    schemaFacts,
    approvedHandoffKv,
    workersDevSubdomain,
    readinessAccessOrigin,
  } = input.preflight;
  const { d1MigrateToken, generatedConfigPath, prepareBuildOutput } = input.build;
  const { workerWasMissingBeforeSecretProvisioning, initialAuthSecret, message, applyMigrations } =
    input.migration;

  const queueConsumerCleanup = readWranglerManagedQueueCleanupCandidates(configPath);
  const verifyTarget = () =>
    assertCloudflareDeployTargetUnchanged({
      root,
      existingWorker,
      pinnedHandoffLink,
      initialCloudflareCandidate,
      accountId,
      workerName,
    });
  verifyTarget();
  if (usesCf && !cfUploaderIsPinned()) {
    return exit(1);
  }
  const placeholderChanged = await reconfirmWorkersBuildsPlaceholder({
    placeholderVersionId: workersBuildsPlaceholderVersionId,
    workerName,
    accountId,
    apiBaseUrl,
    token: readCloudflareEnvApiToken(),
    fetchImpl: deps.tokenProbeFetch,
  });
  if (placeholderChanged) {
    log.error(placeholderChanged);
    return exit(1);
  }
  let appliedMigrations = 0;
  const cfOutput = usesCf ? await prepareBuildOutput() : null;
  if (!cfOutput && usesCf) {
    log.error('deploy: cf could not prepare the built Worker for deployment.');
    return exit(1);
  }
  const activationRunner = createCfActivationRunner({
    cfOutput,
    accountId,
    apiBaseUrl,
    workerName,
    configPath: generatedConfigPath,
    runWrangler,
    cfUploaderIsPinned,
    verifyCompatibilityRunner: assertUploaderStillPinned,
    reporter,
  });
  const pinActiveSecrets = createActiveSecretPinner({
    output: cfOutput,
    handoffPending: pinnedHandoffLink !== null,
    requiredNames: schemaFacts.requiredKeys,
    ...(initialAuthSecret ? { explicitNames: [BETTER_AUTH_SECRET_NAME] } : {}),
  });
  const hasVersionMetadata =
    readVersionMetadataBinding(parseRootWranglerConfig(generatedConfigPath)) !== undefined;
  const execution = await activateCloudflareVersionWithProgress(
    deps.activateVersion ?? activateCloudflareVersion,
    {
      ...cloudflareCandidateActivationOptions({
        root,
        rootConfigPath: configPath,
        uploadConfigPath: generatedConfigPath,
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
        approvedKv: approvedHandoffKv,
        previousWorkflowVersionId: input.build.previousWorkflowVersionId,
        queueConsumerCleanup,
      }),
      runWrangler: activationRunner,
      verifyUploader: cfOutput ? cfUploaderIsPinned : assertUploaderStillPinned,
      requireVersionMetadata: existingWorker === null || hasVersionMetadata,
      requirePreviewForReadiness: existingWorker !== null && !hasVersionMetadata,
      message,
      beforeUpload:
        applyMigrations &&
        (async () => {
          await cfOutput?.verifySettings?.();
          appliedMigrations = await applyMigrations();
          verifyTarget();
        }),
      allowFirstDeploymentBootstrap: workerWasMissingBeforeSecretProvisioning,
      ...(workersBuildsPlaceholderVersionId
        ? { adoptPlaceholderVersionId: workersBuildsPlaceholderVersionId }
        : {}),
      ...(pinActiveSecrets ? { pinActiveSecrets } : {}),
      atomic,
      ...(input.readinessAttempts !== undefined
        ? { readinessAttempts: input.readinessAttempts }
        : {}),
      ...(initialAuthSecret
        ? { candidateSecrets: { [BETTER_AUTH_SECRET_NAME]: initialAuthSecret } }
        : {}),
    },
    input.progress,
  );
  if (!execution.ok) {
    if (
      execution.reason === 'atomic-readiness-failed' ||
      execution.reason === 'atomic-readiness-access-denied'
    ) {
      // The atomic publish went live, so the saved candidate chain is stale.
      clearCloudflareCandidate(root);
    }
    await reportCloudflareActivationFailure(
      reporter,
      needsSandbox && execution.containersUnavailable
        ? formatCloudflareSandboxUnavailable()
        : formatCloudflareActivationError(execution),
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
  // Builds and other Wrangler-aware CI read the result from the trusted output file.
  writeDeployOutputEntry(
    input.deployOutputFile,
    {
      workerName,
      workerTag: workersBuildsWorkerTag,
      versionId: execution.versionId,
      url: execution.previewUrl,
    },
    (message) => log.warn(message),
  );
  printDeploySummary(
    {
      workerName,
      migrations: appliedMigrations,
      d1MigrationsCurrent: applyMigrations !== undefined && d1MigrateToken !== undefined,
      // Existing Worker handoffs preserve remote triggers rather than publishing source jobs.
      cronJobs: existingWorker ? undefined : analysis.jobs.length,
      queues: existingWorker ? undefined : desired.queues.length,
      framework: detectedFramework?.name,
    },
    execution.previewUrl,
  );
}
