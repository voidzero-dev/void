import {
  parsePlatformSignupAllowlistEntry,
  recordInstallationStep,
  transitionInstallation,
} from '@void/platform';
import type { PlatformLifecycleOperation, PlatformSignupAllowlistEntry } from '@void/platform';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { join } from 'pathslash';
import { log } from './output.ts';
import { publishInstallationAiLogging } from './platform-ai-logging-projection.ts';
import { verifyPlatformAuthenticationDatabase } from './platform-auth-database.ts';
import { fitPlatformHyperdriveToDatabase } from './platform-hyperdrive-connections.ts';
import { preparePlatformDatabaseSchema } from './platform-installer-database.ts';
import {
  requireId,
  recordResource,
  recordProvisionIntent,
  createResource,
  recordAdoptionIntent,
  hasProvisionIntent,
  reconcilePlatformInstallationResources,
  hash,
} from './platform-installer-resources.ts';
import { resolveBootstrapGitHubId } from './platform-installer-secrets.ts';
import type {
  InstallationCheckpointWriter,
  InstallerClient,
  PlatformDatabaseLifecycleLock,
  PlatformInstallerDependencies,
  PlatformInstallationResult,
  PlatformInstallRunState,
} from './platform-installer-types.ts';
import type { PlatformInstallPlan } from './platform-plan.ts';
import { writeInstallationManifest } from './platform-registry.ts';

export async function provisionInstallationServices(input: {
  readonly state: PlatformInstallRunState;
  readonly now: () => string;
  readonly releaseDatabaseLock: PlatformDatabaseLifecycleLock;
  readonly dependencies: PlatformInstallerDependencies;
  readonly writeRemoteInstallationCheckpoint: InstallationCheckpointWriter;
  readonly checkpointOperation: (phase: PlatformLifecycleOperation['phase']) => Promise<void>;
  readonly externalHyperdriveOriginHash: string | undefined;
  readonly runtime: PlatformRuntimeManifest;
  readonly runtimeDirectory: string;
  readonly sourcePlatformVersion: string | null;
  readonly hadPriorWorkers: boolean;
}): Promise<
  | PlatformInstallationResult
  | {
      zone: PlatformInstallPlan['zone'];
      zoneId: string;
      targetSandboxDrainProtocol: 0 | 1 | 2 | 3;
      prepareSandboxDrain: PlatformInstallerDependencies['prepareSandboxDrain'];
      sandboxDrainState: 'complete' | 'pending';
      ids: { [k: string]: string };
      entrypoints: Record<'api' | 'dispatch' | 'proxy' | 'tail', string> &
        Partial<Record<'emailGateway', string>>;
    }
> {
  const {
    state,
    now,
    releaseDatabaseLock,
    dependencies,
    writeRemoteInstallationCheckpoint,
    checkpointOperation,
    externalHyperdriveOriginHash,
    runtime,
    runtimeDirectory,
    sourcePlatformVersion,
    hadPriorWorkers,
  } = input;
  const { plan, secrets } = state;

  const routingAction = plan.actions.find((action) => action.key === 'routing-kv');
  if (!routingAction) {
    throw new Error('platform: The plan is missing the routing checkpoint action.');
  }
  if (routingAction.action === 'adopt') {
    throw new Error('platform: The routing checkpoint cannot be adopted.');
  }
  if (routingAction.action === 'reuse') {
    if (
      !state.manifest.resources.some((resource) => resource.key === routingAction.key) &&
      routingAction.id
    ) {
      state.manifest = recordResource(
        state.manifest,
        routingAction,
        routingAction.id,
        'created',
        now(),
      );
      writeInstallationManifest(state.manifest);
    }
  } else {
    state.manifest = recordProvisionIntent(state.manifest, routingAction, now());
    writeInstallationManifest(state.manifest);
    await releaseDatabaseLock.checkpoint?.(state.manifest);
    const routing = await createResource(
      dependencies.client,
      plan,
      routingAction,
      secrets.databaseUrl,
      '',
    );
    state.manifest = recordResource(state.manifest, routingAction, routing.id, 'created', now());
    writeInstallationManifest(state.manifest);
  }
  await writeRemoteInstallationCheckpoint(dependencies.client, plan, state.manifest);

  const zoneAction = plan.actions.find((action) => action.key === 'zone');
  let zone = plan.zone;
  if (zoneAction) {
    if (zoneAction.action === 'create') {
      state.manifest = recordProvisionIntent(state.manifest, zoneAction, now());
      writeInstallationManifest(state.manifest);
      await writeRemoteInstallationCheckpoint(dependencies.client, plan, state.manifest);
      zone = await dependencies.client.createZone(plan.account.id, zoneAction.name);
    }
    if (!zone) {
      throw new Error('platform: Cloudflare did not return the platform zone.');
    }
    if (zoneAction.action === 'adopt') {
      state.manifest = recordAdoptionIntent(state.manifest, zoneAction, zone.id, now());
      writeInstallationManifest(state.manifest);
      await writeRemoteInstallationCheckpoint(dependencies.client, plan, state.manifest);
    }
    state.manifest = recordResource(
      state.manifest,
      zoneAction,
      zone.id,
      zoneAction.action === 'adopt'
        ? 'adopted'
        : zoneAction.action === 'create' || hasProvisionIntent(state.manifest, zoneAction)
          ? 'created'
          : undefined,
      now(),
    );
    writeInstallationManifest(state.manifest);
    await writeRemoteInstallationCheckpoint(dependencies.client, plan, state.manifest);
    if (zone.status !== 'active') {
      state.manifest = transitionInstallation(state.manifest, 'waiting-for-dns', now());
      await checkpointOperation('waiting-for-dns');
      writeInstallationManifest(state.manifest);
      await writeRemoteInstallationCheckpoint(dependencies.client, plan, state.manifest);
      return {
        manifest: state.manifest,
        waitingForDns: true,
        waitingForSandboxDrain: false,
        zoneNameServers: zone.nameServers,
      };
    }
  }
  const zoneId = zone?.id ?? '';
  state.manifest = await reconcilePlatformInstallationResources(
    state.manifest,
    plan,
    secrets,
    zoneId,
    externalHyperdriveOriginHash,
    dependencies,
    now,
    writeRemoteInstallationCheckpoint,
    (next) => {
      state.manifest = next;
    },
  );

  dependencies.onProgress?.('Verifying uncached authentication database reads');
  const authenticationDatabase = state.manifest.resources.find(
    (resource) => resource.key === 'hyperdrive',
  );
  if (!authenticationDatabase) {
    throw new Error('platform: The authentication database resource is missing.');
  }
  await verifyPlatformAuthenticationDatabase(
    dependencies.client,
    plan.account.id,
    authenticationDatabase,
    secrets.databaseUrl,
  );
  await fitPlatformHyperdriveToDatabase({
    client: dependencies.client,
    accountId: plan.account.id,
    resource: authenticationDatabase,
    readConnectionSlots: releaseDatabaseLock.readConnectionSlots,
    onProgress: dependencies.onProgress,
  });

  state.manifest = await preparePlatformDatabaseSchema(
    state.manifest,
    runtime,
    runtimeDirectory,
    sourcePlatformVersion,
    hadPriorWorkers,
    plan,
    dependencies,
    releaseDatabaseLock,
    now,
    writeRemoteInstallationCheckpoint,
    (next) => {
      state.manifest = next;
    },
  );

  // First pass: the new proxy reads only ROUTING KV and may go live before the new API.
  await publishInstallationAiLogging({
    client: dependencies.client,
    accountId: plan.account.id,
    routingKvId: requireId(
      Object.fromEntries(state.manifest.resources.map((resource) => [resource.key, resource.id])),
      'routing-kv',
    ),
    databaseLock: releaseDatabaseLock,
    onProgress: dependencies.onProgress,
  });

  dependencies.onProgress?.('Checking platform safety');
  const targetSandboxDrainProtocol = runtime.safetyProtocols.sandboxDrain;
  const prepareSandboxDrain =
    dependencies.prepareSandboxDrain ?? releaseDatabaseLock.prepareSandboxDrain;
  if (targetSandboxDrainProtocol >= 1 && !prepareSandboxDrain) {
    throw new Error(
      'platform: The PostgreSQL lifecycle lock cannot establish the sandbox-drain safety checkpoint.',
    );
  }
  const sandboxDrainPreparation =
    targetSandboxDrainProtocol >= 1 && prepareSandboxDrain
      ? await prepareSandboxDrain(
          targetSandboxDrainProtocol >= 3 ? 3 : targetSandboxDrainProtocol >= 2 ? 2 : 0,
        )
      : null;
  if (
    sandboxDrainPreparation &&
    sandboxDrainPreparation.admissionProtocol < targetSandboxDrainProtocol
  ) {
    throw new Error(
      'platform: The database did not arm the Sandbox admission protocol required by this runtime.',
    );
  }
  const sandboxDrainState = sandboxDrainPreparation?.state ?? 'complete';
  if (
    targetSandboxDrainProtocol >= 1 &&
    state.manifest.safetyProtocols.sandboxDrain < targetSandboxDrainProtocol
  ) {
    state.manifest = {
      ...state.manifest,
      safetyProtocols: {
        ...state.manifest.safetyProtocols,
        sandboxDrain: targetSandboxDrainProtocol,
      },
      updatedAt: now(),
    };
    writeInstallationManifest(state.manifest);
    await writeRemoteInstallationCheckpoint(dependencies.client, plan, state.manifest);
  }

  state.manifest = transitionInstallation(state.manifest, 'deploying', now());
  await checkpointOperation('deploying');
  writeInstallationManifest(state.manifest);
  const ids = Object.fromEntries(
    state.manifest.resources.map((resource) => [resource.key, resource.id]),
  );
  const bootstrapStep = 'bootstrap-access:v1';
  if (!state.manifest.steps.some((step) => step.key === bootstrapStep)) {
    const routingKv = requireId(ids, 'routing-kv');
    await dependencies.client.putKvValue(plan.account.id, routingKv, 'signup:enabled', 'true');
    await dependencies.client.putKvValue(
      plan.account.id,
      routingKv,
      'signup:allowlist',
      JSON.stringify([]),
    );
    state.manifest = recordInstallationStep(
      state.manifest,
      {
        completedAt: now(),
        key: bootstrapStep,
        resultHash: hash(secrets.authenticationSetupJson ?? secrets.bootstrapGitHubId),
      },
      now(),
    );
    // The allowlist starts empty, so it has no username grants to convert or read back.
    state.manifest = recordInstallationStep(
      state.manifest,
      {
        completedAt: now(),
        key: SIGNUP_ALLOWLIST_IDENTITIES_STEP,
        resultHash: hash(SIGNUP_ALLOWLIST_IDENTITIES_STEP),
      },
      now(),
    );
    writeInstallationManifest(state.manifest);
  }
  if (!state.manifest.steps.some((step) => step.key === SIGNUP_ALLOWLIST_IDENTITIES_STEP)) {
    dependencies.onProgress?.('Converting GitHub username signup grants to accounts');
    const conversion = await convertSignupAllowlistUsernames(
      dependencies.client,
      plan.account.id,
      requireId(ids, 'routing-kv'),
    );
    if (conversion.unresolved.length > 0) {
      // Left unrecorded, so the next upgrade tries the remaining usernames again.
      log.warn(signupAllowlistUsernameWarning(conversion.unresolved));
    } else {
      state.manifest = recordInstallationStep(
        state.manifest,
        {
          completedAt: now(),
          key: SIGNUP_ALLOWLIST_IDENTITIES_STEP,
          resultHash: hash(SIGNUP_ALLOWLIST_IDENTITIES_STEP),
        },
        now(),
      );
      writeInstallationManifest(state.manifest);
    }
  }
  const entrypoints = Object.fromEntries(
    Object.entries(runtime.artifacts).map(([key, artifact]) => [
      key,
      join(runtimeDirectory, artifact.path),
    ]),
  ) as Record<'api' | 'dispatch' | 'proxy' | 'tail', string> &
    Partial<Record<'emailGateway', string>>;
  return {
    zone,
    zoneId,
    targetSandboxDrainProtocol,
    prepareSandboxDrain,
    sandboxDrainState,
    ids,
    entrypoints,
  };
}

const SIGNUP_ALLOWLIST_KEY = 'signup:allowlist';
const SIGNUP_ALLOWLIST_IDENTITIES_STEP = 'signup-allowlist-identities:v1';
// The GitHub login connection's ID is its kind, and its subject is the numeric account id.
const GITHUB_CONNECTION_ID = 'github';

/** The signup allowlist the API reads from ROUTING KV. */
export async function readSignupAllowlist(
  client: Pick<InstallerClient, 'getKvValue'>,
  accountId: string,
  routingKvId: string,
): Promise<Array<PlatformSignupAllowlistEntry>> {
  const raw = await client.getKvValue(accountId, routingKvId, SIGNUP_ALLOWLIST_KEY);
  if (!raw) {
    return [];
  }
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries)) {
    throw new Error('platform: The signup allowlist in ROUTING KV must be an array.');
  }
  return entries.map(parsePlatformSignupAllowlistEntry);
}

/** The GitHub usernames an allowlist still grants by name. */
export function signupAllowlistUsernames(
  entries: ReadonlyArray<PlatformSignupAllowlistEntry>,
): Array<string> {
  return entries.flatMap((entry) => (entry.type === 'github' ? [entry.pattern] : []));
}

export function signupAllowlistUsernameWarning(logins: ReadonlyArray<string>): string {
  return `The signup allowlist still grants GitHub usernames: ${logins.join(', ')}. A GitHub username can be renamed and then claimed by someone else, so grant the account instead. Run \`void platform upgrade\` to convert them, or for each one find the account id with \`gh api users/<login> --jq .id\`, then run \`void platform signup allow identity github <id>\` and \`void platform signup disallow github <login>\`.`;
}

/**
 * Replaces each GitHub username grant with a grant of the account that holds the username now, so a
 * later owner of a renamed username can't join. A username GitHub can't resolve (deleted, renamed,
 * rate limited) keeps its grant rather than locking out the person it named.
 */
export async function convertSignupAllowlistUsernames(
  client: Pick<InstallerClient, 'getKvValue' | 'putKvValue'>,
  accountId: string,
  routingKvId: string,
): Promise<{ converted: number; unresolved: Array<string> }> {
  const entries = await readSignupAllowlist(client, accountId, routingKvId);
  const granted = new Set(
    entries.flatMap((entry) =>
      entry.type === 'identity' ? [`${entry.connectionId}\n${entry.subject}`] : [],
    ),
  );
  const nextEntries: Array<PlatformSignupAllowlistEntry> = [];
  const unresolved: Array<string> = [];
  let resolved = 0;
  for (const entry of entries) {
    if (entry.type !== 'github') {
      nextEntries.push(entry);
      continue;
    }
    let subject: string;
    try {
      subject = await resolveBootstrapGitHubId(entry.pattern);
    } catch {
      unresolved.push(entry.pattern);
      nextEntries.push(entry);
      continue;
    }
    resolved++;
    const key = `${GITHUB_CONNECTION_ID}\n${subject}`;
    if (granted.has(key)) {
      continue;
    }
    granted.add(key);
    nextEntries.push({
      type: 'identity',
      connectionId: GITHUB_CONNECTION_ID,
      subject,
      // The account id alone doesn't tell an administrator who this is.
      note: entry.note ?? `GitHub @${entry.pattern}`,
    });
  }
  if (resolved > 0) {
    await client.putKvValue(
      accountId,
      routingKvId,
      SIGNUP_ALLOWLIST_KEY,
      JSON.stringify(nextEntries),
    );
  }
  return { converted: resolved, unresolved };
}
