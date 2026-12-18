import { createHash } from 'node:crypto';
import {
  PLATFORM_HEALTH_HOSTNAME_LABEL,
  parsePlatformAppAccessSetup,
  platformAccessDefaultDenyApplies,
  platformAccessHasHealthOverride,
  platformAccessHostnameMatches,
} from '@void/platform';
import type { PlatformAppAccessSetup, PlatformInstallationManifest } from '@void/platform';
import { getErrorMessage } from './output.ts';
import {
  PLATFORM_PUBLIC_ACCESS_POLICY,
  PlatformAccessClient,
  platformAccessPublicApplication,
  createPlatformAccessResource,
  platformAccessFingerprint,
  platformAccessPublicDestinations,
  readRecordedPublicApplication,
  recoverPlatformAccessResource,
  verifyPublicApplication,
} from './platform-access-provision.ts';
import type {
  PlatformAccessCheckpoint,
  PlatformAccessResource,
} from './platform-access-provision.ts';
import { parsePlatformAccessSetupSpec } from './platform-access-setup.ts';
import { PlatformCloudflareApiError, PlatformCloudflareClient } from './platform-cloudflare.ts';
import type { PlatformInstallPlan } from './platform-plan.ts';

/** These reserved endpoints require Void's probe token and cannot serve application traffic. */
export function platformAccessHealthTargets(
  plan: PlatformInstallPlan,
): ReadonlyArray<{ key: string; destination: string }> {
  const dispatch = plan.deployment.application.zoneName
    ? `${PLATFORM_HEALTH_HOSTNAME_LABEL}.${plan.deployment.application.baseDomain}`
    : `${plan.deployment.resources.dispatchWorker}.${plan.workersSubdomain}.workers.dev`;
  const destination = `${dispatch}/health`;
  return [
    {
      key: `health-dispatch-${createHash('sha256').update(destination).digest('hex').slice(0, 12)}`,
      destination,
    },
  ];
}

/** The one path on the API hostname that the workload identity issuer exception makes public. */
export function platformAccessWorkloadIdentityDestination(apiUrl: string): string {
  return `${new URL(apiUrl).hostname.toLowerCase()}/oidc/.well-known`;
}

/**
 * Federation services fetch the workload identity issuer's discovery document
 * and JWKS anonymously (design record 0107). With company Access on the API
 * origin, a path-scoped exception keeps exactly that prefix reachable; the API
 * serves only two read-only documents under it.
 */
export function platformAccessWorkloadIdentityTargets(
  plan: PlatformInstallPlan,
): ReadonlyArray<{ key: string; destination: string }> {
  if (
    !plan.deployment.authentication.accessProtection ||
    !plan.deployment.capabilities.workloadIdentity
  ) {
    return [];
  }
  const destination = platformAccessWorkloadIdentityDestination(plan.apiUrl);
  return [
    {
      key: `oidc-api-${createHash('sha256').update(destination).digest('hex').slice(0, 12)}`,
      destination,
    },
  ];
}

export type PlatformPublicAccessTarget = Readonly<{
  key: string;
  label: string;
  hostname: string;
  workerName: string;
  workerKey: 'api-worker' | 'proxy-worker' | 'email-gateway-worker';
}>;

/**
 * Hostnames that must stay reachable without Cloudflare Access when the
 * platform is not Access-protected. Each enforces Void's own authentication.
 */
export function platformPublicAccessTargets(
  plan: PlatformInstallPlan,
): ReadonlyArray<PlatformPublicAccessTarget> {
  const targets: Array<Omit<PlatformPublicAccessTarget, 'key'>> = [
    {
      label: 'API',
      hostname: new URL(plan.apiUrl).hostname,
      workerName: plan.deployment.resources.apiWorker,
      workerKey: 'api-worker',
    },
    {
      label: 'proxy',
      hostname: new URL(plan.proxyUrl).hostname,
      workerName: plan.deployment.resources.proxyWorker,
      workerKey: 'proxy-worker',
    },
  ];
  if (
    plan.deployment.capabilities.email &&
    plan.actions.some((action) => action.kind === 'worker' && action.key === 'email-gateway-worker')
  ) {
    targets.push({
      label: 'email gateway',
      workerName: plan.deployment.resources.emailGatewayWorker,
      hostname: `${plan.deployment.resources.emailGatewayWorker}.${plan.workersSubdomain}.workers.dev`,
      workerKey: 'email-gateway-worker',
    });
  }
  return targets.map((target) => ({
    ...target,
    hostname: target.hostname.toLowerCase(),
    key: publicAccessKey(target.workerKey, target.hostname),
  }));
}

function publicAccessKey(
  workerKey: PlatformPublicAccessTarget['workerKey'],
  hostname: string,
): string {
  return `public-${workerKey.replace(/-worker$/, '')}-${createHash('sha256').update(hostname.toLowerCase()).digest('hex').slice(0, 12)}`;
}

/**
 * Public applications Void recorded for hostnames the platform neither plans
 * nor still serves. A hostname stays in the recorded endpoints until the
 * upgrade that moves it has switched the Workers over, so it is never retired
 * while clients may still use it.
 */
export function platformRetiredPublicAccess(
  input: Pick<AccessHealthInput, 'plan' | 'manifest' | 'checkpoint'>,
): Array<[string, PlatformAccessResource]> {
  const encoded = input.checkpoint.accessHealthProvisioningJson;
  if (!encoded) {
    return [];
  }
  const { apiUrl, proxyUrl } = input.manifest.endpoints;
  const kept = new Set([
    ...platformPublicAccessTargets(input.plan).map((target) => target.key),
    ...(apiUrl ? [publicAccessKey('api-worker', new URL(apiUrl).hostname)] : []),
    ...(proxyUrl ? [publicAccessKey('proxy-worker', new URL(proxyUrl).hostname)] : []),
  ]);
  return Object.entries((JSON.parse(encoded) as PlatformAccessCheckpoint).resources ?? {}).filter(
    ([key]) => key.startsWith('public-') && !kept.has(key),
  );
}

/** An application on the whole hostname (not only a path under it) already decides its traffic. */
function coversHostname(app: Record<string, unknown>, hostname: string): boolean {
  return platformAccessPublicDestinations(app).some(
    (destination) =>
      !destination.replace(/\/\*?$/, '').includes('/') &&
      platformAccessHostnameMatches(destination.replace(/\/\*?$/, ''), hostname),
  );
}

export function platformDefaultDenyInstructions(input: {
  accountName: string;
  hostnames: ReadonlyArray<Pick<PlatformPublicAccessTarget, 'label' | 'hostname'>>;
  /** Only installation reads `appAccess.tokenEnv` from --auth-config. */
  authConfig?: boolean;
}): string {
  return [
    `Cloudflare Access Default-Deny in account ${JSON.stringify(input.accountName)} blocks hostnames without an Access application, including:`,
    ...input.hostnames.map((target) => `  ${target.hostname} (platform ${target.label})`),
    `Set VOID_PLATFORM_APP_ACCESS_TOKEN${input.authConfig ? ' (or appAccess.tokenEnv in --auth-config)' : ''} to an API token for that account with Access: Apps and Policies Edit and Access: Organizations, Identity Providers, and Groups Read.`,
    'Void then creates one public Access application per hostname, with a single Bypass policy for Everyone. Void’s own sign-in and tokens still protect them; keep Default-Deny on.',
    'To manage them yourself instead, create a self-hosted Access application for each hostname with an Action → Bypass, Include → Everyone policy.',
    'https://void.cloud/guide/platform/installation/maintenance#default-deny',
  ].join('\n');
}

/** Find the Access application that lets `/health` on this exact hostname skip Access. */
async function findPublicHealthOverride(
  access: PlatformAccessClient,
  inventory: ReadonlyArray<Record<string, unknown>>,
  hostname: string,
): Promise<string | null> {
  for (const candidate of inventory) {
    if (
      typeof candidate.id !== 'string' ||
      !platformAccessPublicDestinations(candidate).includes(hostname)
    ) {
      continue;
    }
    // Inventory entries may omit destination details, so read the application.
    const app = (await access.get(`apps/${encodeURIComponent(candidate.id)}`)) as Record<
      string,
      unknown
    > | null;
    if (app?.id === candidate.id && platformAccessHasHealthOverride(app, hostname)) {
      return candidate.id;
    }
  }
  return null;
}

type AccessHealthInput = {
  plan: PlatformInstallPlan;
  manifest: PlatformInstallationManifest;
  client: Partial<Pick<PlatformCloudflareClient, 'request' | 'apiBaseUrl'>>;
  checkpoint: Readonly<Record<string, string>>;
  /** Shown before Void creates public Access applications for platform hostnames. */
  notify?: (message: string) => void;
};

export function verifyPlatformAccessHealthChecks(input: AccessHealthInput): Promise<void> {
  return reconcilePlatformAccessHealthChecks(input);
}

/** Keep a `/health`-only Access exception available during bootstrap. */
export function ensurePlatformAccessHealthChecks(
  input: AccessHealthInput & { save: (encoded: string) => void },
): Promise<void> {
  return reconcilePlatformAccessHealthChecks(input, input.save);
}

function savedAppAccess(
  input: Pick<AccessHealthInput, 'manifest' | 'checkpoint'>,
): PlatformAppAccessSetup | null {
  // The server owns ongoing app access after setup. Its token may have been
  // rotated or its settings changed by an administrator since installation.
  return !input.manifest.steps.some((step) => step.key === 'app-access-initialized:v1') &&
    input.checkpoint.appAccessSetupJson
    ? parsePlatformAppAccessSetup(JSON.parse(input.checkpoint.appAccessSetupJson))
    : null;
}

/**
 * Platform hostnames that may need a public Access application. Installation
 * considers all of them; later maintenance only hostnames it adds.
 */
export type PlatformPublicAccessCandidates = Readonly<{
  /** Installation may create applications with its app-access token. */
  installing: boolean;
  targets: ReadonlyArray<PlatformPublicAccessTarget>;
}>;

export function platformPublicAccessCandidates(
  input: Pick<AccessHealthInput, 'plan' | 'manifest' | 'checkpoint'>,
): PlatformPublicAccessCandidates {
  if (input.plan.deployment.authentication.accessProtection) {
    return { installing: false, targets: [] };
  }
  if (savedAppAccess(input)?.managed) {
    return { installing: true, targets: platformPublicAccessTargets(input.plan) };
  }
  const ready = (key: string) =>
    input.manifest.resources.some((resource) => resource.key === key && resource.state === 'ready');
  if (!ready('api-worker')) {
    return { installing: false, targets: [] };
  }
  const recorded: Partial<Record<PlatformPublicAccessTarget['workerKey'], string | null>> = {
    'api-worker': input.manifest.endpoints.apiUrl,
    'proxy-worker': input.manifest.endpoints.proxyUrl,
  };
  return {
    installing: false,
    targets: platformPublicAccessTargets(input.plan).filter((target) => {
      if (target.workerKey === 'email-gateway-worker') {
        return !ready(target.workerKey);
      }
      const previous = recorded[target.workerKey];
      return !!previous && new URL(previous).hostname.toLowerCase() !== target.hostname;
    }),
  };
}

async function readAccessOrganization(
  access: PlatformAccessClient,
): Promise<Record<string, unknown> | null> {
  try {
    return (await access.get('organizations')) as Record<string, unknown>;
  } catch (error) {
    if (
      error instanceof PlatformCloudflareApiError &&
      (error.status === 404 ||
        (error.status === 403 &&
          error.message.startsWith('Cloudflare API error: access.api.error.not_enabled:')))
    ) {
      return null;
    }
    throw error;
  }
}

async function reconcilePlatformAccessHealthChecks(
  input: AccessHealthInput,
  writeCheckpoint?: (encoded: string) => void,
): Promise<void> {
  const appAccess = savedAppAccess(input);
  if (appAccess && appAccess.accountId !== input.plan.account.id) {
    throw new Error('platform: App access recovery belongs to another Cloudflare account.');
  }
  const candidates = platformPublicAccessCandidates(input);
  const healthChecks =
    !!input.plan.deployment.authentication.accessProtection || !!appAccess?.managed;
  const accountId = input.plan.account.id;
  const nonce = createHash('sha256')
    .update(`void-access-health:${input.manifest.ownershipNonce}`)
    .digest('hex')
    .slice(0, 32);
  const state: PlatformAccessCheckpoint = input.checkpoint.accessHealthProvisioningJson
    ? (JSON.parse(input.checkpoint.accessHealthProvisioningJson) as PlatformAccessCheckpoint)
    : { version: 1, accountId, installationId: input.manifest.id, nonce, resources: {} };
  if (
    !state ||
    state.version !== 1 ||
    state.accountId !== accountId ||
    input.manifest.account.id !== accountId ||
    state.installationId !== input.manifest.id ||
    state.installationId !== input.plan.installationId ||
    state.nonce !== nonce ||
    !state.resources ||
    typeof state.resources !== 'object' ||
    Array.isArray(state.resources)
  ) {
    throw new Error('platform: Access health recovery data belongs to a different installation.');
  }
  const save = () => writeCheckpoint?.(JSON.stringify(state));
  let retired = platformRetiredPublicAccess(input);
  // Maintenance holds no app-management credential; only an explicit one may write.
  const maintenanceToken = !healthChecks
    ? process.env.VOID_PLATFORM_APP_ACCESS_TOKEN || undefined
    : undefined;
  if (retired.length && !(healthChecks || candidates.installing || maintenanceToken)) {
    if (writeCheckpoint) {
      input.notify?.(
        `Void could not remove its public Access applications for hostnames the platform no longer uses: ${retired.map(([, recorded]) => `${recorded.name} (${recorded.id ?? 'pending'})`).join(', ')}. Set VOID_PLATFORM_APP_ACCESS_TOKEN and rerun the upgrade so Void removes them.`,
      );
    }
    retired = [];
  }
  if (!writeCheckpoint) {
    retired = [];
  }
  if (!healthChecks && !candidates.targets.length && !retired.length) {
    return;
  }
  const spec = !healthChecks
    ? { mode: 'create' as const, accountId }
    : appAccess?.managed
      ? { mode: 'create' as const, accountId }
      : parsePlatformAccessSetupSpec(JSON.parse(input.checkpoint.accessSetupSpecJson || 'null'));
  const identityAccountId = spec.accountId ?? accountId;
  const token = !healthChecks
    ? maintenanceToken
    : appAccess?.managed
      ? appAccess.apiToken
      : identityAccountId === accountId
        ? process.env.VOID_PLATFORM_ACCESS_SETUP_TOKEN || input.checkpoint.accessManagementToken
        : undefined;
  const accessClient = token
    ? new PlatformCloudflareClient(token, { apiBase: input.client.apiBaseUrl })
    : input.client.request
      ? { request: input.client.request.bind(input.client) }
      : undefined;
  if (!accessClient) {
    throw new Error(
      'platform: Access management is required to configure the reserved health endpoints.',
    );
  }
  const access = new PlatformAccessClient(accessClient, accountId);
  let publicTargets: ReadonlyArray<PlatformPublicAccessTarget> = [];
  let organization: Record<string, unknown> | null | undefined;
  if (candidates.targets.length || appAccess?.managed) {
    try {
      organization = await readAccessOrganization(access);
    } catch (error) {
      // Without an Access read, maintenance cannot tell; the health check still reports a block.
      if (
        appAccess?.managed ||
        candidates.installing ||
        maintenanceToken ||
        !(error instanceof PlatformCloudflareApiError) ||
        ![401, 403].includes(error.status)
      ) {
        throw error;
      }
      organization = null;
    }
    publicTargets = candidates.targets.filter((target) =>
      platformAccessDefaultDenyApplies(organization ?? null, target.hostname),
    );
  }
  if (!healthChecks && !publicTargets.length && !retired.length) {
    return;
  }
  const inventory = await access.list('apps');
  // Hostname applications take precedence over Worker and account Access policies.
  const destinations = inventory.flatMap((app) =>
    Array.isArray(app.destinations) ? (app.destinations as Array<Record<string, unknown>>) : [],
  );
  const allWorkers = destinations.some((destination) => destination?.type === 'all_workers');
  const workerIds = destinations.flatMap((destination) =>
    destination?.type === 'worker' ? [destination.worker_id] : [],
  );
  if (allWorkers || workerIds.length) {
    const allowed = [];
    for (const target of publicTargets) {
      if (!inventory.some((app) => coversHostname(app, target.hostname))) {
        if (allWorkers) {
          continue;
        }
        const path = `/accounts/${encodeURIComponent(accountId)}/workers/workers/${encodeURIComponent(target.workerName)}`;
        try {
          const worker = await input.client.request?.<{ id: string }>(path);
          if (!worker?.id || workerIds.some((id) => typeof id !== 'string' || !id)) {
            throw new Error('Missing Worker ID.');
          }
          if (workerIds.includes(worker.id)) {
            continue;
          }
        } catch (cause) {
          const creating = input.plan.actions.some(
            (action) => action.key === target.workerKey && action.action === 'create',
          );
          if (!(creating && cause instanceof PlatformCloudflareApiError && cause.status === 404)) {
            throw new Error(
              `platform: Could not verify Worker-level Access for ${target.hostname}. Grant the operator token Workers Scripts Read or configure Access for this hostname yourself, then resume.`,
              { cause },
            );
          }
        }
      }
      allowed.push(target);
    }
    publicTargets = allowed;
  }
  const ensureApplication = async (target: {
    key: string;
    destination: string;
    policyName: string;
    label: string;
    policyLabel: string;
    /** An unrecorded application elsewhere already decides this traffic. */
    covered: (app: Record<string, unknown>) => boolean;
    kind: 'health' | 'health-override' | 'platform' | 'oidc';
    missing?: () => Error | undefined;
  }) => {
    const { key, destination, label } = target;
    const healthOverride = target.kind === 'health-override';
    const expected = platformAccessPublicApplication(
      destination,
      target.policyName,
      healthOverride,
    );
    const fingerprint = platformAccessFingerprint(expected);
    let recorded = state.resources[key];
    const name = `void-${input.manifest.id}-${key}`.slice(0, 90) + '-' + nonce.slice(0, 16);
    if (
      recorded &&
      (recorded.name !== name || recorded.fingerprint !== fingerprint || recorded.adopted)
    ) {
      throw new Error(`platform: The recorded Access ${label} changed identity or scope.`);
    }
    // A manually configured application already decides this hostname; leave it alone.
    if (
      !recorded &&
      target.kind === 'platform' &&
      inventory.some((app) => app.name !== name && target.covered(app))
    ) {
      return;
    }
    if (
      healthOverride &&
      !recorded &&
      inventory.some((app) => platformAccessPublicDestinations(app).includes(destination))
    ) {
      if (await findPublicHealthOverride(access, inventory, destination)) {
        return;
      }
      throw new Error(
        `platform: Configure a public /health override on the existing Access application for ${destination}, then resume.`,
      );
    }
    // Project Zero Trust or the operator may admit health probes with a public
    // path override instead; Void's own bypass is then no longer needed.
    const hostname = destination.slice(0, -'/health'.length);
    const overrideId =
      target.kind === 'health' ? await findPublicHealthOverride(access, inventory, hostname) : null;
    if (overrideId && overrideId === recorded?.id) {
      return;
    }
    // A project-owned override disappears when project Zero Trust is disabled.
    // Keep the installer's path-scoped exception wherever Default-Deny needs it.
    if (overrideId && recorded?.id && writeCheckpoint && organization === undefined) {
      try {
        organization = await readAccessOrganization(access);
      } catch (error) {
        if (!(error instanceof PlatformCloudflareApiError) || ![401, 403].includes(error.status)) {
          throw error;
        }
        // Without a policy read, keep the exception and verify its recorded ownership below.
      }
    }
    const independentHealthRequired =
      target.kind === 'health' &&
      (organization === undefined
        ? !!(overrideId && recorded?.id)
        : platformAccessDefaultDenyApplies(organization, hostname));
    if (overrideId && (recorded?.id || !independentHealthRequired)) {
      if (recorded?.id && writeCheckpoint) {
        const app = (await access
          .get(`apps/${encodeURIComponent(recorded.id)}`)
          .catch((error: unknown) => {
            if (error instanceof PlatformCloudflareApiError && error.status === 404) {
              return null;
            }
            throw error;
          })) as Record<string, unknown> | null;
        if (app && (app.id !== recorded.id || app.name !== recorded.name)) {
          throw new Error('platform: The Access health application changed ownership identity.');
        }
        if (app) {
          await verifyPublicApplication(access, app, destination, label, target.policyLabel);
          if (independentHealthRequired) {
            return;
          }
          await access.delete(`apps/${encodeURIComponent(recorded.id)}`);
        }
        delete state.resources[key];
        save();
      }
      return;
    }
    const matching = inventory.filter((app) =>
      platformAccessPublicDestinations(app).includes(destination),
    );
    if (matching.length > 1 || (recorded?.id && matching.some((app) => app.id !== recorded.id))) {
      throw new Error(
        `platform: Multiple Access applications cover ${destination}. Reconcile them before resuming.`,
      );
    }
    // A manually configured or project-managed exact exception is verified without taking ownership.
    if (
      !recorded &&
      (target.kind === 'health' || target.kind === 'oidc') &&
      matching.length === 1
    ) {
      await verifyPublicApplication(access, matching[0], destination, label, target.policyLabel);
      return;
    }
    if (!recorded?.id && recorded?.pending) {
      recoverPlatformAccessResource(
        recorded,
        inventory,
        `platform: Access ${label} creation has an uncertain outcome. Inspect Cloudflare before retrying; no duplicate was created.`,
        save,
      );
    }
    let id = recorded?.id;
    if (!id) {
      const missing = target.missing?.();
      if (missing) {
        throw missing;
      }
      // Project Zero Trust opens `/health` with a public path override on its
      // shared application, so a managed setup needs no separate exception.
      if (target.kind === 'health' && appAccess?.managed && !independentHealthRequired) {
        return;
      }
      if (inventory.some((app) => app.name === name)) {
        throw new Error(
          `platform: An Access ${label} with this installation identity already exists. Inspect it before resuming.`,
        );
      }
      if (!writeCheckpoint) {
        return;
      }
      const created = await createPlatformAccessResource(
        state,
        key,
        { name, fingerprint },
        save,
        async () => {
          const created = (await access.create('apps', { ...expected, name })) as Record<
            string,
            unknown
          > | null;
          if (!created || typeof created.id !== 'string' || !created.id) {
            throw new Error(`platform: Cloudflare did not return the Access ${label} ID.`);
          }
          return { id: created.id };
        },
      );
      recorded = created;
      id = created.id;
    }
    const app = (await access.get(`apps/${encodeURIComponent(id)}`)) as Record<string, unknown>;
    if (!app || app.id !== id || app.name !== recorded.name) {
      throw new Error(`platform: The Access ${label} changed ownership identity.`);
    }
    await verifyPublicApplication(
      access,
      app,
      destination,
      label,
      target.policyLabel,
      healthOverride,
    );
    recorded.pending = false;
    save();
  };
  const uncovered = publicTargets.filter(
    (target) =>
      !state.resources[target.key] &&
      !inventory.some((app) => coversHostname(app, target.hostname)),
  );
  if (uncovered.length && !candidates.installing && !maintenanceToken) {
    throw new Error(
      `platform: This change adds platform hostnames that Cloudflare Access would block.\n${platformDefaultDenyInstructions({ accountName: input.plan.account.name, hostnames: uncovered })}`,
    );
  }
  if (uncovered.length && writeCheckpoint) {
    input.notify?.(
      `Creating public Access applications for ${uncovered.map((target) => target.hostname).join(', ')} (account Default-Deny).`,
    );
  }
  // Each application has its own checkpoint key and name, and every save()
  // serializes the whole in-memory state synchronously, so concurrent
  // reconciliation cannot lose another key's progress. At most five requests
  // run at once: one dispatch health path, the workload identity issuer path,
  // and the API, proxy and email gateway.
  // Wait for all of them, so no checkpoint write lands after the caller handles
  // the first failure.
  // Removed only while it is still exactly what Void created.
  const retire = async ([key, recorded]: (typeof retired)[number]) => {
    let id = recorded.id;
    if (!id) {
      // An interrupted create for a hostname that is gone: nothing to remove
      // unless exactly one application carries its recorded name.
      const matching = inventory.filter((app) => app.name === recorded.name);
      if (matching.length > 1) {
        throw new Error(
          `platform: Several Access applications are named ${recorded.name}. Remove the extra ones, then rerun.`,
        );
      }
      id = matching.length ? String(matching[0].id) : undefined;
    }
    if (id && (await readRecordedPublicApplication(access, { ...recorded, id })) !== null) {
      await access.delete(`apps/${encodeURIComponent(id)}`);
    }
    delete state.resources[key];
    save();
  };
  const results = await Promise.allSettled([
    ...retired.map(retire),
    ...(healthChecks ? platformAccessHealthTargets(input.plan) : []).map(({ key, destination }) => {
      const hostname = destination.slice(0, -'/health'.length);
      const overrideKey = key + '-override';
      // Default-Deny outlives project Access. On a new managed install, reserve
      // a permanent hostname with just /health public, owned by the installer.
      if (
        state.resources[overrideKey] ||
        (appAccess?.managed &&
          platformAccessDefaultDenyApplies(organization ?? null, hostname) &&
          !state.resources[key] &&
          !inventory.some((app) => platformAccessPublicDestinations(app).includes(destination)))
      ) {
        return ensureApplication({
          key: overrideKey,
          destination: hostname,
          kind: 'health-override',
          label: 'dispatch health application',
          policyName: 'Void reserved dispatch hostname',
          policyLabel: 'reserved hostname Deny policy',
          covered: () => false,
        });
      }
      return ensureApplication({
        key,
        destination,
        policyName: 'Void platform health check',
        label: 'health exception',
        policyLabel: 'reserved health-check exception',
        covered: () => false,
        kind: 'health',
        missing: () =>
          spec.mode !== 'create'
            ? new Error(
                `platform: Configure an Access exception limited to ${destination}, then resume. Void's private probe token still protects this endpoint.`,
              )
            : undefined,
      });
    }),
    ...platformAccessWorkloadIdentityTargets(input.plan).map(({ key, destination }) =>
      ensureApplication({
        key,
        destination,
        policyName: 'Void workload identity issuer',
        label: 'workload identity issuer exception',
        policyLabel: 'single Bypass policy for Everyone that Void created',
        covered: () => false,
        kind: 'oidc',
        missing: () =>
          spec.mode !== 'create'
            ? new Error(
                `platform: Configure an Access exception limited to ${destination} with a Bypass policy for Everyone, then resume. The API serves only the public workload identity discovery document and keys there.`,
              )
            : undefined,
      }),
    ),
    ...publicTargets.map((target) =>
      ensureApplication({
        key: target.key,
        destination: target.hostname,
        policyName: PLATFORM_PUBLIC_ACCESS_POLICY,
        label: `public access application for the platform ${target.label}`,
        policyLabel: 'single Bypass policy for Everyone that Void created',
        covered: (app) => coversHostname(app, target.hostname),
        kind: 'platform',
      }),
    ),
  ]);
  // Identical failures, such as one rejected credential, say the same thing once.
  const failures = [
    ...new Map(
      results.flatMap((result) =>
        result.status === 'rejected' ? [[getErrorMessage(result.reason), result.reason]] : [],
      ),
    ).values(),
  ];
  // A rejected credential decides the outcome; callers recognize it by type.
  const rejected = failures.find(
    (failure): failure is PlatformCloudflareApiError =>
      failure instanceof PlatformCloudflareApiError && [401, 403].includes(failure.status),
  );
  if (rejected) {
    throw rejected;
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      `platform: Access reconciliation failed:\n${failures.map((failure) => `- ${getErrorMessage(failure).replace(/^platform: /, '')}`).join('\n')}`,
    );
  }
  if (failures.length) {
    throw failures[0];
  }
}
