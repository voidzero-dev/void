import { createDeployResourcePlan, DEFAULT_SANDBOX_MAX_INSTANCE_TYPE } from '@void/deploy-core';
import type { DeployManifest, DeployResource, WorkflowDefinition } from '@void/deploy-core';
import type { PlatformCapabilities } from '@void/platform';
import {
  createDefaultPlanCatalog,
  editablePlanLimitKeys,
  missingPlanLimitDefaults,
  parsePlatformPlanCatalog,
  planLimitsIntroducedBy,
  REMOVED_PLAN_LIMITS,
} from '@void/platform/plans';
import type {
  BuiltinPlanId,
  PlanLimits,
  PlatformPlanCatalog,
  PlatformPlanDefinition,
} from '@void/platform/plans';
import { and, count, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { DbOrTx } from './db.ts';
import { OperatorError } from './operator/common.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';
import { projects, resources, users } from './schema.ts';
import { guardWorkflowStateWrite } from './workflow-lifecycle.ts';

export async function readPlanCatalogWithAccounts(
  db: DbOrTx,
  initialDefaultPlanId: BuiltinPlanId = 'free',
) {
  const [catalog, accounts] = await Promise.all([
    readPlanCatalog(db, initialDefaultPlanId),
    db.select({ planId: users.plan, count: count() }).from(users).groupBy(users.plan),
  ]);
  return { catalog, accounts };
}

export const PLAN_CATALOG_SETTING = 'plans:catalog';

/** Each recurring cron expression occupies its own Cloudflare account schedule. */
export function workflowScheduleLimitError(
  workflows: ReadonlyArray<WorkflowDefinition> | undefined,
  limits: PlanLimits,
): string | null {
  const limit = limits.workflowSchedulesPerProject;
  const count =
    workflows?.reduce(
      (total, workflow) => total + (workflow.settings?.schedules?.length ?? 0),
      0,
    ) ?? 0;
  return limit > 0 && count > limit
    ? `This deployment requests ${count} recurring Workflow schedules. Your plan allows ${limit} per project.`
    : null;
}

/**
 * Serialize catalog changes and account assignments, including the first write.
 * `shared` lets readers that must not race a plan change (a new project reading its
 * plan's AI logging default) run together while still waiting for a writer.
 */
export async function lockPlanCatalog(
  tx: DbOrTx,
  mode: 'exclusive' | 'shared' = 'exclusive',
): Promise<void> {
  await tx.execute(
    mode === 'shared'
      ? sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('void:platform:plans', 0))`
      : sql`SELECT pg_advisory_xact_lock(hashtextextended('void:platform:plans', 0))`,
  );
}

export async function readPlanCatalog(
  db: DbOrTx,
  initialDefaultPlanId: BuiltinPlanId = 'free',
): Promise<PlatformPlanCatalog> {
  return parseSavedPlanCatalog(
    await getPlatformSetting(db, PLAN_CATALOG_SETTING),
    initialDefaultPlanId,
  );
}

/**
 * The plan the catalog defaults to before an operator saves one. Installations that
 * already had accounts under the earlier `custom` default had that catalog saved by
 * migration 0075, so this only applies to new installations.
 */
export function initialPlanDefaultFor(env: {
  PLATFORM_INSTALLATION_ID?: string | undefined;
}): BuiltinPlanId {
  return env.PLATFORM_INSTALLATION_ID ? 'standard' : 'free';
}

/** Parses a saved `plans:catalog` value; `null` (never saved) is the built-in catalog. */
export function parseSavedPlanCatalog(
  saved: unknown,
  initialDefaultPlanId: BuiltinPlanId = 'free',
): PlatformPlanCatalog {
  if (saved === null || saved === undefined) {
    return createDefaultPlanCatalog(initialDefaultPlanId);
  }
  try {
    return parsePlatformPlanCatalog(saved);
  } catch (error) {
    console.error('[plans] invalid saved catalog', error);
    throw new OperatorError(
      500,
      'The saved plan catalog is invalid. Restore its last valid configuration.',
      'invalid_saved_plan_catalog',
    );
  }
}

/**
 * Limits that runtimes an installation can still roll back to don't know. A plan saves
 * one only when it differs from the value reads fill in, so built-in or untouched plans
 * stay readable there (see `PlanLimitField.runtimeProtocol`).
 */
const ROLLBACK_OMITTED_LIMITS: ReadonlySet<string> = new Set(
  planLimitsIntroducedBy(['projectLimits', 'sandboxSnapshotLimits']),
);

/**
 * The limits a plan saves. A limit whose capability is off, such as the Images limit
 * while Cloudflare Images is off, stays out too: a runtime from before that capability
 * can still be a rollback target. With the capability on, the runtime's flag for it
 * blocks that rollback. Reads fill omitted limits back in from the defaults. The
 * removed storage limits are saved as 0 because those runtimes require them; nothing
 * reads them.
 */
function savedPlanLimits(
  plan: Pick<PlatformPlanDefinition, 'id' | 'builtin' | 'limits'>,
  kept: ReadonlyArray<string>,
) {
  const defaults: Record<string, number> = missingPlanLimitDefaults(plan);
  return {
    ...Object.fromEntries(REMOVED_PLAN_LIMITS.map((key) => [key, 0])),
    ...Object.fromEntries(
      Object.entries(plan.limits).filter(
        ([key, value]) =>
          kept.includes(key) && !(ROLLBACK_OMITTED_LIMITS.has(key) && value === defaults[key]),
      ),
    ),
  };
}

/** Saves the catalog with the installation's capabilities, which decide the limits it keeps. */
export async function writePlanCatalog(
  db: DbOrTx,
  catalog: PlatformPlanCatalog,
  capabilities: Partial<PlatformCapabilities>,
): Promise<void> {
  const parsed = parsePlatformPlanCatalog(catalog);
  const kept = editablePlanLimitKeys(capabilities);
  const saved = {
    ...parsed,
    plans: parsed.plans.map(({ sandboxMaxInstanceType, ...plan }) => ({
      ...plan,
      limits: savedPlanLimits(plan, kept),
      // Runtimes from before this limit ignore it, so while a plan saves one, rollback to
      // such a runtime is refused. Reads fill the default back in.
      ...(sandboxMaxInstanceType !== DEFAULT_SANDBOX_MAX_INSTANCE_TYPE && {
        sandboxMaxInstanceType,
      }),
    })),
  };
  await db.transaction(async (tx) => {
    await guardWorkflowStateWrite(tx);
    await setPlatformSetting(tx, PLAN_CATALOG_SETTING, saved);
  });
}

/** Preserve the legacy free limits for accounts with an unknown historic plan ID. */
export function planFromCatalog(catalog: PlatformPlanCatalog, id: string): PlatformPlanDefinition {
  const plan = catalog.plans.find((plan) => plan.id === id);
  if (plan) {
    return plan;
  }
  const fallback = createDefaultPlanCatalog().plans.find((plan) => plan.id === 'free');
  if (!fallback) {
    throw new Error('The built-in free plan is missing.');
  }
  // Legacy installations allowed short slugs for every ID except literal free.
  // Preserve that behavior while retaining the historic free quota fallback.
  return { ...fallback, allowShortSlugs: id !== 'free' };
}

export async function resolvePlan(db: DbOrTx, id: string): Promise<PlatformPlanDefinition> {
  return planFromCatalog(await readPlanCatalog(db), id);
}

export async function resolvePlanLimits(db: DbOrTx, id: string): Promise<PlanLimits> {
  return (await resolvePlan(db, id)).limits;
}

export async function getDefaultPlan(
  db: DbOrTx,
  initialDefaultPlanId: BuiltinPlanId = 'free',
): Promise<PlatformPlanDefinition> {
  const catalog = await readPlanCatalog(db, initialDefaultPlanId);
  const plan = catalog.plans.find((plan) => plan.id === catalog.defaultPlanId);
  if (!plan) {
    throw new Error('The default plan is missing from the catalog.');
  }
  return plan;
}

export async function requireAssignablePlan(
  db: DbOrTx,
  id: string,
): Promise<PlatformPlanDefinition> {
  const catalog = await readPlanCatalog(db);
  const plan = catalog.plans.find((plan) => plan.id === id);
  if (!plan) {
    throw new OperatorError(400, 'Unknown plan.', 'invalid_plan');
  }
  if (plan.archived) {
    throw new OperatorError(
      409,
      'This plan is archived. Restore it before assigning new accounts.',
      'plan_archived',
    );
  }
  return plan;
}

/** The private previews an account can own, across connected apps. */
const PREVIEW_PROJECT_LIMIT = 10;

/** Which limit a project counts against: private previews have their own. */
export type ProjectLimitKind = 'project' | 'preview';

/** A new or transferred project would put its owner over its limit. */
export class ProjectLimitError extends Error {
  constructor(
    readonly kind: ProjectLimitKind,
    readonly limit: number,
  ) {
    super(`The account allows ${limit} ${kind === 'preview' ? 'previews' : 'projects'}.`);
  }
}

/**
 * Refuses another project of this kind for `ownerId` at its limit. A private preview
 * counts against the owner's ten previews. Any other project counts against the
 * plan's `maxProjects`, where projects being deleted are on their way out and don't
 * count. Locks the owner so concurrent creates and transfers count each other.
 * Accounts already above a lowered limit keep their projects.
 */
export async function assertProjectLimit(
  tx: DbOrTx,
  ownerId: string,
  kind: ProjectLimitKind,
): Promise<void> {
  const [owner] = await tx
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.id, ownerId))
    .for('update');
  if (kind === 'preview') {
    const [previews] = await tx
      .select({ count: count() })
      .from(projects)
      .where(and(eq(projects.user_id, ownerId), isNotNull(projects.preview_client_id)));
    if (previews.count >= PREVIEW_PROJECT_LIMIT) {
      throw new ProjectLimitError(kind, PREVIEW_PROJECT_LIMIT);
    }
    return;
  }
  const { maxProjects } = await resolvePlanLimits(tx, owner.plan);
  if (maxProjects === 0) {
    return;
  }
  const [owned] = await tx
    .select({ count: count() })
    .from(projects)
    .where(
      and(
        eq(projects.user_id, ownerId),
        isNull(projects.preview_client_id),
        ne(projects.status, 'deleting'),
      ),
    );
  if (owned.count >= maxProjects) {
    throw new ProjectLimitError(kind, maxProjects);
  }
}

const LIMITED_RESOURCE_TYPES = ['d1', 'kv', 'r2', 'queue'] as const;
type LimitedResourceType = (typeof LIMITED_RESOURCE_TYPES)[number];
const LIMITED_RESOURCE_LABELS: Record<LimitedResourceType, string> = {
  d1: 'D1',
  kv: 'KV',
  r2: 'R2',
  queue: 'Queue',
};

function resourceCount(n: number) {
  return `${n} ${n === 1 ? 'resource' : 'resources'}`;
}

function isLimitedResource(
  resource: DeployResource,
): resource is Extract<DeployResource, { type: LimitedResourceType }> {
  return (LIMITED_RESOURCE_TYPES as ReadonlyArray<string>).includes(resource.type);
}

/**
 * Refuses a deployment that would provision D1, KV, R2 or Queue resources past
 * the plan's `resourcesPerProject`. Resources stay with a project until it is
 * deleted, so every `resources` row counts. A project already above a lowered
 * limit keeps deploying while it adds none.
 */
export async function resourceLimitError(
  tx: DbOrTx,
  projectId: string,
  manifest: DeployManifest,
  limits: PlanLimits,
): Promise<string | null> {
  const limit = limits.resourcesPerProject;
  if (limit === 0) {
    return null;
  }
  const rows = await tx
    .select({ type: resources.type, name: resources.binding_name })
    .from(resources)
    .where(
      and(
        eq(resources.project_id, projectId),
        inArray(resources.type, [...LIMITED_RESOURCE_TYPES]),
      ),
    );
  const existing = new Set(rows.map((row) => `${row.type}:${row.name}`));
  const added = new Map<string, string>();
  for (const resource of createDeployResourcePlan(manifest).resources) {
    if (!isLimitedResource(resource)) {
      continue;
    }
    // Provisioning keys a queue's row by its queue name, not its binding.
    const key = `${resource.type}:${resource.type === 'queue' ? resource.resourceName : resource.bindingName}`;
    if (!existing.has(key)) {
      added.set(key, `${LIMITED_RESOURCE_LABELS[resource.type]} ${resource.bindingName}`);
    }
  }
  if (added.size === 0 || existing.size + added.size <= limit) {
    return null;
  }
  const adds = `This deployment adds ${resourceCount(added.size)} (${[...added.values()].join(', ')})`;
  return [
    `${existing.size === 0 ? adds : `${adds} to the ${existing.size} the project has`}, and your plan allows ${resourceCount(limit)} per project.`,
    "A project keeps its resources until it is deleted, so removing a binding doesn't free one.",
    'Ask a platform administrator for a plan with a higher limit.',
  ].join(' ');
}
