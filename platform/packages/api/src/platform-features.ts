import {
  apiPath,
  assertWorkerRoutesWritable,
  CloudflareApiError,
  isDefinitiveCloudflareRefusal,
} from '@void/deploy-cloudflare/api';
import { isRecord } from '@void/deploy-core';
import {
  parsePlatformInstallationManifest,
  PLATFORM_FEATURES,
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
  PLATFORM_SWITCH_FEATURES,
  platformDeploymentSchemaVersion,
  platformFeaturePlanNote,
  platformFeatureSlug,
  platformFeaturePermissions,
  platformFeatureTokenChecks,
  platformFeatureWorks,
  SECURITY_SCANNER_STEP,
  stoppedRollbackMessage,
} from '@void/platform';
import type {
  PlatformCapabilities,
  PlatformCapabilityName,
  PlatformInstallationManifest,
  PlatformTokenCheck,
} from '@void/platform';
import { SECURITY_MODE_LABELS } from '@void/platform/security-policy';
import { eq, sql } from 'drizzle-orm';
import {
  tryInstallationLifecycleLock,
  waitForInstallationLifecycleLock,
} from './auth/configuration.ts';
import { getPlatformCapabilities, versionUsesFeature } from './capabilities.ts';
import type { DeployedVersionFeatures } from './capabilities.ts';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { PlatformBusyError } from './cloudflare-read-budget.ts';
import type { ReadBudget } from './cloudflare-read-budget.ts';
import type { Db, DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { readInstallationRecord, readRollbackWait } from './installation-record.ts';
import type { InstallationRecord } from './installation-record.ts';
import { OperatorError, operatorBusyError } from './operator/common.ts';
import { hasSqlState } from './pg-errors.ts';
import { setPlatformSetting } from './platform-settings.ts';
import { usesCustomDomainRoutes } from './provisioning/custom-domain-routes.ts';
import { queryProjectImages } from './routes/usage.ts';
import { platformSettings } from './schema.ts';
import { installationZeroTrustProtects, readSecurityPolicyLenient } from './security/policy.ts';
import { securityProjectInScopeSql } from './security/project-policy.ts';
import { assertPublicGateOff } from './security/public-gate.ts';

type FeatureEnv = ApiEnv['Bindings'];

export type PlatformFeatureChange = Readonly<{ name: PlatformCapabilityName; on: boolean }>;

/** A project that uses a feature. A project can have a custom domain before its first deploy. */
export type PlatformFeatureProject = Readonly<{
  id: string;
  slug: string;
  deployedAt: string | null;
  /** The images the platform made for it this month, when it is about to stop making them. */
  images?: number | undefined;
}>;

/**
 * What the preview of a change showed to whoever confirmed it. A change that would do more than
 * this fails, so nobody turns off a feature for a project they didn't see.
 */
export type PlatformFeatureConfirmation = Readonly<{
  /** Whether the feature was on. */
  current: 'on' | 'off';
  /** The ids of the projects that use the feature. */
  projects: ReadonlyArray<string>;
  /** What the change does besides the setting, as the preview worded it. */
  work: ReadonlyArray<string>;
  /**
   * The feature that this one is a part of, such as `ai`, if it was off. This one then didn't work,
   * so turning it off stopped nothing. The CLI always says what it stops, and leaves this out.
   */
  needs: string | null;
}>;

/** What a change does, apart from the setting itself. */
type PlatformFeatureImpact = Readonly<{
  projects: ReadonlyArray<PlatformFeatureProject>;
  work: ReadonlyArray<string>;
  /** The feature that this one is a part of, while that one is off. */
  needs: PlatformCapabilityName | null;
}>;

export type PlatformFeatureChangeResult = Readonly<{
  /** False when the feature already was on or off. */
  changed: boolean;
  /** False when the setting is saved, and the next maintenance run has to send it to the Workers. */
  published: boolean;
}>;

/**
 * Why the last check of the platform's token for a feature didn't pass: Cloudflare refused the
 * token, or didn't say. It stays until a check passes, or the feature changes.
 */
export type FeatureTokenProblem = 'missing' | 'unchecked';

const TOKEN_PROBLEM_KEY = 'featureTokenProblem.';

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

async function requireInstallationRecord(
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
  const record = await readInstallationRecord(db, env.PLATFORM_INSTALLATION_ID);
  if (!record) {
    throw new OperatorError(
      409,
      'This platform has no installation record. Run `void platform repair`, then try again.',
      'invalid_installation',
    );
  }
  return record;
}

/** Why the settings are read-only now, or null. A rollback copies them, so a change could be lost. */
export async function readPlatformFeaturesReadOnlyReason(
  db: DbOrTx,
  { id, operation, status }: Pick<PlatformInstallationManifest, 'id' | 'operation' | 'status'>,
): Promise<string | null> {
  if (status === 'installed' && (!operation || operation.phase === 'complete')) {
    return null;
  }
  const rollbackWait = await readRollbackWait(db, id);
  if (rollbackWait) {
    return rollbackWait === 'stopped'
      ? stoppedRollbackMessage()
      : "Features can't change during a rollback. Try again when it finishes.";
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
      /** Its own setting. It can be on while the feature that this one is a part of is off. */
      saved: boolean;
      /** The feature that this one is a part of, while that one is off. */
      needs: PlatformCapabilityName | null;
    }>
  >;
  readOnlyReason: string | null;
  /** The projects that use each feature. */
  projects: Awaited<ReturnType<typeof readPlatformFeatureProjects>>;
}>;

/**
 * Whether projects can use each feature, in table order, and which ones do. The `env` of an admin page
 * has the saved settings.
 */
export async function readPlatformFeatureSettings(
  db: DbOrTx,
  env: Pick<FeatureEnv, 'PLATFORM_CAPABILITIES' | 'PLATFORM_INSTALLATION_ID'>,
): Promise<PlatformFeatureSettings> {
  const capabilities = getPlatformCapabilities(env);
  return {
    features: PLATFORM_SWITCH_FEATURES.map((name) => {
      const { partOf } = PLATFORM_FEATURES[name];
      return {
        name,
        on: platformFeatureWorks(name, capabilities),
        saved: capabilities[name] === true,
        needs: partOf && !capabilities[partOf] ? partOf : null,
      };
    }),
    readOnlyReason: await requireInstallationRecord(db, env).then(
      ({ manifest }) => readPlatformFeaturesReadOnlyReason(db, manifest),
      (error: unknown) => {
        if (error instanceof OperatorError && error.code === 'invalid_installation') {
          return error.message;
        }
        throw error;
      },
    ),
    projects: await readPlatformFeatureProjects(db, { capabilities }),
  };
}

/**
 * The projects that use each feature: with their live version, a custom domain, or a scan. Nothing
 * records which ones search the web.
 */
export async function readPlatformFeatureProjects(
  db: DbOrTx,
  { capabilities }: Pick<PlatformInstallationManifest['deployment'], 'capabilities'>,
): Promise<ReadonlyMap<PlatformCapabilityName, ReadonlyArray<PlatformFeatureProject>>> {
  const { mode } = await readSecurityPolicyLenient(db);
  const isScanned =
    capabilities.securityAudits && mode !== 'disabled'
      ? sql`(projects.active_deployment_id IS NOT NULL AND projects.slug NOT LIKE 'preview-%'
          AND ${securityProjectInScopeSql(mode, await installationZeroTrustProtects(db))})`
      : sql`false`;
  const live = await db.execute<{
    id: string;
    slug: string;
    deployed_at: string | null;
    bindings: DeployedVersionFeatures['bindings'] | null;
    sandbox: DeployedVersionFeatures['sandbox'] | null;
    custom_domain: boolean;
    scanned: boolean;
  }>(sql`
    SELECT projects.id, projects.slug,
      to_char(deployments.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deployed_at,
      deployments.manifest::jsonb -> 'bindings' AS bindings,
      deployments.manifest::jsonb -> 'sandbox' AS sandbox,
      EXISTS (SELECT 1 FROM domains WHERE domains.project_id = projects.id) AS custom_domain,
      ${isScanned} OR EXISTS (
        SELECT 1 FROM security_scans WHERE security_scans.project_id = projects.id
          AND security_scans.status IN ('pending_input', 'queued', 'running')
      ) AS scanned
    FROM projects
    LEFT JOIN deployments ON deployments.id = projects.active_deployment_id
    LEFT JOIN project_zero_trust ON project_zero_trust.project_id = projects.id
    WHERE projects.status = 'active'
    ORDER BY deployments.created_at DESC NULLS LAST, projects.slug
  `);
  const users = new Map(
    PLATFORM_SWITCH_FEATURES.map((name) => [name, new Array<PlatformFeatureProject>()] as const),
  );
  for (const row of live.rows) {
    const { id, slug, deployed_at: deployedAt } = row;
    const version = { bindings: row.bindings ?? undefined, sandbox: row.sandbox ?? undefined };
    for (const [name, projects] of users) {
      if (
        versionUsesFeature(name, version) ||
        (name === 'customDomains' && row.custom_domain) ||
        (name === 'securityAudits' && row.scanned)
      ) {
        projects.push({ id, slug, deployedAt });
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
  db: Db,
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
    // Cloudflare wasn't asked, so what the last check found still holds.
    if (error instanceof PlatformBusyError) {
      throw operatorBusyError(error);
    }
    if (error instanceof OperatorError) {
      await saveTokenProblem(
        db,
        name,
        error.code === 'token_permission_missing'
          ? 'missing'
          : error.code === 'token_check_failed'
            ? 'unchecked'
            : null,
      );
    }
    throw error;
  }
  await saveTokenProblem(db, name, null);
}

async function saveTokenProblem(
  db: DbOrTx,
  name: PlatformCapabilityName,
  problem: FeatureTokenProblem | null,
): Promise<void> {
  const key = `${TOKEN_PROBLEM_KEY}${name}`;
  if (problem) {
    await setPlatformSetting(db, key, problem);
  } else {
    await db.delete(platformSettings).where(eq(platformSettings.key, key));
  }
}

/** The features whose last token check didn't pass. */
export async function readTokenProblems(
  db: DbOrTx,
): Promise<ReadonlyMap<string, FeatureTokenProblem>> {
  const { rows } = await db.execute<{ name: string; problem: FeatureTokenProblem }>(sql`
    SELECT substr(key, ${TOKEN_PROBLEM_KEY.length + 1}::integer) AS name, value #>> '{}' AS problem
    FROM platform_settings WHERE starts_with(key, ${TOKEN_PROBLEM_KEY})
  `);
  return new Map(rows.map(({ name, problem }) => [name, problem]));
}

async function checkRuntimeToken(
  env: FeatureEnv,
  budget: ReadBudget,
  name: PlatformCapabilityName,
  { permission, scope, read, refuse }: PlatformTokenCheck,
): Promise<void> {
  const api = platformCloudflareApi(env.CF_API_TOKEN, {
    deadlineMs: 15_000,
    fetch: async (input, init) => budget.checkResponse(await fetch(input, init)),
  });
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
    if (refuse?.when !== 'found') {
      return;
    }
    if (!Array.isArray(found)) {
      throw new TypeError(`Cloudflare's response to ${read} has no list.`);
    }
    if (found.length === 0) {
      return;
    }
  } catch (error) {
    if (error instanceof PlatformBusyError) {
      throw error;
    }
    if (refuse && error instanceof CloudflareApiError && error.code === refuse.when) {
      throw new OperatorError(409, refuse.message, 'invalid_state');
    }
    const details = { feature: platformFeatureSlug(name), permission };
    const { uncheckedPermissions = [] } = PLATFORM_FEATURES[name];
    // A proxy in front of Cloudflare's API can respond with a 403 too, and says nothing about the token.
    if (isDefinitiveCloudflareRefusal(error) && (error.status === 401 || error.status === 403)) {
      const planNote = platformFeaturePlanNote(name);
      throw new OperatorError(
        424,
        `Cloudflare refused the platform's token. Add ${[permission, ...uncheckedPermissions].join(' and ')} to it. The token's value stays the same.${planNote ? ` ${planNote}` : ''}`,
        'token_permission_missing',
        details,
      );
    }
    console.error('[features] runtime token check failed:', error);
    throw new OperatorError(
      503,
      `Cloudflare didn't answer, so Void doesn't know if the token has ${permission}. Nothing changed.`,
      'token_check_failed',
      details,
    );
  }
  throw new OperatorError(409, refuse.message, 'invalid_state');
}

async function readFeatureImpact(
  db: DbOrTx,
  { deployment }: PlatformInstallationManifest,
  { name, on }: PlatformFeatureChange,
): Promise<PlatformFeatureImpact> {
  const projects = (await readPlatformFeatureProjects(db, deployment)).get(name) ?? [];
  const { partOf } = PLATFORM_FEATURES[name];
  const needs = partOf && !deployment.capabilities[partOf] ? partOf : null;
  if (!on) {
    return { projects, work: [], needs };
  }
  const parts = PLATFORM_SWITCH_FEATURES.filter(
    (part) => PLATFORM_FEATURES[part].partOf === name && deployment.capabilities[part],
  );
  const work = parts.map(
    (part) => `starts ${PLATFORM_FEATURES[part].title} again, which is saved as on`,
  );
  if (name === 'securityAudits') {
    const { mode } = await readSecurityPolicyLenient(db);
    if (mode !== 'disabled') {
      work.push(`starts scanning again with the saved mode, ${SECURITY_MODE_LABELS[mode]}`);
    }
  }
  return { projects, work, needs };
}

function isTextList(list: unknown): list is Array<string> {
  return Array.isArray(list) && list.every((entry) => typeof entry === 'string');
}

/** The part of a request that says what was confirmed. */
export function parseFeatureConfirmation(value: unknown): PlatformFeatureConfirmation {
  if (value === undefined) {
    throw new OperatorError(
      400,
      "This request doesn't say what was confirmed, so Void changed nothing. Update the Void CLI, then run the command again.",
      'confirmation_required',
    );
  }
  const { current, projects, work, needs } = isRecord(value) ? value : {};
  if ((current !== 'on' && current !== 'off') || !isTextList(projects) || !isTextList(work)) {
    throw new OperatorError(
      400,
      'confirmed must have what the preview returned: current (on or off), the ids of the projects, and work.',
      'invalid_argument',
    );
  }
  return { current, projects, work, needs: typeof needs === 'string' ? needs : null };
}

/** Throws when a change would do something that the preview didn't show. */
function assertFeatureChangeConfirmed(
  { name, on }: PlatformFeatureChange,
  confirmed: PlatformFeatureConfirmation,
  { projects, work, needs }: PlatformFeatureImpact,
): void {
  const { title, plural, partOf } = PLATFORM_FEATURES[name];
  const confirmedIds = new Set(confirmed.projects);
  const newProjects = on ? [] : projects.filter(({ id }) => !confirmedIds.has(id));
  const newWork = work.filter((entry) => !confirmed.work.includes(entry));
  const changes = [
    ...((confirmed.current === 'on') === on
      ? [`${title} ${plural ? 'are' : 'is'} ${on ? 'off' : 'on'} now`]
      : []),
    ...(newProjects.length > 0
      ? [`more projects use ${title}: ${newProjects.map(({ slug }) => slug).join(', ')}`]
      : []),
    ...(newWork.length > 0 ? [`this now also ${newWork.join(' and ')}`] : []),
    ...(!on && partOf && confirmed.needs !== null && needs === null
      ? [`${PLATFORM_FEATURES[partOf].title} is on now, so projects can use ${title}`]
      : []),
  ];
  if (changes.length > 0) {
    throw new OperatorError(
      409,
      `The platform changed after the preview: ${changes.join(', and ')}. Void changed nothing. Preview the change again, then confirm it.`,
      'preview_changed',
    );
  }
}

/** What a change would need and affect. Throws the refusal that `changePlatformFeature` would. */
export async function previewPlatformFeature(
  db: Db,
  env: FeatureEnv,
  budget: ReadBudget,
  { name, on }: PlatformFeatureChange,
): Promise<
  Omit<PlatformFeatureImpact, 'needs'> &
    Readonly<{
      needs: Readonly<{ name: string; title: string }> | null;
      current: PlatformFeatureConfirmation['current'];
      changed: boolean;
      /** What the platform's token was checked for. */
      permissions: ReadonlyArray<string>;
      /** What it also needs, which Void can't check. */
      uncheckedPermissions: ReadonlyArray<string>;
      platform: Readonly<{ name: string; domain: string }>;
    }>
> {
  const { manifest } = await requireInstallationRecord(db, env);
  await assertFeaturesCanChange(db, manifest);
  assertFeatureWouldWork(manifest, { name, on });
  const wasOn = manifest.deployment.capabilities[name] === true;
  const changed = wasOn !== on;
  if (changed && on) {
    await assertFeatureCanTurnOn(db, env, budget, manifest, name);
  } else if (changed && name === 'securityAudits') {
    await db.transaction((tx) => assertPublicGateOff(tx));
  }
  const { application, displayName } = manifest.deployment;
  const impact = await readFeatureImpact(db, manifest, { name, on });
  const permissions = platformFeaturePermissions(name, {
    customDomainRoutes: usesCustomDomainRoutes(env),
  });
  return {
    current: wasOn ? 'on' : 'off',
    changed,
    platform: { name: displayName, domain: application.baseDomain },
    permissions: permissions.checked,
    uncheckedPermissions: permissions.unchecked,
    // What starts with the feature isn't left to do when it is on already.
    work: changed ? impact.work : [],
    needs: impact.needs && {
      name: platformFeatureSlug(impact.needs),
      title: PLATFORM_FEATURES[impact.needs].title,
    },
    projects:
      name === 'images' && !on && impact.projects.length > 0
        ? await withImagesThisMonth(env, budget, impact.projects)
        : impact.projects,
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

async function assertFeaturesCanChange(
  db: DbOrTx,
  manifest: PlatformInstallationManifest,
): Promise<void> {
  const reason = await readPlatformFeaturesReadOnlyReason(db, manifest);
  if (reason) {
    throw new OperatorError(409, reason, 'lifecycle_busy');
  }
}

/**
 * Turn a feature on or off. The installation record in PostgreSQL holds the setting, so an upgrade,
 * a repair and a rollback, by any version of the CLI, start from it. The setting is saved under the
 * lock those commands hold, and then published for the Workers.
 *
 * Doing it again finishes a change whose answer or publication was lost. It only changes what was
 * `confirmed`, compared under the lock.
 */
export async function changePlatformFeature(
  db: Db,
  env: FeatureEnv,
  budget: ReadBudget,
  change: PlatformFeatureChange,
  confirmed: PlatformFeatureConfirmation,
): Promise<PlatformFeatureChangeResult> {
  let saved = await savePlatformFeature(db, env, change, confirmed, { tokenChecked: !change.on });
  if (saved.result === 'needs-token-check') {
    // Cloudflare can take seconds to respond, so the lock isn't held for it.
    await assertFeatureCanTurnOn(db, env, budget, saved.manifest, change.name);
    saved = await savePlatformFeature(db, env, change, confirmed, { tokenChecked: true });
  }
  const published = await publishSavedFeatures(db, env);
  return {
    changed: saved.result === 'changed',
    // Another change can have been saved since, and then the Workers have that one.
    published: published !== null && (published[change.name] === true) === change.on,
  };
}

/** Sends the settings to the Workers, and returns them. When that fails, the next cron sends them. */
async function publishSavedFeatures(db: Db, env: FeatureEnv): Promise<PlatformCapabilities | null> {
  try {
    return await publishPlatformFeatures(db, env, { always: true });
  } catch (error) {
    console.error('[features] publishing the settings failed:', error);
    return null;
  }
}

/** Saves a change under the lifecycle lock, once the token was checked for it. */
async function savePlatformFeature(
  db: Db,
  env: FeatureEnv,
  { name, on }: PlatformFeatureChange,
  confirmed: PlatformFeatureConfirmation,
  { tokenChecked }: Readonly<{ tokenChecked: boolean }>,
): Promise<
  Readonly<{
    result: 'changed' | 'unchanged' | 'needs-token-check';
    manifest: PlatformInstallationManifest;
  }>
> {
  return db.transaction(async (tx) => {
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
    const { manifest } = await requireInstallationRecord(tx, env);
    await assertFeaturesCanChange(tx, manifest);
    assertFeatureWouldWork(manifest, { name, on });
    if ((manifest.deployment.capabilities[name] === true) === on) {
      return { result: 'unchanged', manifest };
    }
    if (!on && name === 'securityAudits') {
      // Without scans, projects that wait for one could go public unchecked.
      await assertPublicGateOff(tx);
    }
    assertFeatureChangeConfirmed(
      { name, on },
      confirmed,
      await readFeatureImpact(tx, manifest, { name, on }),
    );
    if (!tokenChecked) {
      return { result: 'needs-token-check', manifest };
    }
    const schemaVersion = platformDeploymentSchemaVersion({
      ...manifest.deployment,
      capabilities: { ...manifest.deployment.capabilities, [name]: on },
    });
    const updatedAt = new Date().toISOString();
    // Uninstall has to find the scanner after audits are off.
    const steps =
      name === 'securityAudits' && !manifest.steps.some(({ key }) => key === SECURITY_SCANNER_STEP)
        ? sql`|| jsonb_build_object('steps', lifecycle_manifest -> 'steps' || ${JSON.stringify([
            { key: SECURITY_SCANNER_STEP, completedAt: updatedAt, resultHash: 'created' },
          ])}::jsonb)`
        : sql``;
    // Merged into the saved record, so fields of a newer CLI stay.
    await tx.execute(sql`
      UPDATE public.__void_platform_installation
      SET lifecycle_manifest = jsonb_set(
        jsonb_set(
          lifecycle_manifest || jsonb_build_object('updatedAt', ${updatedAt}::text) ${steps},
          ARRAY['deployment', 'capabilities', ${name}::text], to_jsonb(${on}::boolean)
        ),
        '{deployment,schemaVersion}', to_jsonb(${schemaVersion}::integer)
      )
      WHERE singleton = true
    `);
    if (!on) {
      // A check from before it was on says nothing about the token now. In this transaction, because
      // nothing may fail between saving a setting and publishing it.
      await saveTokenProblem(tx, name, null);
    }
    return { result: 'changed', manifest };
  });
}

/**
 * Send the saved settings to the Workers, unless KV has them. KV can return a value from up to a
 * minute ago, so a change publishes `always`. Holding the lifecycle lock keeps
 * this copy from replacing a newer one of a CLI command, which needs its own record in KV. That
 * command publishes the settings itself, so null then only means that they aren't sent yet.
 * Otherwise this returns the settings that the Workers have now.
 */
export async function publishPlatformFeatures(
  db: Db,
  env: FeatureEnv,
  { always = false }: { always?: boolean } = {},
): Promise<PlatformCapabilities | null> {
  return db.transaction(async (tx) => {
    if (!(await tryInstallationLifecycleLock(tx))) {
      return null;
    }
    const { saved, manifest } = await requireInstallationRecord(tx, env);
    const published = always
      ? null
      : await env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
    if (published === null || !hasFeatureSettings(published, manifest)) {
      await env.ROUTING.put(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY, JSON.stringify(saved));
    }
    return manifest.deployment.capabilities;
  });
}

function hasFeatureSettings(published: string, { deployment }: PlatformInstallationManifest) {
  const { capabilities } = parsePlatformInstallationManifest(JSON.parse(published)).deployment;
  return PLATFORM_SWITCH_FEATURES.every(
    (name) => (capabilities[name] === true) === (deployment.capabilities[name] === true),
  );
}
