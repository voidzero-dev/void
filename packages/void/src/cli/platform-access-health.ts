import { createHash } from 'node:crypto';
import {
  PLATFORM_HEALTH_HOSTNAME_LABEL,
  parsePlatformAppAccessSetup,
  matchesHealthAccessPolicy,
  platformHealthAccessPolicy,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { log } from './interactive-prompts.ts';
import {
  PlatformAccessClient,
  platformAccessCreateRejected,
  platformAccessPublicDestinations,
} from './platform-access-provision.ts';
import type { PlatformAccessCheckpoint } from './platform-access-provision.ts';
import { parsePlatformAccessSetupSpec } from './platform-access-setup.ts';
import { PlatformCloudflareClient } from './platform-cloudflare.ts';
import type { PlatformInstallPlan } from './platform-plan.ts';

/** These reserved endpoints require Void's probe token and cannot serve application traffic. */
export function platformAccessHealthTargets(
  plan: PlatformInstallPlan,
): ReadonlyArray<{ key: string; destination: string }> {
  const dispatch = plan.deployment.application.zoneName
    ? `${PLATFORM_HEALTH_HOSTNAME_LABEL}.${plan.deployment.application.baseDomain}`
    : `${plan.deployment.resources.dispatchWorker}.${plan.workersSubdomain}.workers.dev`;
  return [healthTarget(`${dispatch}/health`)];
}

function healthTarget(destination: string) {
  return {
    key: `health-dispatch-${createHash('sha256').update(destination).digest('hex').slice(0, 12)}`,
    destination,
  };
}

/**
 * A workers.dev installation that later adds a domain keeps its original
 * workers.dev health application. Keep reconciling it so a legacy Bypass
 * policy there is migrated too.
 */
function reconciledHealthTargets(
  plan: PlatformInstallPlan,
  state: PlatformAccessCheckpoint,
): ReadonlyArray<{ key: string; destination: string }> {
  const targets = platformAccessHealthTargets(plan);
  if (!plan.deployment.application.zoneName) {
    return targets;
  }
  const original = healthTarget(
    `${plan.deployment.resources.dispatchWorker}.${plan.workersSubdomain}.workers.dev/health`,
  );
  return state.resources[original.key] ? [original, ...targets] : targets;
}

async function readHealthPolicies(
  access: PlatformAccessClient,
  app: Record<string, unknown>,
  destination: string,
): Promise<Array<Record<string, unknown>>> {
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
  return access.list(`apps/${encodeURIComponent(app.id)}/policies`);
}

const healthTokenKey = 'health-service-token';

export function dispatchAccessCredential(encoded?: string):
  | {
      id: string;
      clientId: string;
      clientSecret: string;
    }
  | undefined {
  const token = encoded
    ? (JSON.parse(encoded) as PlatformAccessCheckpoint).resources[healthTokenKey]
    : undefined;
  if (!token) {
    return undefined;
  }
  if (!token.id || !token.clientId || !token.clientSecret) {
    throw new Error('platform: The dedicated health service token is incomplete.');
  }
  return { id: token.id, clientId: token.clientId, clientSecret: token.clientSecret };
}

/** Recorded in `dispatch-health-credential:*` steps once the API Worker holds the credential. */
export function dispatchAccessCredentialDigest(
  credential: NonNullable<ReturnType<typeof dispatchAccessCredential>>,
): string {
  return createHash('sha256').update(JSON.stringify(credential)).digest('hex');
}

/**
 * Another host may have rotated the dispatch health secret after this host
 * saved its recovery file. The older secret matches an earlier recorded
 * credential, not the latest one, and uploading it would undo the rotation.
 */
export function assertCurrentDispatchAccessCredential(
  manifest: PlatformInstallationManifest,
  encoded?: string,
): void {
  const credential = dispatchAccessCredential(encoded);
  if (!credential || process.env.VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID) {
    return;
  }
  const digest = dispatchAccessCredentialDigest(credential);
  const recorded = manifest.steps
    .filter((step) => step.key.startsWith('dispatch-health-credential:'))
    .map((step) => step.resultHash);
  if (recorded.length && recorded.at(-1) !== digest && recorded.includes(digest)) {
    throw new Error(
      'platform: The saved dispatch health credential is older than the one deployed from another host. Supply the current credential with VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID, VOID_PLATFORM_HEALTH_ACCESS_CLIENT_ID and VOID_PLATFORM_HEALTH_ACCESS_CLIENT_SECRET, then rerun the command.',
    );
  }
}

async function prepareHealthToken(
  access: PlatformAccessClient,
  state: PlatformAccessCheckpoint,
  external: boolean,
  save?: () => void,
) {
  const saved = state.resources[healthTokenKey];
  const inventory = await access.list('service_tokens');
  const id = process.env.VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID;
  const replacement =
    'VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID, VOID_PLATFORM_HEALTH_ACCESS_CLIENT_ID and VOID_PLATFORM_HEALTH_ACCESS_CLIENT_SECRET';
  if (saved?.id && saved.clientSecret && !id) {
    const recorded = inventory.find((token) => token.id === saved.id);
    if (recorded && (recorded.client_id !== saved.clientId || recorded.name !== saved.name)) {
      throw new Error(
        `platform: The dedicated dispatch health service token changed. Inspect it in Cloudflare Access, or supply a replacement with ${replacement}.`,
      );
    }
    if (
      recorded &&
      (!recorded.expires_at || Date.parse(String(recorded.expires_at)) > Date.now())
    ) {
      return saved.id;
    }
    // Void replaces a token it created. Repair then switches the health
    // applications to the new token and uploads it.
    if (external || saved.adopted || !save) {
      throw new Error(
        `platform: The dedicated dispatch health service token is ${recorded ? 'expired' : 'missing'}. ${
          external || saved.adopted
            ? `${recorded ? 'Refresh it in Cloudflare Access, or supply' : 'Supply'} a replacement with ${replacement}.`
            : 'Run void platform repair to replace it.'
        }`,
      );
    }
  }
  if (external || id) {
    const token = inventory.find((item) => item.id === id);
    const clientId = process.env.VOID_PLATFORM_HEALTH_ACCESS_CLIENT_ID;
    const clientSecret = process.env.VOID_PLATFORM_HEALTH_ACCESS_CLIENT_SECRET;
    if (
      !id ||
      !token ||
      !clientId ||
      token.client_id !== clientId ||
      !clientSecret ||
      (token.expires_at && !(Date.parse(String(token.expires_at)) > Date.now())) ||
      (saved?.id === id && saved.name !== token.name) ||
      typeof token.name !== 'string'
    ) {
      throw new Error(`platform: Supply a dedicated service token with ${replacement}.`);
    }
    state.resources[healthTokenKey] = {
      id,
      clientId,
      clientSecret,
      name: token.name,
      adopted: saved?.id === id ? saved.adopted : true,
      pending: false,
      fingerprint: id,
    };
    save?.();
    return id;
  }
  // A replacement gets its own name, so a retry after an uncertain create
  // finds it rather than the token it replaces.
  const name = `void-${state.installationId}-health-${state.nonce.slice(0, 16)}${
    saved?.id ? `-${createHash('sha256').update(saved.id).digest('hex').slice(0, 8)}` : ''
  }`;
  if (saved?.pending || inventory.some((token) => token.name === name)) {
    throw new Error(
      'platform: Dispatch health service token creation has an uncertain outcome. Inspect Access and supply a dedicated service token before retrying.',
    );
  }
  if (!save) {
    return '';
  }
  const resource = { name, fingerprint: name, pending: true };
  state.resources[healthTokenKey] = resource;
  save();
  try {
    const token = (await access.create('service_tokens', { name, duration: '8760h' })) as Record<
      string,
      unknown
    >;
    if (
      typeof token.id !== 'string' ||
      !token.id ||
      typeof token.client_id !== 'string' ||
      !token.client_id ||
      typeof token.client_secret !== 'string' ||
      !token.client_secret
    ) {
      throw new Error(
        'platform: Cloudflare did not return the dispatch health service token credentials.',
      );
    }
    state.resources[healthTokenKey] = {
      ...resource,
      id: token.id,
      clientId: token.client_id,
      clientSecret: token.client_secret,
      pending: false,
    };
    save();
    return token.id;
  } catch (error) {
    if (platformAccessCreateRejected(error)) {
      resource.pending = false;
      save();
    }
    throw error;
  }
}

type AccessHealthInput = {
  plan: PlatformInstallPlan;
  manifest: PlatformInstallationManifest;
  client: Partial<Pick<PlatformCloudflareClient, 'request' | 'apiBaseUrl'>>;
  checkpoint: Readonly<Record<string, string>>;
};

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
  if (
    !input.plan.deployment.authentication.accessProtection &&
    !appAccess?.managed &&
    !input.checkpoint.accessHealthProvisioningJson &&
    !process.env.VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID
  ) {
    return;
  }
  const identitySpec = input.checkpoint.accessSetupSpecJson
    ? parsePlatformAccessSetupSpec(JSON.parse(input.checkpoint.accessSetupSpecJson))
    : undefined;
  const spec = appAccess?.managed
    ? { mode: 'create' as const, accountId: input.plan.account.id }
    : (identitySpec ?? { mode: 'create' as const, accountId: input.plan.account.id });
  const accountId = input.plan.account.id;
  const identityAccountId = identitySpec?.accountId ?? accountId;
  const hostingSetupToken =
    identityAccountId === accountId
      ? process.env.VOID_PLATFORM_ACCESS_SETUP_TOKEN || input.checkpoint.accessManagementToken
      : undefined;
  const setupToken = process.env.VOID_PLATFORM_HEALTH_ACCESS_SETUP_TOKEN || hostingSetupToken;
  const token =
    process.env.VOID_PLATFORM_HEALTH_ACCESS_SETUP_TOKEN ||
    (appAccess?.managed ? appAccess.apiToken : setupToken);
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
  const tokenClient = setupToken
    ? new PlatformCloudflareClient(setupToken, { apiBase: input.client.apiBaseUrl })
    : input.client.request
      ? { request: input.client.request.bind(input.client) }
      : undefined;
  if (!tokenClient) {
    throw new Error(
      'platform: Supply VOID_PLATFORM_HEALTH_ACCESS_SETUP_TOKEN with Access: Service Tokens permission in the hosting account.',
    );
  }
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
  // Every token this installation recorded. A health application Void created
  // for one of them moves to a replacement token, also after an interrupted run.
  const previousTokenIds = new Set(
    [
      state.resources[healthTokenKey]?.id,
      ...(input.manifest.authenticationResources ?? [])
        .filter((resource) => resource.key === healthTokenKey)
        .map((resource) => resource.id),
    ].filter((id): id is string => !!id),
  );
  const tokenId = await prepareHealthToken(
    new PlatformAccessClient(tokenClient, accountId),
    state,
    spec.mode !== 'create',
    writeCheckpoint && save,
  );
  previousTokenIds.delete(tokenId);
  for (const { key, destination } of reconciledHealthTargets(input.plan, state)) {
    const legacy = {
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
    const legacyFingerprint = createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
    const expectedFor = (id: string) => ({
      ...legacy,
      policies: id ? [platformHealthAccessPolicy(id)] : [],
    });
    const fingerprintFor = (id: string) =>
      createHash('sha256')
        .update(JSON.stringify(expectedFor(id)))
        .digest('hex');
    const expected = expectedFor(tokenId);
    const fingerprint = fingerprintFor(tokenId);
    let recorded = state.resources[key];
    const previousTokenId = [...previousTokenIds].find(
      (id) => recorded?.fingerprint === fingerprintFor(id),
    );
    const name = `void-${input.manifest.id}-${key}`.slice(0, 90) + '-' + nonce.slice(0, 16);
    if (
      recorded &&
      (recorded.name !== name ||
        (recorded.fingerprint !== fingerprint &&
          recorded.fingerprint !== legacyFingerprint &&
          !previousTokenId) ||
        recorded.adopted)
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
      const policies = await readHealthPolicies(access, matching[0], destination);
      if (policies.length !== 1 || !matchesHealthAccessPolicy(policies[0], tokenId)) {
        throw new Error(
          `platform: Configure Service Auth for only the dedicated health service token on ${destination}.`,
        );
      }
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
          `platform: Configure Service Auth limited to ${destination} with the dedicated health service token, then resume.`,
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
    const policies = await readHealthPolicies(access, app, destination);
    const matches = policies.length === 1 && matchesHealthAccessPolicy(policies[0], tokenId);
    if (!matches) {
      const prior = policies[0];
      const legacyPolicy =
        policies.length === 1 &&
        prior.decision === 'bypass' &&
        JSON.stringify(prior.include) === '[{"everyone":{}}]' &&
        [prior.require, prior.exclude].every(
          (rules) => rules === undefined || (Array.isArray(rules) && !rules.length),
        );
      const replaceable =
        !policies.length ||
        (recorded.fingerprint === legacyFingerprint
          ? legacyPolicy
          : !!previousTokenId &&
            policies.length === 1 &&
            matchesHealthAccessPolicy(prior, previousTokenId));
      if ((recorded.fingerprint !== legacyFingerprint && !previousTokenId) || !replaceable) {
        throw new Error(`platform: Unexpected Access health policy on ${destination}.`);
      }
      if (!writeCheckpoint) {
        continue;
      }
      await access.update(`apps/${encodeURIComponent(recorded.id)}`, {
        ...expected,
        name,
        ...(typeof app.session_duration === 'string'
          ? { session_duration: app.session_duration }
          : {}),
        ...(typeof app.app_launcher_visible === 'boolean'
          ? { app_launcher_visible: app.app_launcher_visible }
          : {}),
      });
      const updatedApp = (await access.get(`apps/${encodeURIComponent(recorded.id)}`)) as Record<
        string,
        unknown
      >;
      if (!updatedApp || updatedApp.id !== recorded.id || updatedApp.name !== name) {
        throw new Error('platform: The updated Access health application changed identity.');
      }
      const updated = await readHealthPolicies(access, updatedApp, destination);
      if (updated.length !== 1 || !matchesHealthAccessPolicy(updated[0], tokenId)) {
        throw new Error(
          `platform: Cloudflare did not attach the health service token policy to ${destination}.`,
        );
      }
      if (legacyPolicy && prior.id) {
        log.warn(
          `Detached the old Bypass policy ${String(prior.id)} from ${destination}. If it is reusable, review its remaining applications and remove it in Cloudflare Access.`,
        );
      }
    }
    recorded.fingerprint = fingerprint;
    recorded.pending = false;
    save();
  }
}
