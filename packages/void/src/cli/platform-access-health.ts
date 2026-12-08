import { createHash } from 'node:crypto';
import {
  formatManualPublicPathOverrideInstructions,
  isAccessPublicPathOverridesPreviewEnabled,
  PLATFORM_HEALTH_HOSTNAME_LABEL,
  parsePlatformAppAccessSetup,
  verifyExternalHealthPublicPathOverride,
} from '@void/platform';
import type { PlatformAccessHealthMode, PlatformInstallationManifest } from '@void/platform';
import {
  PlatformAccessClient,
  platformAccessCreateRejected,
  platformAccessPublicDestinations,
} from './platform-access-provision.ts';
import type { PlatformAccessCheckpoint } from './platform-access-provision.ts';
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

async function verifyHealthException(
  access: PlatformAccessClient,
  app: Record<string, unknown>,
  destination: string,
): Promise<void> {
  const destinations = platformAccessPublicDestinations(app);
  if (
    typeof app.id !== 'string' ||
    !app.id ||
    app.type !== 'self_hosted' ||
    app.domain !== destination ||
    !destinations.length ||
    destinations.some((value) => value !== destination) ||
    (app.destinations !== undefined &&
      (!Array.isArray(app.destinations) ||
        app.destinations.some(
          (value: { type?: unknown; uri?: unknown }) =>
            !value || value.type !== 'public' || value.uri !== destination,
        ))) ||
    (app.target_criteria !== null &&
      app.target_criteria !== undefined &&
      (!Array.isArray(app.target_criteria) || app.target_criteria.length > 0))
  ) {
    throw new Error(`platform: The Access health exception must cover only ${destination}.`);
  }
  const policies = await access.list(`apps/${encodeURIComponent(app.id)}/policies`);
  const policy = policies[0];
  if (
    policies.length !== 1 ||
    policy?.decision !== 'bypass' ||
    JSON.stringify(policy.include) !== '[{"everyone":{}}]' ||
    (policy.require !== undefined &&
      (!Array.isArray(policy.require) || policy.require.length > 0)) ||
    (policy.exclude !== undefined && (!Array.isArray(policy.exclude) || policy.exclude.length > 0))
  ) {
    throw new Error(
      `platform: The Access policy for ${destination} does not match the reserved health-check exception.`,
    );
  }
}

type AccessHealthInput = {
  plan: PlatformInstallPlan;
  manifest: PlatformInstallationManifest;
  client: Partial<Pick<PlatformCloudflareClient, 'request' | 'apiBaseUrl'>>;
  checkpoint: Readonly<Record<string, string>>;
  serverZeroTrust?: Readonly<{
    active: boolean;
    healthAccessMode?: PlatformAccessHealthMode | null;
  }> | null;
  previewPublicPathOverrides?: boolean;
  probeHealth?: (hostname: string) => Promise<void>;
};

function destinationCoversHostname(uri: string, hostname: string): boolean {
  const uriHost = (uri.split('/')[0] ?? '').toLowerCase();
  const target = hostname.toLowerCase();
  if (!uriHost) {
    return false;
  }
  if (uriHost === target) {
    return true;
  }
  if (!uriHost.includes('*')) {
    return false;
  }
  const expression = uriHost
    .split('*')
    .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
    .join('.*');
  return new RegExp(`^${expression}$`, 'i').test(target);
}

async function isAccessDefaultDenyEnabled(
  access: PlatformAccessClient,
): Promise<boolean | undefined> {
  try {
    const organization = (await access.get('organizations')) as Record<string, unknown> | null;
    return organization?.deny_unmatched_requests === true;
  } catch (error) {
    if (
      error instanceof PlatformCloudflareApiError &&
      (error.status === 404 ||
        (error.status === 403 &&
          error.message.startsWith('Cloudflare API error: access.api.error.not_enabled:')))
    ) {
      return false;
    }
    return undefined;
  }
}

export function verifyPlatformAccessHealthChecks(input: AccessHealthInput): Promise<void> {
  return reconcilePlatformAccessHealthChecks(input);
}

/** Keep the same path-only exception used by project Zero Trust available during bootstrap. */
export function ensurePlatformAccessHealthChecks(
  input: AccessHealthInput & { save: (encoded: string) => void },
): Promise<void> {
  return reconcilePlatformAccessHealthChecks(input, input.save);
}

async function reconcilePlatformAccessHealthChecks(
  input: AccessHealthInput,
  writeCheckpoint?: (encoded: string) => void,
): Promise<void> {
  // The server owns ongoing app access after setup. Its token may have been
  // rotated or its settings changed by an administrator since installation.
  const appAccess =
    !input.manifest.steps.some((step) => step.key === 'app-access-initialized:v1') &&
    input.checkpoint.appAccessSetupJson
      ? parsePlatformAppAccessSetup(JSON.parse(input.checkpoint.appAccessSetupJson))
      : null;
  if (appAccess && appAccess.accountId !== input.plan.account.id) {
    throw new Error('platform: App access recovery belongs to another Cloudflare account.');
  }
  if (!input.plan.deployment.authentication.accessProtection && !appAccess?.managed) {
    return;
  }
  const spec = appAccess?.managed
    ? { mode: 'create' as const, accountId: input.plan.account.id }
    : parsePlatformAccessSetupSpec(JSON.parse(input.checkpoint.accessSetupSpecJson || 'null'));
  const accountId = input.plan.account.id;
  const identityAccountId = spec.accountId ?? accountId;
  const token = appAccess?.managed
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
  const inventory = await access.list('apps');
  const serverOverrideMode = input.serverZeroTrust?.healthAccessMode === 'public-path-override';
  const previewPublicPathOverrides =
    input.previewPublicPathOverrides ??
    (isAccessPublicPathOverridesPreviewEnabled(process.env) ||
      appAccess?.healthAccessMode === 'public-path-override' ||
      serverOverrideMode);
  if (previewPublicPathOverrides) {
    let defaultDeny: boolean | undefined;
    let defaultDenyChecked = false;
    for (const { destination } of platformAccessHealthTargets(input.plan)) {
      const healthHostname = destination.endsWith('/health')
        ? destination.slice(0, -'/health'.length)
        : destination;
      const targetHost = healthHostname.toLowerCase();
      const candidates = inventory.filter((app) =>
        platformAccessPublicDestinations(app).some((uri) => uri.toLowerCase() === targetHost),
      );
      let verifiedOverrideApp: Record<string, unknown> | null = null;
      let firstDefect: string | null = null;
      for (const candidate of candidates) {
        if (typeof candidate.id !== 'string' || !candidate.id) {
          continue;
        }
        const full = (await access.get(`apps/${encodeURIComponent(candidate.id)}`)) as Record<
          string,
          unknown
        >;
        let defect: string | null;
        try {
          defect = verifyExternalHealthPublicPathOverride(full, healthHostname);
        } catch (error) {
          defect = error instanceof Error ? error.message : String(error);
        }
        if (defect === null) {
          verifiedOverrideApp = full;
          break;
        }
        firstDefect ??= defect;
      }
      if (verifiedOverrideApp) {
        if (writeCheckpoint) {
          let retiredAnyLiveLegacy = false;
          for (const [resourceKey, recorded] of Object.entries(state.resources)) {
            if (!resourceKey.startsWith('health-dispatch-') || recorded.adopted || !recorded.id) {
              continue;
            }
            let live: Record<string, unknown> | null;
            try {
              live = (await access.get(`apps/${encodeURIComponent(recorded.id)}`)) as Record<
                string,
                unknown
              >;
            } catch (error) {
              if (error instanceof PlatformCloudflareApiError && error.status === 404) {
                live = null;
              } else {
                throw error;
              }
            }
            if (live && live.name !== recorded.name) {
              throw new Error(
                'platform: The recorded legacy Access health application changed ownership identity.',
              );
            }
            if (live) {
              await access.delete(`apps/${encodeURIComponent(recorded.id)}`);
              retiredAnyLiveLegacy = true;
            }
            delete state.resources[resourceKey];
            save();
          }
          if (retiredAnyLiveLegacy && input.probeHealth) {
            await input.probeHealth(healthHostname);
          }
        }
        continue;
      }
      if (appAccess?.managed) {
        // Project Zero Trust (`initializeInstalledAppAccess`) runs before `verifyPlatformHealth`
        // on fresh installs and writes + read-back verifies the `/health` public path override.
        const covering = inventory.filter(
          (app) =>
            platformAccessPublicDestinations(app).includes(destination) &&
            !Object.values(state.resources).some((entry) => entry.id && entry.id === app.id),
        );
        if (covering.length > 1) {
          throw new Error(
            `platform: Multiple Access applications cover ${destination}. Reconcile them before resuming.`,
          );
        }
        if (covering.length === 1) {
          await verifyHealthException(access, covering[0], destination);
        }
        continue;
      }
      if (!serverOverrideMode && input.serverZeroTrust?.active) {
        // Legacy Project Zero Trust installation upgrading under the preview flag before
        // `zero-trust reconcile` migrates its health exception to a public path override.
        const matching = inventory.filter((app) =>
          platformAccessPublicDestinations(app).includes(destination),
        );
        if (matching.length > 1) {
          throw new Error(
            `platform: Multiple Access applications cover ${destination}. Reconcile them before resuming.`,
          );
        }
        if (matching.length === 1) {
          await verifyHealthException(access, matching[0], destination);
          continue;
        }
      }
      if (!firstDefect) {
        const hasCoveringApp = inventory.some((app) =>
          platformAccessPublicDestinations(app).some((uri) =>
            destinationCoversHostname(uri, healthHostname),
          ),
        );
        if (!hasCoveringApp) {
          if (!defaultDenyChecked) {
            defaultDenyChecked = true;
            defaultDeny = await isAccessDefaultDenyEnabled(access);
          }
          if (defaultDeny === false) {
            continue;
          }
        }
      }
      const instructions = formatManualPublicPathOverrideInstructions(healthHostname, {
        accountName: input.plan.account.name,
      });
      if (firstDefect) {
        throw new Error(`platform: ${firstDefect}\n${instructions}`);
      }
      if (spec.mode === 'existing') {
        throw new Error(
          `platform: Configure an exact /health public path override for ${healthHostname}, then resume.\n${instructions}`,
        );
      }
      throw new Error(
        `platform: Cloudflare Access public path overrides require a Project Zero Trust parent application or an existing covering Access application. Enable Project Zero Trust (\`void platform zero-trust configure\`) or add the exact /health override to a covering application, then resume. Existing Access protection was left unchanged.\n${instructions}`,
      );
    }
    return;
  }
  for (const { key, destination } of platformAccessHealthTargets(input.plan)) {
    const expected = {
      type: 'self_hosted',
      domain: destination,
      destinations: [{ type: 'public', uri: destination }],
      policies: [
        {
          name: 'Void platform health check',
          decision: 'bypass',
          precedence: 1,
          include: [{ everyone: {} }],
        },
      ],
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(expected)).digest('hex');
    let recorded = state.resources[key];
    const name = `void-${input.manifest.id}-${key}`.slice(0, 90) + '-' + nonce.slice(0, 16);
    if (
      recorded &&
      (recorded.name !== name || recorded.fingerprint !== fingerprint || recorded.adopted)
    ) {
      throw new Error('platform: The recorded Access health exception changed identity or scope.');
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
    if (!recorded && matching.length === 1) {
      await verifyHealthException(access, matching[0], destination);
      continue;
    }
    if (!recorded?.id && recorded?.pending) {
      const candidates = inventory.filter((app) => app.name === name);
      if (candidates.length !== 1 || typeof candidates[0]?.id !== 'string') {
        throw new Error(
          'platform: Access health application creation has an uncertain outcome. Inspect Cloudflare before retrying; no duplicate was created.',
        );
      }
      recorded.id = candidates[0].id;
      save();
    }
    if (!recorded?.id) {
      if (spec.mode !== 'create') {
        throw new Error(
          `platform: Configure an Access exception limited to ${destination}, then resume. Void's private probe token still protects this endpoint.`,
        );
      }
      if (inventory.some((app) => app.name === name)) {
        throw new Error(
          'platform: An Access health application with this installation identity already exists. Inspect it before resuming.',
        );
      }
      if (!writeCheckpoint) {
        continue;
      }
      recorded = { name, fingerprint, pending: true };
      state.resources[key] = recorded;
      save();
      try {
        const created = (await access.create('apps', { ...expected, name })) as Record<
          string,
          unknown
        >;
        if (!created || typeof created.id !== 'string' || !created.id) {
          throw new Error('platform: Cloudflare did not return the Access health application ID.');
        }
        recorded.id = created.id;
        save();
      } catch (error) {
        if (platformAccessCreateRejected(error)) {
          recorded.pending = false;
          save();
        }
        throw error;
      }
    }
    const app = (await access.get(`apps/${encodeURIComponent(recorded.id)}`)) as Record<
      string,
      unknown
    >;
    if (!app || app.id !== recorded.id || app.name !== recorded.name) {
      throw new Error('platform: The Access health application changed ownership identity.');
    }
    await verifyHealthException(access, app, destination);
    recorded.pending = false;
    save();
  }
}
