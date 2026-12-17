import {
  parsePlatformAppAccessSetup,
  PLATFORM_APP_ACCESS_SETUP_PROOF_PREFIX,
  PLATFORM_APP_ACCESS_TURN_OFF_PROOF_PREFIX,
  PLATFORM_DISABLED_KEY,
  PLATFORM_DISABLED_VALUE,
} from '@void/platform';
import type { PlatformAppAccessSetup } from '@void/platform';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { apiError } from './api-error.ts';
import type { Db } from './db.ts';
import type { ApiEnv } from './env.ts';
import { hasInstallerProbe } from './platform-probe.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';
import { users } from './schema.ts';
import { ZeroTrustCloudflareError } from './zero-trust/cloudflare.ts';
import { readZeroTrustConfigurationStrict } from './zero-trust/configuration.ts';
import type { ZeroTrustConfiguration } from './zero-trust/configuration.ts';
import { ZeroTrustUnavailableError } from './zero-trust/errors.ts';
import { configurePlatformZeroTrust, disablePlatformZeroTrust } from './zero-trust/installation.ts';
import { lockZeroTrustConfiguration } from './zero-trust/lock.ts';
import { zeroTrustStatus } from './zero-trust/status.ts';

const SETTING = 'appAccess.installation.v1';
type SetupReceipt = { version: 1; requestHash: string; complete: boolean };

function sameSelection(current: ZeroTrustConfiguration, setup: PlatformAppAccessSetup): boolean {
  return (
    current.accountId === setup.accountId &&
    !!current.publicAccess === (setup.mode === 'public') &&
    current.protectNewProjects === (setup.mode === 'protected') &&
    JSON.stringify(current.identityProviderIds) === JSON.stringify(setup.identityProviderIds) &&
    JSON.stringify(current.policyIds) === JSON.stringify(setup.policyIds)
  );
}

/** One-time installer handoff. Later administrator settings are never reapplied or reset. */
async function initializePlatformAppAccess(
  env: ApiEnv['Bindings'],
  db: Db,
  setup: PlatformAppAccessSetup,
) {
  if (
    !env.PLATFORM_APP_ACCESS ||
    !env.PLATFORM_INSTALLATION_ID ||
    setup.accountId !== env.CF_ACCOUNT_ID ||
    setup.mode !== (env.PLATFORM_APP_ACCESS === 'public' ? 'public' : 'protected')
  ) {
    throw new Error('App access does not match the installation’s account or saved choice.');
  }
  const { apiToken: _token, ...identity } = setup;
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(identity))),
  );
  const requestHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const claim = await db.transaction(async (tx) => {
    await lockZeroTrustConfiguration(tx, 'exclusive');
    const value = await getPlatformSetting(tx, SETTING);
    const receipt = value as SetupReceipt | null;
    if (
      receipt &&
      (receipt.version !== 1 ||
        typeof receipt.requestHash !== 'string' ||
        typeof receipt.complete !== 'boolean')
    ) {
      throw new Error('The saved app access setup receipt is invalid.');
    }
    if (receipt?.complete) {
      return { complete: true };
    }
    if (receipt && receipt.requestHash !== requestHash) {
      throw new Error('Resume with the saved app access selections.');
    }
    const result = await tx.execute(
      sql`SELECT installation_id, lifecycle_manifest FROM __void_platform_installation WHERE singleton = true FOR SHARE`,
    );
    const row = result.rows[0] as
      | {
          installation_id?: string;
          lifecycle_manifest?: {
            id?: string;
            status?: string;
            deployment?: { appAccess?: string };
          };
        }
      | undefined;
    if (
      !row ||
      row.installation_id !== env.PLATFORM_INSTALLATION_ID ||
      row.lifecycle_manifest?.id !== env.PLATFORM_INSTALLATION_ID ||
      row.lifecycle_manifest?.deployment?.appAccess !== env.PLATFORM_APP_ACCESS ||
      !['provisioning', 'deploying', 'verifying'].includes(row.lifecycle_manifest?.status ?? '')
    ) {
      throw new Error(
        'App access initialization is only available during the recorded installation setup.',
      );
    }
    const current = await readZeroTrustConfigurationStrict(tx);
    if (!receipt && current) {
      if (current.operation || current.lastError) {
        throw new Error('Reconcile the existing app access settings before resuming installation.');
      }
      await setPlatformSetting(tx, SETTING, {
        version: 1,
        requestHash,
        complete: true,
      } satisfies SetupReceipt);
      return { complete: true };
    }
    if (current && !sameSelection(current, setup)) {
      throw new Error(
        'App access was changed outside installation. Inspect Admin → Zero Trust before resuming.',
      );
    }
    await setPlatformSetting(tx, SETTING, {
      version: 1,
      requestHash,
      complete: !setup.managed,
    } satisfies SetupReceipt);
    return { complete: !setup.managed };
  });
  if (claim.complete) {
    return { ready: true };
  }
  const current = await readZeroTrustConfigurationStrict(db);
  if (current?.operation?.kind === 'disable') {
    throw new Error(
      'An administrator is disabling app access. Finish that operation before resuming installation.',
    );
  }
  const existingProjects = current?.operation
    ? (current.operation.existingProjects ?? undefined)
    : current?.enabled
      ? undefined
      : setup.mode === 'protected'
        ? 'protected'
        : 'public';
  if (!setup.apiToken) {
    throw new Error('Managed app access requires an API token.');
  }
  await configurePlatformZeroTrust(env, db, {
    apiToken: setup.apiToken,
    identityProviderIds: setup.identityProviderIds,
    policyIds: setup.policyIds,
    protectNewProjects: setup.mode === 'protected',
    ...(existingProjects ? { existingProjects } : {}),
    ...(setup.mode === 'public' ? { publicAccess: true as const } : {}),
    managePublicCustomDomains: true,
  });
  const status = await zeroTrustStatus(env, db, { check: true });
  if (
    !status.enabled ||
    status.status !== 'ready' ||
    !status.live?.present ||
    status.live.drifted ||
    status.projects.some((project) => project.state === 'error' || project.state === 'reconciling')
  ) {
    return { ready: false };
  }
  await db.transaction(async (tx) => {
    await lockZeroTrustConfiguration(tx, 'exclusive');
    const receipt = (await getPlatformSetting(tx, SETTING)) as SetupReceipt | null;
    const current = await readZeroTrustConfigurationStrict(tx);
    if (
      receipt?.requestHash !== requestHash ||
      !current ||
      !sameSelection(current, setup) ||
      current.operation ||
      current.lastError
    ) {
      throw new Error('App access changed while setup was being verified. Resume installation.');
    }
    await setPlatformSetting(tx, SETTING, { ...receipt, complete: true });
  });
  return { ready: true };
}

/** The signed request body, or null when the installer probe or setup proof does not match. */
async function verifyAppAccessProof(
  context: Context<ApiEnv>,
  prefix: string,
): Promise<string | null> {
  if (
    !hasInstallerProbe(context.req.raw, context.env) ||
    !context.env.PLATFORM_INSTALLATION_ID ||
    !context.env.PLATFORM_APP_ACCESS
  ) {
    return null;
  }
  const setupKey = context.env.PLATFORM_APP_ACCESS_SETUP_TOKEN;
  const signature = context.req.header('X-Void-App-Access-Setup') ?? '';
  if (!setupKey || setupKey.length < 32 || !/^[A-Za-z0-9_-]{43}$/.test(signature)) {
    return null;
  }
  const body = await context.req.text();
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(setupKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const proof = Uint8Array.from(atob(signature.replaceAll('-', '+').replaceAll('_', '/')), (byte) =>
    byte.charCodeAt(0),
  );
  const verified = await crypto.subtle.verify(
    'HMAC',
    key,
    proof,
    new TextEncoder().encode(`${prefix}\n${context.env.PLATFORM_INSTALLATION_ID}\n${body}`),
  );
  return verified ? body : null;
}

export async function platformAppAccess(context: Context<ApiEnv>): Promise<Response> {
  const body = await verifyAppAccessProof(context, PLATFORM_APP_ACCESS_SETUP_PROOF_PREFIX);
  if (body === null) {
    return apiError(context, 404, 'not_found', 'This platform endpoint does not exist.');
  }
  let setup: PlatformAppAccessSetup;
  try {
    setup = parsePlatformAppAccessSetup(JSON.parse(body));
  } catch {
    return apiError(context, 400, 'invalid_app_access_setup', 'Invalid app access setup.');
  }
  try {
    // A completed receipt is harmless to replay; initialization itself happens behind the traffic gate.
    const receipt = (await getPlatformSetting(context.get('db'), SETTING)) as SetupReceipt | null;
    if (
      !receipt?.complete &&
      context.env.PLATFORM_TRAFFIC_STATE !== 'staging' &&
      (await context.env.ROUTING.get(PLATFORM_DISABLED_KEY)) !== PLATFORM_DISABLED_VALUE
    ) {
      return apiError(
        context,
        409,
        'app_traffic_open',
        'Close app traffic before initializing app access.',
      );
    }
    const result = await initializePlatformAppAccess(context.env, context.get('db'), setup);
    return context.json(
      { installationId: context.env.PLATFORM_INSTALLATION_ID, ...result },
      result.ready ? 200 : 202,
    );
  } catch (error) {
    console.error('[platform] app access setup failed', error);
    if (error instanceof ZeroTrustCloudflareError && [401, 403].includes(error.status)) {
      return apiError(
        context,
        403,
        'app_access_credentials',
        'The app access token needs Access Apps and Policies Edit plus Organizations, Identity Providers, and Groups Read in the hosting account.',
        { code: 'app_access_credentials' },
      );
    }
    if (error instanceof ZeroTrustUnavailableError) {
      return apiError(context, 409, 'zero_trust_unavailable', error.message);
    }
    return apiError(
      context,
      503,
      'app_access_not_ready',
      'App access is not ready. Check the Access token, identity providers, and policy selections, then resume.',
    );
  }
}

/**
 * Uninstall handoff for an installation whose first administrator never signed
 * in. It turns off the project Zero Trust the installer enabled, using the
 * same authority that turned it on. Without a user there are no projects, and
 * no administrator who could run `void platform zero-trust disable`.
 */
export async function platformAppAccessTurnOff(context: Context<ApiEnv>): Promise<Response> {
  const body = await verifyAppAccessProof(context, PLATFORM_APP_ACCESS_TURN_OFF_PROOF_PREFIX);
  if (body === null) {
    return apiError(context, 404, 'not_found', 'This platform endpoint does not exist.');
  }
  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    // oxlint-disable-next-line quality/no-known-value-widening -- Use the same validation path for malformed JSON and invalid fields.
    input = null;
  }
  if (!input || typeof input !== 'object' || (input as { version?: unknown }).version !== 1) {
    return apiError(context, 400, 'invalid_request', 'Invalid app access request.');
  }
  const db = context.get('db');
  try {
    const [user] = await db.select({ id: users.id }).from(users).limit(1);
    if (user) {
      return apiError(
        context,
        409,
        'users_exist',
        'A platform user exists. An administrator turns off Zero Trust with `void platform zero-trust disable`.',
        { code: 'users_exist' },
      );
    }
    const configuration = await disablePlatformZeroTrust(context.env, db, 'uninstall');
    // First administrator setup does not wait for this route. Report a user
    // who signed in meanwhile, so the uninstall stops instead of continuing.
    const [signedIn] = await db.select({ id: users.id }).from(users).limit(1);
    return context.json({
      installationId: context.env.PLATFORM_INSTALLATION_ID,
      turnedOff:
        !configuration.enabled && !('operation' in configuration && configuration.operation),
      ...(signedIn ? { usersExist: true } : {}),
    });
  } catch (error) {
    console.error('[platform] app access turn-off failed', error);
    if (error instanceof ZeroTrustCloudflareError && [401, 403].includes(error.status)) {
      return apiError(
        context,
        403,
        'app_access_credentials',
        'Cloudflare rejected the saved app access token.',
        { code: 'app_access_credentials' },
      );
    }
    if (error instanceof ZeroTrustUnavailableError) {
      return apiError(context, 409, 'zero_trust_unavailable', error.message);
    }
    return apiError(
      context,
      503,
      'zero_trust_turn_off_failed',
      'Project Zero Trust could not be turned off. Retry the uninstall.',
    );
  }
}
