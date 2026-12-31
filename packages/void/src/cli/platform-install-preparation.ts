import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPlatformDeploymentManifest,
  platformDashboardUrl,
  transitionInstallation,
  parsePlatformAuthenticationSetup,
  isWaitingForDeployments,
} from '@void/platform';
import type { PlatformDeploymentManifest, PlatformInstallationManifest } from '@void/platform';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { catchStop } from './interrupt.ts';
import { getErrorMessage } from './output.ts';
import {
  ensurePlatformAccessHealthChecks,
  platformPublicAccessCandidates,
  platformRetiredPublicAccess,
  verifyPlatformAccessHealthChecks,
} from './platform-access-health.ts';
import { verifyInstalledPlatformAccessProtection } from './platform-access-preflight.ts';
import {
  mergePlatformAccessCredentials,
  isPlatformAuthenticationPreparationKey,
} from './platform-access-setup.ts';
import type { InstallationAccessCredentials } from './platform-access-setup.ts';
import { PlatformAppAccessCredentialError } from './platform-app-access.ts';
import { PlatformCloudflareApiError } from './platform-cloudflare.ts';
import { listedProjects } from './platform-installer-database.ts';
import {
  assertRequiredPlatformSecrets,
  secretCheckpoint,
  checkpointAuthenticationResources,
} from './platform-installer-secrets.ts';
import { mergePlatformLiveAuthenticationDeployment } from './platform-installer-types.ts';
import type {
  PlatformDatabaseLifecycleLock,
  PlatformInstallerDependencies,
  PlatformInstallRunState,
  PlatformLiveAuthenticationState,
  PlatformOpenDeployment,
} from './platform-installer-types.ts';
import {
  readPendingInstallationSecrets,
  writeInstallationManifest,
  writePendingInstallationSecrets,
} from './platform-registry.ts';

function withAuthentication(
  deployment: PlatformDeploymentManifest,
  authentication: PlatformDeploymentManifest['authentication'],
): PlatformDeploymentManifest {
  return createPlatformDeploymentManifest({
    ...deployment,
    authentication,
    capabilities: {
      ...deployment.capabilities,
      githubOAuth: authentication.providers.includes('github'),
      googleOAuth: authentication.providers.includes('google'),
    },
  });
}

type InstallationAuthenticationInput = Readonly<{
  state: PlatformInstallRunState;
  runtime: PlatformRuntimeManifest;
  authenticationProtocolTransition: boolean;
  dependencies: PlatformInstallerDependencies;
}>;

function applyInstallationAuthentication(
  { state, runtime, authenticationProtocolTransition }: InstallationAuthenticationInput,
  liveAuthentication: PlatformLiveAuthenticationState | null | undefined,
): void {
  if (liveAuthentication) {
    state.authenticationEnforcementActive = liveAuthentication.sessionsRequired;
    if (liveAuthentication.sessionsRequired && !runtime.authenticationProtocolVersion) {
      throw new Error(
        'platform: This runtime cannot enforce the active authentication configuration. Use an authentication-compatible runtime.',
      );
    }
    const deployment = mergePlatformLiveAuthenticationDeployment(
      state.plan.deployment,
      liveAuthentication,
    );
    state.plan = { ...state.plan, deployment };
    if (!authenticationProtocolTransition) {
      state.manifest = { ...state.manifest, deployment };
    }
  }
  if (
    !liveAuthentication &&
    state.manifest.deployment.authentication.configurable &&
    !state.plan.deployment.authentication.configurable
  ) {
    state.plan = {
      ...state.plan,
      deployment: withAuthentication(
        state.plan.deployment,
        state.manifest.deployment.authentication,
      ),
    };
  }
  if (authenticationProtocolTransition && !state.plan.deployment.authentication.configurable) {
    state.plan = {
      ...state.plan,
      deployment: withAuthentication(state.plan.deployment, {
        providers: state.plan.deployment.authentication.providers,
        configurable: true,
      }),
    };
  }
}

async function verifyInstallationAccessSetup(
  { state, dependencies }: InstallationAuthenticationInput,
  liveAuthentication: PlatformLiveAuthenticationState | null | undefined,
): Promise<void> {
  const protection = liveAuthentication
    ? liveAuthentication.protection
    : state.secrets.authenticationSetupJson
      ? parsePlatformAuthenticationSetup(JSON.parse(state.secrets.authenticationSetupJson))
          .protection
      : null;
  if (!protection) {
    throw new Error(
      'platform: The active Access protection configuration is unavailable. Restore its database and encrypted setup checkpoint before maintenance.',
    );
  }
  dependencies.onProgress?.('Verifying current Access policies and protected origins');
  await (dependencies.verifyAccessProtection ?? verifyInstalledPlatformAccessProtection)({
    client: dependencies.client,
    manifest: state.manifest,
    plan: state.plan,
    dashboardUrl: platformDashboardUrl(state.plan.deployment),
    protection,
    checkpoint: secretCheckpoint(state.secrets, state.workerSecretUpdateIntent),
  });
}

/** `plan.deployment` must have the authentication settings of the platform database. */
type InstallationAccessState = Pick<PlatformInstallRunState, 'plan' | 'secrets'>;

function installationAccessCredentials(
  state: InstallationAccessState,
): InstallationAccessCredentials | undefined {
  if (!state.secrets.accessCredentialsJson) {
    return undefined;
  }
  const credentials: unknown = JSON.parse(state.secrets.accessCredentialsJson);
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new Error('platform: Invalid saved Access credentials.');
  }
  // Lifecycle HTTP calls use API/proxy origins. Retain optional dashboard credentials
  // in recovery storage without activating them, including after protection removal.
  const origins = [state.plan.apiUrl, state.plan.proxyUrl];
  return mergePlatformAccessCredentials(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(credentials).filter(([origin]) => origins.includes(origin)),
      ),
    ),
    origins,
    state.plan.deployment.authentication.accessProtection === true,
  );
}

/**
 * Uses the saved Access credentials of the API and the proxy in the requests of this process.
 * Keep a saved service token available if Access rejects the user's sign-in during preflight.
 */
export function activateInstallationAccessCredentials(
  state: InstallationAccessState,
): InstallationAccessCredentials | undefined {
  const merged = installationAccessCredentials(state);
  if (merged) {
    process.env.VOID_ACCESS_CREDENTIALS = merged.credentials;
  }
  return merged;
}

export async function preflightInstallationAuthentication(
  input: InstallationAuthenticationInput,
  lock: Pick<PlatformDatabaseLifecycleLock, 'readAuthenticationState'>,
): Promise<PlatformLiveAuthenticationState | null> {
  const liveAuthentication = (await lock.readAuthenticationState?.()) ?? null;
  // Use the same deployment decisions as preparation while keeping the current checkpoint.
  const preview = { ...input, state: { ...input.state } };
  applyInstallationAuthentication(preview, liveAuthentication);
  installationAccessCredentials(preview.state);
  checkpointAuthenticationResources(
    preview.state.manifest,
    preview.state.secrets,
    preview.state.manifest.updatedAt,
  );
  if (preview.state.plan.deployment.authentication.accessProtection) {
    await verifyInstallationAccessSetup(preview, liveAuthentication);
    if (!input.dependencies.prepareHealthAccess) {
      await verifyPlatformAccessHealthChecks({
        client: preview.dependencies.client,
        manifest: preview.state.manifest,
        plan: preview.state.plan,
        checkpoint: secretCheckpoint(preview.state.secrets, preview.state.workerSecretUpdateIntent),
      });
    }
  } else if (!input.dependencies.prepareHealthAccess) {
    // Stop before changes when this upgrade adds a hostname that Default-Deny would block.
    const checkpoint = secretCheckpoint(
      preview.state.secrets,
      preview.state.workerSecretUpdateIntent,
    );
    const target = { manifest: preview.state.manifest, plan: preview.state.plan, checkpoint };
    if (platformPublicAccessCandidates(target).targets.length) {
      await verifyPlatformAccessHealthChecks({ ...target, client: preview.dependencies.client });
    }
  }
  return liveAuthentication;
}

/** A command that stopped before it changed anything, so there is nothing to recover. */
export class PlatformUnchangedError extends Error {}

/** Opens admission again after a rollback that was killed while it waited for deployments. */
export function reopenDeploymentAdmission(
  manifest: PlatformInstallationManifest,
  updatedAt: string,
): PlatformInstallationManifest {
  return isWaitingForDeployments(manifest)
    ? { ...manifest, status: 'installed', updatedAt }
    : manifest;
}

/** Longer than a lease of 18 minutes and `QUEUED_DEPLOYMENT_START_MS` after it. */
const DEPLOYMENT_DRAIN_WAIT_MS = 25 * 60_000;

/**
 * A working queue starts a deployment within this time, also when its first message was lost: the
 * platform sends another one after 2 minutes, from a cron trigger that runs every 2 minutes.
 */
const QUEUED_DEPLOYMENT_START_MS = 5 * 60_000;

/**
 * Waits for the deployments that the platform admitted. Admission has to be closed before, so no other
 * one is added.
 *
 * Only the installed platform can end a deployment, and it can be too broken to do that. So when the
 * target can end them too, this leaves it the ones that no Worker runs. A queued one can still start,
 * and counts as stuck once none has been running for `queuedStartMs`.
 */
export async function waitForRunningDeployments(
  readOpenDeployments: () => Promise<ReadonlyArray<PlatformOpenDeployment>>,
  {
    targetEndsDeployments,
    waitMs = DEPLOYMENT_DRAIN_WAIT_MS,
    queuedStartMs = QUEUED_DEPLOYMENT_START_MS,
    pollMs = 2000,
    signal,
    onProgress,
  }: Readonly<{
    targetEndsDeployments: boolean;
    waitMs?: number;
    queuedStartMs?: number;
    pollMs?: number;
    signal?: AbortSignal;
    onProgress?: (message: string) => void;
  }>,
): Promise<void> {
  const startedAt = Date.now();
  let lastRunningAt = startedAt;
  for (;;) {
    const open = await readOpenDeployments();
    if (open.some(({ state }) => state === 'running')) {
      lastRunningAt = Date.now();
    }
    const queuedCanStart = Date.now() - lastRunningAt < queuedStartMs;
    const awaited = open.filter(
      ({ state }) =>
        !targetEndsDeployments || state === 'running' || (state === 'queued' && queuedCanStart),
    );
    if (awaited.length === 0) {
      return;
    }
    if (Date.now() + pollMs - startedAt > waitMs) {
      throw new Error(
        [
          "platform: Deployments of these projects didn't end in time:",
          ...listedProjects([...new Set(awaited.map(({ slug }) => slug))]),
          targetEndsDeployments
            ? 'Nothing changed. Try again when they have ended.'
            : "Nothing changed. The chosen runtime can't end them, so the installed version has to. Run `void platform repair` in case it's broken, and try again when they have ended. Or choose a later runtime.",
        ].join('\n'),
      );
    }
    const deployments = awaited.length === 1 ? '1 deployment' : `${awaited.length} deployments`;
    onProgress?.(`Waiting for ${deployments} to end. New ones can't start until then`);
    await delay(pollMs, undefined, { signal });
  }
}

/**
 * For a runtime that can't finish or clean up what a deployment does: closes admission, waits for the
 * running deployments, and then runs `check`. Its answer holds while admission is closed: deployments
 * create most of what it looks for, and the API adds a custom domain only while they're on in the saved
 * record. When a step fails, or when a signal stops the command, admission opens again.
 *
 * Closed admission is the only thing it saves, so the caller must not have saved anything else yet.
 */
export async function drainDeployments({
  state,
  dependencies,
  lock: { checkpoint, readOpenDeployments },
  targetEndsDeployments,
  check,
  now,
}: Readonly<{
  state: Pick<PlatformInstallRunState, 'manifest'>;
  dependencies: Pick<PlatformInstallerDependencies, 'onProgress'>;
  lock: Pick<PlatformDatabaseLifecycleLock, 'checkpoint' | 'readOpenDeployments'>;
  /** Whether the chosen runtime can end a deployment that the installed one admitted. */
  targetEndsDeployments: boolean;
  check: () => Promise<void>;
  now: () => string;
}>): Promise<void> {
  if (!checkpoint || !readOpenDeployments) {
    throw new Error('platform: The database lifecycle lock cannot wait for running deployments.');
  }
  const save = async (manifest: PlatformInstallationManifest) => {
    state.manifest = manifest;
    writeInstallationManifest(manifest);
    await checkpoint(manifest);
  };
  const before = state.manifest;
  // Admission takes a shared row lock on this record in the transaction that creates its deployment
  // job, and only `installed` admits one. So saving another status closes it before the first read.
  const admitsDeployments = before.status === 'installed';
  using interrupted = catchStop();
  try {
    if (admitsDeployments) {
      await save(transitionInstallation(before, 'provisioning', now()));
    }
    dependencies.onProgress?.('Waiting for running deployments to end');
    await waitForRunningDeployments(readOpenDeployments, {
      targetEndsDeployments,
      signal: interrupted.signal,
      onProgress: dependencies.onProgress,
    });
    await check();
    interrupted.signal.throwIfAborted();
  } catch (error) {
    const reason = interrupted.signal.aborted
      ? 'platform: Stopped. Nothing changed.'
      : getErrorMessage(error);
    try {
      if (admitsDeployments) {
        await save({ ...before, updatedAt: now() });
      }
    } catch (saveError) {
      throw new PlatformUnchangedError(
        `${reason} New deployments still fail, because the platform's record couldn't be saved: ${getErrorMessage(saveError)} Run the command again.`,
        { cause: error },
      );
    }
    throw new PlatformUnchangedError(reason, { cause: error });
  }
}

export async function prepareInstallationAuthentication(
  input: InstallationAuthenticationInput &
    Readonly<{
      releaseDatabaseLock: PlatformDatabaseLifecycleLock;
      now: () => string;
      checkedAuthentication?: PlatformLiveAuthenticationState | null;
    }>,
): Promise<void> {
  const { state, releaseDatabaseLock, now, dependencies, checkedAuthentication } = input;
  const { authenticationProtocolTransition } = input;
  const { workerSecretUpdateIntent } = state;
  const liveAuthentication =
    checkedAuthentication === undefined
      ? await releaseDatabaseLock.readAuthenticationState?.()
      : checkedAuthentication;
  applyInstallationAuthentication(input, liveAuthentication);
  activateInstallationAccessCredentials(state);
  state.manifest = checkpointAuthenticationResources(state.manifest, state.secrets, now());
  writeInstallationManifest(state.manifest);
  await releaseDatabaseLock.checkpoint?.(state.manifest);
  dependencies.onProgress?.('Checking and creating Cloudflare resources');
  if (
    !authenticationProtocolTransition &&
    JSON.stringify(state.manifest.deployment) !== JSON.stringify(state.plan.deployment)
  ) {
    state.manifest = {
      ...state.manifest,
      deployment: state.plan.deployment,
      updatedAt: now(),
    };
    writeInstallationManifest(state.manifest);
    await releaseDatabaseLock.checkpoint?.(state.manifest);
  }
  if (state.manifest.status !== 'provisioning') {
    state.manifest = transitionInstallation(state.manifest, 'provisioning', now());
    writeInstallationManifest(state.manifest);
  }

  if (dependencies.prepareAuthentication) {
    dependencies.onProgress?.('Preparing platform authentication');
    try {
      state.secrets = {
        ...state.secrets,
        ...(await dependencies.prepareAuthentication(state.manifest, state.secrets)),
      };
    } catch (error) {
      // Preserve provider secrets/ambiguous-create intents written while the preparation
      // hook was running; the outer failure checkpoint must not erase that recovery data.
      const latest = readPendingInstallationSecrets(state.manifest) ?? {};
      state.secrets = {
        ...state.secrets,
        authenticationPreparation: Object.fromEntries(
          Object.entries(latest).filter(([name]) => isPlatformAuthenticationPreparationKey(name)),
        ),
        authenticationSetupJson:
          latest.authenticationSetupJson || state.secrets.authenticationSetupJson,
        authSetupToken: latest.authSetupToken || state.secrets.authSetupToken,
        authBootstrapCode: latest.authBootstrapCode || state.secrets.authBootstrapCode,
        accessProvisioningJson:
          latest.accessProvisioningJson || state.secrets.accessProvisioningJson,
        accessCredentialsJson: latest.accessCredentialsJson || state.secrets.accessCredentialsJson,
      };
      state.manifest = checkpointAuthenticationResources(state.manifest, state.secrets, now());
      writeInstallationManifest(state.manifest);
      await releaseDatabaseLock.checkpoint?.(state.manifest);
      throw error;
    }
    const latest = readPendingInstallationSecrets(state.manifest) ?? {};
    state.secrets = {
      ...state.secrets,
      authenticationPreparation: Object.fromEntries(
        Object.entries(latest).filter(([name]) => isPlatformAuthenticationPreparationKey(name)),
      ),
    };
    state.manifest = checkpointAuthenticationResources(state.manifest, state.secrets, now());
    writeInstallationManifest(state.manifest);
    await releaseDatabaseLock.checkpoint?.(state.manifest);
    activateInstallationAccessCredentials(state);
    assertRequiredPlatformSecrets(state.plan, state.manifest, state.secrets);
    if (
      state.secrets.authenticationSetupJson &&
      createHash('sha256')
        .update(state.secrets.authBootstrapCode ?? '')
        .digest('hex') !==
        parsePlatformAuthenticationSetup(JSON.parse(state.secrets.authenticationSetupJson))
          .bootstrapCredentialHash
    ) {
      throw new Error(
        'platform: Prepared authentication does not match its administrator setup code.',
      );
    }
    writePendingInstallationSecrets(state.manifest, {
      ...secretCheckpoint(state.secrets, workerSecretUpdateIntent),
      databaseClaimState: 'claimed',
    });
  }

  const appAccessSetupRequired =
    !!state.plan.deployment.appAccess &&
    !state.manifest.steps.some((step) => step.key === 'app-access-initialized:v1');
  if (appAccessSetupRequired) {
    if (dependencies.prepareAppAccess) {
      try {
        const appAccessSetupJson = await dependencies.prepareAppAccess(
          state.manifest,
          state.secrets,
        );
        const latest = readPendingInstallationSecrets(state.manifest) ?? {};
        state.secrets = {
          ...state.secrets,
          appAccessSetupJson,
          authenticationPreparation: Object.fromEntries(
            Object.entries(latest).filter(([key]) => isPlatformAuthenticationPreparationKey(key)),
          ),
        };
        writePendingInstallationSecrets(state.manifest, {
          ...secretCheckpoint(state.secrets, workerSecretUpdateIntent),
          databaseClaimState: 'claimed',
        });
      } catch (error) {
        const latest = readPendingInstallationSecrets(state.manifest) ?? {};
        state.secrets = {
          ...state.secrets,
          appAccessSetupJson: latest.appAccessSetupJson || state.secrets.appAccessSetupJson,
          authenticationPreparation: Object.fromEntries(
            Object.entries(latest).filter(([key]) => isPlatformAuthenticationPreparationKey(key)),
          ),
        };
        throw error;
      }
    }
    if (!state.secrets.appAccessSetupJson) {
      throw new Error(
        'platform: Restore the encrypted app access setup checkpoint before resuming.',
      );
    }
    if (!state.secrets.appAccessSetupToken) {
      if (
        state.manifest.resources.some(
          (resource) => resource.key === 'api-worker' && resource.state === 'ready',
        )
      ) {
        throw new Error(
          'platform: Restore the encrypted app access setup authority before resuming.',
        );
      }
      state.secrets = { ...state.secrets, appAccessSetupToken: randomBytes(32).toString('hex') };
      writePendingInstallationSecrets(state.manifest, {
        ...secretCheckpoint(state.secrets, workerSecretUpdateIntent),
        databaseClaimState: 'claimed',
      });
    }
  }
  if (
    checkedAuthentication === undefined &&
    state.plan.deployment.authentication.accessProtection
  ) {
    await verifyInstallationAccessSetup(input, liveAuthentication);
  }
  const publicAccess = {
    manifest: state.manifest,
    plan: state.plan,
    checkpoint: secretCheckpoint(state.secrets, workerSecretUpdateIntent),
  };
  if (
    state.plan.deployment.authentication.accessProtection ||
    (appAccessSetupRequired &&
      state.secrets.appAccessSetupJson &&
      (JSON.parse(state.secrets.appAccessSetupJson) as { managed?: unknown }).managed === true) ||
    platformPublicAccessCandidates(publicAccess).targets.length ||
    platformRetiredPublicAccess(publicAccess).length
  ) {
    dependencies.onProgress?.('Preparing Access for authenticated platform health checks');
    try {
      await (dependencies.prepareHealthAccess ?? ensurePlatformAccessHealthChecks)({
        client: dependencies.client,
        manifest: state.manifest,
        plan: state.plan,
        checkpoint: secretCheckpoint(state.secrets, workerSecretUpdateIntent),
        notify: (message) => dependencies.onProgress?.(message),
        save: (accessHealthProvisioningJson) => {
          state.secrets = { ...state.secrets, accessHealthProvisioningJson };
          state.manifest = checkpointAuthenticationResources(state.manifest, state.secrets, now());
          writePendingInstallationSecrets(state.manifest, {
            ...secretCheckpoint(state.secrets, workerSecretUpdateIntent),
            databaseClaimState: 'claimed',
          });
          writeInstallationManifest(state.manifest);
        },
      });
    } catch (error) {
      if (
        appAccessSetupRequired &&
        state.secrets.appAccessSetupJson &&
        (JSON.parse(state.secrets.appAccessSetupJson) as { managed?: unknown }).managed &&
        error instanceof PlatformCloudflareApiError &&
        [401, 403].includes(error.status)
      ) {
        state.secrets = {
          ...state.secrets,
          authenticationPreparation: {
            ...state.secrets.authenticationPreparation,
            appAccessTokenRejected: 'true',
          },
        };
        writePendingInstallationSecrets(
          state.manifest,
          secretCheckpoint(state.secrets, workerSecretUpdateIntent),
        );
        throw new PlatformAppAccessCredentialError(
          'platform: App access token rejected while preparing health checks. Resume installation to provide a replacement.',
        );
      }
      throw error;
    } finally {
      await releaseDatabaseLock.checkpoint?.(state.manifest);
    }
  }
}
