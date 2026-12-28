import { PLATFORM_DISABLED_KEY } from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { ensurePlatformAccessToken } from './cf-access.ts';
import { getErrorMessage } from './output.ts';
import {
  interruptedWorkerCutover,
  verifyRestoredPlatformWorkers,
  workerCutoverRollsForward,
} from './platform-installer-cutover.ts';
import { verifyPlatformHealth } from './platform-installer-health.ts';
import { createPlatformHealthProbeToken } from './platform-installer-secrets.ts';
import type {
  InstallationCheckpointWriter,
  PlatformInstallerDependencies,
  PlatformInstallRunState,
} from './platform-installer-types.ts';
import { platformWorkersDevUrl } from './platform-plan.ts';

/** Why apps stay offline after a failed run, even if Void restored the previous Workers. */
export const STAY_PAUSED_REASONS = {
  alreadyPaused: 'they were already offline when this command started',
  authentication: 'a change to the sign-in or app access settings had started',
  credentials: 'this command replaces credentials, and the previous version has the old ones',
  disabled: 'the platform is disabled',
  neverOnline: 'the platform was never online',
  newVersion: 'the new version is deployed, but this command did not finish',
  sandboxes:
    'the database now requires protection for Sandboxes that the previous version does not have',
} as const;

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

/**
 * Put apps back online after a failed run, if the version from before the run serves them again.
 * Returns why apps stay offline, or null when they are online.
 */
export async function reopenPreviousPlatform(input: {
  readonly previous: PlatformInstallationManifest;
  readonly state: PlatformInstallRunState;
  readonly dependencies: PlatformInstallerDependencies;
  readonly routingKvId: string;
  readonly rollbackComplete: boolean;
  readonly failedVersion: string;
  readonly writeRemoteInstallationCheckpoint: InstallationCheckpointWriter;
}): Promise<string | null> {
  const { dependencies, failedVersion, previous, routingKvId, state } = input;
  const { manifest, plan } = state;
  if (state.stayPausedReason) {
    return state.stayPausedReason;
  }
  const generation =
    state.workerCutoverGeneration || interruptedWorkerCutover(manifest)?.generation;
  if (generation && workerCutoverRollsForward(manifest, generation)) {
    return STAY_PAUSED_REASONS.newVersion;
  }
  if (!input.rollbackComplete) {
    return `Void did not restore every Worker of version ${previous.platformVersion}`;
  }
  try {
    dependencies.onProgress?.(`Checking version ${previous.platformVersion} again`);
    if (generation) {
      await verifyRestoredPlatformWorkers(manifest, generation, dependencies.client);
    }
    await verifyInstallationHealth({
      state,
      dependencies,
      installation: {
        ...previous,
        apiUrl: previous.endpoints.apiUrl ?? plan.apiUrl,
        proxyUrl: previous.endpoints.proxyUrl ?? plan.proxyUrl,
      },
      replacedVersion: failedVersion,
    });
    // This write fails when the run lost the database lock. Another command can hold it then,
    // and the flag can be its own.
    await input.writeRemoteInstallationCheckpoint(dependencies.client, plan, manifest);
    await dependencies.client.deleteKvValue(plan.account.id, routingKvId, PLATFORM_DISABLED_KEY);
    return null;
  } catch (error) {
    return `Void could not confirm that version ${previous.platformVersion} works again: ${getErrorMessage(error)}`;
  }
}
