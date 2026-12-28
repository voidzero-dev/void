import {
  apiPath,
  assertWorkerRoutesWritable,
  CloudflareApiError,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { isRecord } from '@void/deploy-core';
import {
  parsePlatformInstallationManifest,
  PLATFORM_FEATURES,
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
  PLATFORM_SWITCH_FEATURES,
  platformDeploymentSchemaVersion,
  platformFeatureSlug,
  platformFeatureTokenChecks,
  platformFeatureWorks,
} from '@void/platform';
import type {
  PlatformCapabilityName,
  PlatformInstallationManifest,
  PlatformTokenCheck,
} from '@void/platform';
import { sql } from 'drizzle-orm';
import {
  tryInstallationLifecycleLock,
  waitForInstallationLifecycleLock,
} from './auth/configuration.ts';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { PlatformBusyError } from './cloudflare-read-budget.ts';
import type { ReadBudget } from './cloudflare-read-budget.ts';
import type { Db, DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { OperatorError, operatorBusyError } from './operator/common.ts';
import { hasSqlState } from './pg-errors.ts';
import { usesCustomDomainRoutes } from './provisioning/custom-domain-routes.ts';
import {
  customDomainsWithoutOrigin,
  customDomainTarget,
  ensureFallbackOrigin,
  fallbackOriginError,
  readFallbackOriginState,
  toSentences,
} from './provisioning/fallback-origin.ts';
import { queryProjectImages } from './routes/usage.ts';
import { assertPublicGateOff } from './security/public-gate.ts';

type FeatureEnv = ApiEnv['Bindings'];

type InstallationRecord = Readonly<{
  /** As saved: a newer CLI can have added fields that this version doesn't know. */
  saved: Record<string, unknown>;
  manifest: PlatformInstallationManifest;
}>;

export type PlatformFeatureChange = Readonly<{ name: PlatformCapabilityName; on: boolean }>;

/** A project whose live version uses a feature. */
export type PlatformFeatureProject = Readonly<{
  id: string;
  slug: string;
  deployedAt: string;
  /** The images the platform made for it this month, when it is about to stop making them. */
  images?: number | undefined;
}>;

export type PlatformFeatureChangeResult = Readonly<{
  /** False when the feature already was on or off. */
  changed: boolean;
  /** Whether the feature was on without its setup in Cloudflare, which Void now did. */
  repaired: boolean;
  /** False when the setting is saved, and the next maintenance run has to send it to the Workers. */
  published: boolean;
}>;

/**
 * What a check of the platform's token responds with when Cloudflare refuses it, and when Cloudflare
 * doesn't say. The audit log keeps the status, which is how the last check of a feature is found.
 */
export const TOKEN_PERMISSION_MISSING_STATUS = 424;
export const TOKEN_CHECK_FAILED_STATUS = 503;
/** The token passed, and something else in the Cloudflare account keeps the feature off. */
export const ACCOUNT_NOT_READY_STATUS = 412;

/** The feature a request names, such as `ai-search`. */
export function parsePlatformFeature(slug: string): PlatformCapabilityName {
  const name = PLATFORM_SWITCH_FEATURES.find((entry) => platformFeatureSlug(entry) === slug);
  if (!name) {
    throw new OperatorError(
      400,
      `There is no feature named ${slug} to turn on or off. Choose one of: ${PLATFORM_SWITCH_FEATURES.map(platformFeatureSlug).join(', ')}.`,
      'invalid_argument',
    );
  }
  return name;
}

async function readInstallationRecord(
  db: DbOrTx,
  env: Pick<FeatureEnv, 'PLATFORM_INSTALLATION_ID'>,
): Promise<InstallationRecord> {
  if (!env.PLATFORM_INSTALLATION_ID) {
    throw new OperatorError(
      501,
      'Features can only be turned on and off on an installed platform.',
      'capability_unavailable',
    );
  }
  const rows = await db.execute<{ lifecycle_manifest: unknown }>(sql`
    SELECT lifecycle_manifest FROM public.__void_platform_installation
    WHERE singleton = true AND installation_id = ${env.PLATFORM_INSTALLATION_ID}
  `);
  const saved = rows.rows[0]?.lifecycle_manifest;
  if (!isRecord(saved)) {
    throw new OperatorError(
      409,
      'This platform has no installation record. Run `void platform repair`, then try again.',
      'invalid_installation',
    );
  }
  return { saved, manifest: parsePlatformInstallationManifest(saved) };
}

/** Why the settings are read-only now, or null. A rollback copies them, so a change could be lost. */
export function platformFeaturesReadOnlyReason({
  operation,
  status,
}: Pick<PlatformInstallationManifest, 'operation' | 'status'>): string | null {
  if (status === 'installed' && (!operation || operation.phase === 'complete')) {
    return null;
  }
  return operation && operation.phase !== 'complete' && operation.phase !== 'failed'
    ? `Features can't change during ${operation.action === 'upgrade' || operation.action === 'install' || operation.action === 'enable' ? 'an' : 'a'} ${operation.action}. Try again when it finishes.`
    : "Features can't change until the last platform command has finished. Run `void platform status` to see what is left.";
}

export type PlatformFeatureSettings = Readonly<{
  features: ReadonlyArray<
    Readonly<{
      name: PlatformCapabilityName;
      on: boolean;
      /** The feature that this one is a part of, while that one is off. */
      needs: PlatformCapabilityName | null;
    }>
  >;
  readOnlyReason: string | null;
}>;

/** Whether projects can use each feature, in table order. */
export async function readPlatformFeatureSettings(
  db: DbOrTx,
  env: Pick<FeatureEnv, 'PLATFORM_INSTALLATION_ID'>,
): Promise<PlatformFeatureSettings> {
  const { manifest } = await readInstallationRecord(db, env);
  const { capabilities } = manifest.deployment;
  return {
    features: PLATFORM_SWITCH_FEATURES.map((name) => {
      const { partOf } = PLATFORM_FEATURES[name];
      return {
        name,
        on: platformFeatureWorks(name, capabilities),
        needs: partOf && !capabilities[partOf] ? partOf : null,
      };
    }),
    readOnlyReason: platformFeaturesReadOnlyReason(manifest),
  };
}

/** The projects whose live version uses each feature, except Web Search, which nothing records. */
export async function readPlatformFeatureProjects(
  db: DbOrTx,
): Promise<ReadonlyMap<PlatformCapabilityName, ReadonlyArray<PlatformFeatureProject>>> {
  const live = await db.execute<{
    id: string;
    slug: string;
    deployed_at: string;
    bindings: unknown;
    sandbox: boolean;
    custom_domain: boolean;
  }>(sql`
    SELECT projects.id, projects.slug,
      to_char(deployments.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deployed_at,
      deployments.manifest::jsonb -> 'bindings' AS bindings,
      deployments.manifest::jsonb ? 'sandbox' AS sandbox,
      EXISTS (SELECT 1 FROM domains WHERE domains.project_id = projects.id) AS custom_domain
    FROM projects
    JOIN deployments ON deployments.id = projects.active_deployment_id
    WHERE projects.status = 'active' AND deployments.manifest IS NOT NULL
    ORDER BY deployments.created_at DESC
  `);
  const users = new Map<PlatformCapabilityName, Array<PlatformFeatureProject>>();
  for (const row of live.rows) {
    const { id, slug, deployed_at: deployedAt, bindings, sandbox } = row;
    const used = isRecord(bindings) ? bindings : {};
    for (const name of PLATFORM_SWITCH_FEATURES) {
      const { deployBinding } = PLATFORM_FEATURES[name];
      const uses =
        deployBinding === 'sandbox'
          ? sandbox
          : deployBinding !== undefined && used[deployBinding] !== undefined;
      // `void/ai` calls the platform's proxy without a binding in the app's configuration.
      if (
        uses ||
        (name === 'ai' && used.ai === true) ||
        (name === 'customDomains' && row.custom_domain)
      ) {
        users.set(name, [...(users.get(name) ?? []), { id, slug, deployedAt }]);
      }
    }
  }
  return users;
}

/** Throws when the feature is a part of one that is off, so turning it on would do nothing. */
function assertFeatureWouldWork(
  { deployment }: PlatformInstallationManifest,
  { name, on }: PlatformFeatureChange,
): void {
  const { title, partOf } = PLATFORM_FEATURES[name];
  if (on && partOf && !deployment.capabilities[partOf]) {
    const needed = PLATFORM_FEATURES[partOf].title;
    throw new OperatorError(
      409,
      `${title} is a part of ${needed}, which is off. Turn on ${needed} first.`,
      'invalid_state',
      { requires: platformFeatureSlug(partOf) },
    );
  }
}

/** Throws unless the platform can turn the feature on: what it needs first, then its token. */
async function assertFeatureCanTurnOn(
  env: FeatureEnv,
  budget: ReadBudget,
  { deployment }: PlatformInstallationManifest,
  name: PlatformCapabilityName,
): Promise<void> {
  if (name === 'customDomains' && !deployment.application.zoneName) {
    throw new OperatorError(
      409,
      'This platform only has a workers.dev address. Before you turn on custom domains, add a domain with `void platform domain set <domain>`.',
      'invalid_state',
    );
  }
  const checks = platformFeatureTokenChecks(name, {
    customDomainRoutes: usesCustomDomainRoutes(env),
  });
  if (checks.length === 0) {
    return;
  }
  try {
    await budget.spend(checks.length);
    await Promise.all(checks.map((check) => checkRuntimeToken(env, budget, name, check)));
  } catch (error) {
    if (error instanceof PlatformBusyError) {
      throw operatorBusyError(error);
    }
    // Only custom domains are checked while they are on, to repair them.
    throw deployment.capabilities[name] && isMissingPermission(error)
      ? whileCustomDomainsAreOn(env, error)
      : error;
  }
}

function isMissingPermission(error: unknown): error is OperatorError {
  return error instanceof OperatorError && error.code === 'token_permission_missing';
}

/** A refused token stops a repair, and the feature stays on without what it needs. */
function whileCustomDomainsAreOn(env: FeatureEnv, error: OperatorError): OperatorError {
  return new OperatorError(
    error.status,
    `${error.message} ${customDomainsWithoutOrigin(env, true)}`,
    error.code,
    error.details,
  );
}

/** The platform's own token, for the checks and setup of a feature. */
export function runtimeTokenApi(env: FeatureEnv, budget: ReadBudget): CloudflareApi {
  return platformCloudflareApi(env.CF_API_TOKEN, {
    deadlineMs: 15_000,
    fetch: async (input, init) => budget.checkResponse(await fetch(input, init)),
  });
}

function isTokenRefusal(error: unknown): boolean {
  return error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);
}

function tokenPermissionMissing(name: PlatformCapabilityName, permission: string): OperatorError {
  return new OperatorError(
    TOKEN_PERMISSION_MISSING_STATUS,
    `Cloudflare refused the platform's token. Add ${permission} to it. The token's value stays the same.`,
    'token_permission_missing',
    { feature: platformFeatureSlug(name), permission },
  );
}

/** Throws an `OperatorError` that says what the token or the zone lacks. */
export async function checkRuntimeToken(
  env: FeatureEnv,
  budget: ReadBudget,
  name: PlatformCapabilityName,
  { permission, scope, read, refuse }: PlatformTokenCheck,
): Promise<void> {
  const api = runtimeTokenApi(env, budget);
  try {
    if (read === 'worker-routes') {
      await assertWorkerRoutesWritable((path) => api.request('DELETE', path), env.CF_ZONE_ID);
      return;
    }
    const base =
      scope === 'account'
        ? apiPath`/accounts/${env.CF_ACCOUNT_ID}`
        : apiPath`/zones/${env.CF_ZONE_ID}`;
    const found = await api.request<unknown>('GET', `${base}${read}`);
    if (refuse?.when !== 'found' || !Array.isArray(found) || found.length === 0) {
      return;
    }
  } catch (error) {
    if (error instanceof PlatformBusyError) {
      throw error;
    }
    if (refuse && error instanceof CloudflareApiError && error.code === refuse.when) {
      throw new OperatorError(ACCOUNT_NOT_READY_STATUS, refuse.message, 'invalid_state');
    }
    if (isTokenRefusal(error)) {
      throw tokenPermissionMissing(name, permission);
    }
    console.error('[features] runtime token check failed:', error);
    throw new OperatorError(
      TOKEN_CHECK_FAILED_STATUS,
      `Cloudflare didn't answer, so Void doesn't know if the token has ${permission}. Nothing changed.`,
      'token_check_failed',
      { feature: platformFeatureSlug(name), permission },
    );
  }
  throw new OperatorError(ACCOUNT_NOT_READY_STATUS, refuse.message, 'invalid_state');
}

/** What a change would need and affect. Throws the refusal that `changePlatformFeature` would. */
export async function previewPlatformFeature(
  db: Db,
  env: FeatureEnv,
  budget: ReadBudget,
  { name, on }: PlatformFeatureChange,
): Promise<
  Readonly<{
    changed: boolean;
    /** What the platform's token was checked for. */
    permissions: ReadonlyArray<string>;
    platform: Readonly<{ name: string; domain: string }>;
    projects: ReadonlyArray<PlatformFeatureProject>;
    /**
     * What Void does in Cloudflare before it turns the feature on. When `changed` is false, the
     * feature is on without it, and turning it on again repairs that.
     */
    setup: string | null;
  }>
> {
  const { manifest } = await readInstallationRecord(db, env);
  assertFeaturesCanChange(manifest);
  assertFeatureWouldWork(manifest, { name, on });
  const changed = (manifest.deployment.capabilities[name] === true) !== on;
  let setup: string | null = null;
  if (on && name === 'customDomains') {
    await assertFeatureCanTurnOn(env, budget, manifest, name);
    setup = await previewFallbackOrigin(env, budget, !changed);
  } else if (changed && on) {
    await assertFeatureCanTurnOn(env, budget, manifest, name);
  } else if (changed && name === 'securityAudits') {
    await db.transaction((tx) => assertPublicGateOff(tx, env));
  }
  const { application, displayName } = manifest.deployment;
  let projects = (await readPlatformFeatureProjects(db)).get(name) ?? [];
  if (name === 'images' && !on && projects.length > 0) {
    projects = await withImagesThisMonth(env, budget, projects);
  }
  return {
    changed,
    platform: { name: displayName, domain: application.baseDomain },
    permissions: [
      ...new Set(
        platformFeatureTokenChecks(name, { customDomainRoutes: usesCustomDomainRoutes(env) }).map(
          (check) => check.permission,
        ),
      ),
    ],
    projects,
    setup,
  };
}

/** Leaves out the counts when they'd be incomplete, or when Cloudflare doesn't answer. */
async function withImagesThisMonth(
  env: FeatureEnv,
  budget: ReadBudget,
  projects: ReadonlyArray<PlatformFeatureProject>,
): Promise<ReadonlyArray<PlatformFeatureProject>> {
  const now = new Date();
  try {
    const images = await queryProjectImages(
      env,
      projects.map(({ id }) => id),
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth())),
      budget,
    );
    return projects.map((project) => ({ ...project, images: images.get(project.id) }));
  } catch (error) {
    console.error('[features] counting images failed:', error);
    return projects;
  }
}

/** What turning custom domains on would do about the fallback origin, or null when it is active. */
async function previewFallbackOrigin(
  env: FeatureEnv,
  budget: ReadBudget,
  isFeatureOn: boolean,
): Promise<string | null> {
  const target = customDomainTarget(env);
  const state = await withFallbackOrigin(env, budget, isFeatureOn, (api) =>
    readFallbackOriginState(api, env),
  );
  if (state.kind === 'other') {
    throw fallbackOriginError(env, state, isFeatureOn);
  }
  return state.kind === 'active'
    ? null
    : state.kind === 'setting-up'
      ? `waits until Cloudflare has set up ${target} as the zone's fallback origin`
      : `sets ${target} as the zone's fallback origin`;
}

/** Read or set the fallback origin with the platform's token, with errors that say what is known. */
async function withFallbackOrigin<T>(
  env: FeatureEnv,
  budget: ReadBudget,
  isFeatureOn: boolean,
  work: (api: CloudflareApi) => Promise<T>,
): Promise<T> {
  try {
    await budget.spend(2);
    return await work(runtimeTokenApi(env, budget));
  } catch (error) {
    if (error instanceof PlatformBusyError) {
      throw operatorBusyError(error);
    }
    if (error instanceof OperatorError) {
      throw error;
    }
    if (isTokenRefusal(error)) {
      // The check before only reads, so a token with Read gets this far.
      const refusal = tokenPermissionMissing('customDomains', 'Zone → SSL and Certificates → Edit');
      throw isFeatureOn ? whileCustomDomainsAreOn(env, refusal) : refusal;
    }
    console.error('[features] reading or setting the fallback origin failed:', error);
    const target = customDomainTarget(env);
    const feature = customDomainsWithoutOrigin(env, isFeatureOn);
    const messages = error instanceof CloudflareApiError ? error.messages : [];
    const reason = messages.length > 0 ? toSentences(messages.map(({ message }) => message)) : null;
    throw new OperatorError(
      502,
      // Only an answer to the change says that it didn't happen.
      error instanceof CloudflareApiError && error.status < 500 && error.request?.startsWith('PUT ')
        ? `Cloudflare refused ${target} as the fallback origin${reason ? `: ${reason}` : '.'} ${feature} Try again.`
        : `Cloudflare didn't confirm the fallback origin${reason ? `: ${reason}` : '.'} Void doesn't know if it is ${target}. ${feature} Try again.`,
      'operator_error',
    );
  }
}

function assertFeaturesCanChange(manifest: PlatformInstallationManifest): void {
  const reason = platformFeaturesReadOnlyReason(manifest);
  if (reason) {
    throw new OperatorError(409, reason, 'lifecycle_busy');
  }
}

/**
 * Turn a feature on or off. The installation record in PostgreSQL holds the setting, so an upgrade,
 * a repair and a rollback, by any version of the CLI, start from it. The setting is saved under the
 * lock those commands hold, and then published for the Workers.
 *
 * Doing it again finishes a change whose answer or publication was lost. For custom domains, it also
 * sets a fallback origin that is missing.
 */
export async function changePlatformFeature(
  db: Db,
  env: FeatureEnv,
  budget: ReadBudget,
  { name, on }: PlatformFeatureChange,
): Promise<PlatformFeatureChangeResult> {
  const before = await readInstallationRecord(db, env);
  const wasOn = before.manifest.deployment.capabilities[name] === true;
  let didSetup = false;
  // Cloudflare can take seconds to respond, so this runs before the lock.
  if (on && name === 'customDomains') {
    assertFeaturesCanChange(before.manifest);
    await assertFeatureCanTurnOn(env, budget, before.manifest, name);
    didSetup = await withFallbackOrigin(env, budget, wasOn, (api) =>
      ensureFallbackOrigin(api, env, { isFeatureOn: wasOn }),
    );
  } else if (on && !wasOn) {
    await assertFeatureCanTurnOn(env, budget, before.manifest, name);
  }
  const changed = await db.transaction(async (tx) => {
    try {
      await waitForInstallationLifecycleLock(tx);
    } catch (error) {
      if (!hasSqlState(error, '55P03')) {
        throw error;
      }
      throw new OperatorError(
        409,
        "Another change to the platform is running, so features can't change now. Try again when it finishes.",
        'lifecycle_busy',
      );
    }
    // A new statement reads what the previous holder of the lock saved.
    const { manifest } = await readInstallationRecord(tx, env);
    assertFeaturesCanChange(manifest);
    assertFeatureWouldWork(manifest, { name, on });
    if ((manifest.deployment.capabilities[name] === true) === on) {
      return false;
    }
    if (on && wasOn) {
      // Someone turned it off after this request started, which can wait for Cloudflare.
      const { title, plural } = PLATFORM_FEATURES[name];
      throw new OperatorError(
        409,
        `${title} ${plural ? 'were' : 'was'} turned off while this request was running, so Void left ${plural ? 'them' : 'it'} off. To turn ${plural ? 'them' : 'it'} on, try again.`,
        'invalid_state',
      );
    }
    if (!on && name === 'securityAudits') {
      // Without scans, projects that wait for one could go public unchecked.
      await assertPublicGateOff(tx, env);
    }
    const schemaVersion = platformDeploymentSchemaVersion({
      ...manifest.deployment,
      capabilities: { ...manifest.deployment.capabilities, [name]: on },
    });
    // Merged into the saved record, so fields of a newer CLI stay.
    await tx.execute(sql`
      UPDATE public.__void_platform_installation
      SET lifecycle_manifest = jsonb_set(
        jsonb_set(
          lifecycle_manifest || jsonb_build_object('updatedAt', ${new Date().toISOString()}::text),
          ARRAY['deployment', 'capabilities', ${name}::text], to_jsonb(${on}::boolean)
        ),
        '{deployment,schemaVersion}', to_jsonb(${schemaVersion}::integer)
      )
      WHERE singleton = true
    `);
    return true;
  });
  const published = await publishPlatformFeatures(db, env, { always: true }).catch(
    (error: unknown) => {
      console.error('[features] publishing the settings failed:', error);
      return false;
    },
  );
  return { changed, repaired: didSetup && !changed, published };
}

/**
 * Send the saved settings to the Workers, unless KV has them. KV can return a value from up to a
 * minute ago, so a change publishes `always`. Holding the lifecycle lock keeps
 * this copy from replacing a newer one of a CLI command, which needs its own record in KV. That
 * command publishes the settings itself, so false then only means that they aren't sent yet.
 */
export async function publishPlatformFeatures(
  db: Db,
  env: FeatureEnv,
  { always = false }: { always?: boolean } = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await tryInstallationLifecycleLock(tx))) {
      return false;
    }
    const { saved, manifest } = await readInstallationRecord(tx, env);
    const published = always
      ? null
      : await env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
    if (published === null || !hasFeatureSettings(published, manifest)) {
      await env.ROUTING.put(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY, JSON.stringify(saved));
    }
    return true;
  });
}

function hasFeatureSettings(published: string, { deployment }: PlatformInstallationManifest) {
  const { capabilities } = parsePlatformInstallationManifest(JSON.parse(published)).deployment;
  return PLATFORM_SWITCH_FEATURES.every(
    (name) => (capabilities[name] === true) === (deployment.capabilities[name] === true),
  );
}
