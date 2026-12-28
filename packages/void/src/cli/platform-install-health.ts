import { setTimeout as delay } from 'node:timers/promises';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '@void/platform';
import type { PlatformInstallationManifest, PlatformProtocolLevels } from '@void/platform';
import { ensurePlatformAccessToken } from './cf-access.ts';
import { getErrorMessage } from './output.ts';
import {
  interruptedWorkerCutover,
  stablePublicEndpointState,
  verifyRestoredPlatformWorkers,
} from './platform-installer-cutover.ts';
import { verifyPlatformHealth } from './platform-installer-health.ts';
import { createPlatformHealthProbeToken } from './platform-installer-secrets.ts';
import type {
  InstallerClient,
  PlatformDatabaseLifecycleLock,
  PlatformInstallerDependencies,
  PlatformInstallRunState,
} from './platform-installer-types.ts';
import { platformWorkersDevUrl } from './platform-plan.ts';
import { unsupportedPlatformProtocols } from './platform-protocol-levels.ts';

/** Check one version of an installation at its own addresses. */
export async function verifyInstallationHealth(input: {
  readonly state: PlatformInstallRunState;
  readonly dependencies: PlatformInstallerDependencies;
  readonly installation: Pick<PlatformInstallationManifest, 'deployment'> & {
    readonly apiUrl: string;
    readonly proxyUrl: string;
    readonly platformVersion: string;
    readonly usageProtocolVersion: 0 | 1 | 2;
  };
  /** The version that Cloudflare can still serve for a short time. */
  readonly replacedVersion: string | null;
}): Promise<void> {
  const { dependencies, installation, replacedVersion } = input;
  const { manifest, plan } = input.state;
  const { apiUrl, deployment, platformVersion, proxyUrl } = installation;
  const { apiWorker, dispatchWorker, emailGatewayWorker, proxyWorker } = deployment.resources;
  const emailGatewayUrl = deployment.capabilities.email
    ? platformWorkersDevUrl(plan, emailGatewayWorker)
    : undefined;
  const { accessProtection } = plan.deployment.authentication;
  if (accessProtection) {
    ensurePlatformAccessToken(apiUrl, false, true);
    ensurePlatformAccessToken(proxyUrl, false, true);
  }
  await (dependencies.verifyHealth ?? verifyPlatformHealth)(
    apiUrl,
    manifest.id,
    proxyUrl,
    deployment.application.baseDomain,
    platformVersion,
    installation.usageProtocolVersion,
    createPlatformHealthProbeToken(manifest.ownershipNonce),
    undefined,
    deployment.application.zoneName ? undefined : platformWorkersDevUrl(plan, dispatchWorker),
    {
      accountName: plan.account.name,
      ...(replacedVersion && replacedVersion !== platformVersion
        ? { previousVersion: replacedVersion }
        : {}),
      onProgress: dependencies.onProgress,
      ...(accessProtection ? { accessProtected: true } : {}),
      workers: [
        apiWorker,
        proxyWorker,
        ...(emailGatewayUrl ? [emailGatewayWorker] : []),
        dispatchWorker,
      ],
      resumeCommand: dependencies.resumeCommand,
      ...(emailGatewayUrl ? { emailGatewayUrl } : {}),
    },
  );
}

/** What decides whether apps can use the version from before a failed run. */
export type FailedPlatformRun = Readonly<{
  error: unknown;
  previous: PlatformInstallationManifest;
  failedVersion: string;
  /** The protocol levels of the runtime that this run installed. */
  failedLevels: PlatformProtocolLevels;
  /** Apps were offline before this run. */
  offlineBefore: boolean;
  /** This run paused apps, or they were already paused. */
  trafficPaused: boolean;
  /** This run gave up the previous Workers. */
  newVersionDeployed: boolean;
  /** This run changed a Worker, or continued a run that did. */
  workersChanged: boolean;
  /** Void has undone each Worker change that it knows of. */
  workersRestored: boolean;
}>;

/**
 * Put apps back online after a failed run if the version from before it can serve them.
 * Returns the sentence that tells the operator whether apps are online.
 */
export async function reopenPreviousPlatform(input: {
  readonly run: FailedPlatformRun;
  readonly state: PlatformInstallRunState;
  readonly dependencies: PlatformInstallerDependencies;
  readonly routingKvId: string;
  readonly releaseDatabaseLock: Pick<PlatformDatabaseLifecycleLock, 'checkpoint'>;
}): Promise<string> {
  const { dependencies, routingKvId, run, state } = input;
  const { failedVersion, newVersionDeployed, previous } = run;
  const { client } = dependencies;
  const accountId = state.plan.account.id;
  let offlineReason: string | null;
  let unconfirmed: string | null = null;
  if (run.offlineBefore) {
    offlineReason = 'they were already offline before this command';
  } else if (newVersionDeployed) {
    offlineReason = `version ${failedVersion} is deployed, but this command did not finish`;
  } else {
    const supported = supportsFailedRun(run, state);
    if (!run.workersRestored) {
      unconfirmed = unconfirmedVersion(previous);
    } else {
      unconfirmed = await checkPreviousPlatform(run, state, dependencies, supported);
    }
    offlineReason =
      unconfirmed ??
      (supported
        ? null
        : `version ${previous.platformVersion} may not support what this command changed`);
  }
  if (run.trafficPaused && !offlineReason) {
    try {
      // This fails when the run lost the database lock. Another command can hold it then, and
      // the pause can be its own.
      await input.releaseDatabaseLock.checkpoint?.(state.manifest);
      await resumePlatformTraffic(client, accountId, routingKvId);
    } catch (error) {
      offlineReason = `Void could not resume traffic: ${withoutFinalPeriod(getErrorMessage(error))}`;
    }
  }
  // Cloudflare can apply a request and fail to respond, so only the saved value tells whether
  // apps are paused.
  let paused: boolean;
  try {
    paused =
      (await client.getKvValue(accountId, routingKvId, PLATFORM_DISABLED_KEY)) ===
      PLATFORM_DISABLED_VALUE;
  } catch (error) {
    return `Void could not check whether apps are online: ${withoutFinalPeriod(getErrorMessage(error))}.`;
  }
  const workersServeApps = newVersionDeployed
    ? state.manifest.desiredState !== 'disabled'
    : stablePublicEndpointState(previous);
  if (paused || !workersServeApps) {
    return offlineReason ? `Apps are offline because ${offlineReason}.` : 'Apps are offline.';
  }
  return unconfirmed
    ? `Apps are online, but ${unconfirmed}.`
    : `Apps are online on version ${newVersionDeployed ? failedVersion : previous.platformVersion}.`;
}

function supportsFailedRun(run: FailedPlatformRun, state: PlatformInstallRunState): boolean {
  const levels = run.previous.runtime?.protocolLevels;
  return (
    !state.accessSetupStarted &&
    levels !== undefined &&
    unsupportedPlatformProtocols(state.manifest, run.failedLevels, levels).size === 0
  );
}

/** Returns what Void could not confirm about the previous version, or null when it serves apps. */
async function checkPreviousPlatform(
  run: FailedPlatformRun,
  state: PlatformInstallRunState,
  dependencies: PlatformInstallerDependencies,
  supported: boolean,
): Promise<string | null> {
  const { previous } = run;
  const { manifest, plan } = state;
  const generation =
    state.workerCutoverGeneration || interruptedWorkerCutover(manifest)?.generation;
  try {
    if (generation) {
      await verifyRestoredPlatformWorkers(manifest, generation, dependencies.client);
    }
    // The health check can take minutes. Its result only matters if apps are paused and can
    // resume, and Workers that did not change don't need it.
    if (!run.workersChanged || !run.trafficPaused || !supported) {
      return null;
    }
    dependencies.onProgress?.(`Checking version ${previous.platformVersion} again`);
    await verifyInstallationHealth({
      state,
      dependencies,
      installation: {
        ...previous,
        apiUrl: previous.endpoints.apiUrl ?? plan.apiUrl,
        proxyUrl: previous.endpoints.proxyUrl ?? plan.proxyUrl,
      },
      replacedVersion: run.failedVersion,
    });
    return null;
  } catch (error) {
    const message = getErrorMessage(error);
    // Both versions can fail in the same way. The error already says how.
    return message === getErrorMessage(run.error)
      ? unconfirmedVersion(previous)
      : `${unconfirmedVersion(previous)}: ${withoutFinalPeriod(message)}`;
  }
}

function unconfirmedVersion(previous: PlatformInstallationManifest): string {
  return `Void could not confirm that version ${previous.platformVersion} is running and healthy`;
}

async function resumePlatformTraffic(
  client: InstallerClient,
  accountId: string,
  routingKvId: string,
): Promise<void> {
  for (const wait of [250, 1000]) {
    try {
      await client.deleteKvValue(accountId, routingKvId, PLATFORM_DISABLED_KEY);
      return;
    } catch {
      await delay(wait);
    }
  }
  await client.deleteKvValue(accountId, routingKvId, PLATFORM_DISABLED_KEY);
}

function withoutFinalPeriod(message: string): string {
  return message.replace(/\.$/, '');
}
