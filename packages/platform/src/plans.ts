import {
  DEFAULT_SANDBOX_MAX_INSTANCE_TYPE,
  isSandboxMaxInstanceType,
  SANDBOX_SIZE_NAMES,
} from '@void/deploy-core';
import type { SandboxMaxInstanceType } from '@void/deploy-core';
import type { PlatformRuntimeProtocol } from './installer.ts';
import type { PlatformCapabilities } from './manifest.ts';
import { isPrintableText, record, tableKeys } from './validate.ts';

/** Installation-defined plan IDs are stable even when a display name changes. */
export type PlanId = string;
export type BuiltinPlanId = 'free' | 'solo' | 'pro' | 'standard' | 'sponsored' | 'custom';

export type PlanLimits = Readonly<{
  /** Max requests per month (0 = unlimited) */
  requestsPerMonth: number;
  /** Max CPU milliseconds per request (0 = unlimited) */
  cpuMsPerRequest: number;
  /** Highest cpuMs a project may request via its deploy manifest (0 = no ceiling) */
  maxCpuMsPerRequest: number;
  /** Max sub-requests per invocation (0 = unlimited) */
  subRequestsPerInvocation: number;
  /** Max deploys per day (0 = unlimited) */
  deploysPerDay: number;
  /** Max AI neurons per month (0 = unlimited) */
  aiNeuronsPerMonth: number;
  /** Max retained deployment scripts (0 = unlimited) */
  retainedDeployments: number;
  /** Max container-runtime seconds per billing month (0 = unlimited) */
  sandboxRuntimeSecondsPerMonth: number;
  /** Max simultaneous live sandbox containers (0 = unlimited) */
  sandboxMaxConcurrentInstances: number;
  /** Max Sandbox snapshots a project keeps (0 = unlimited) */
  sandboxMaxSnapshots: number;
  /** Max total bytes of the Sandbox snapshots a project keeps (0 = unlimited) */
  sandboxMaxSnapshotBytes: number;
  /** Max provisioned Workflow definitions per project (0 = unlimited). */
  workflowsPerProject: number;
  /** Max recurring Workflow cron expressions across a project (0 = unlimited). */
  workflowSchedulesPerProject: number;
  /** Max unfinished Workflow instances admitted per project (0 = unlimited). */
  workflowMaxConcurrentInstances: number;
  /** Max Browser Run Quick Action seconds per billing month (0 = unlimited) */
  browserRuntimeSecondsPerMonth: number;
  /**
   * Max Browser Run Quick Actions per project in 10 seconds (0 = unlimited). The proxy
   * enforces it with fixed rate-limit bindings, so only `BROWSER_REQUEST_RATES` are valid.
   */
  browserRequestsPer10Seconds: number;
  /** Max Cloudflare Images transformations per billing month (0 = unlimited) */
  imageTransformationsPerMonth: number;
  /** Max simultaneous in-flight deploy builds (0 = unlimited) */
  concurrentBuilds: number;
  /** Max wall-clock minutes per build before timeout (0 = unlimited) */
  buildTimeoutMinutes: number;
  /** Max projects an account owns, not counting previews (0 = unlimited) */
  maxProjects: number;
  /** Max D1, KV, R2 and Queue resources a project provisions (0 = unlimited) */
  resourcesPerProject: number;
}>;

const PRO_LIMITS: PlanLimits = {
  requestsPerMonth: 100_000_000,
  cpuMsPerRequest: 50,
  maxCpuMsPerRequest: 30_000,
  subRequestsPerInvocation: 1000,
  deploysPerDay: 3000,
  aiNeuronsPerMonth: 500_000,
  retainedDeployments: 25,
  sandboxRuntimeSecondsPerMonth: 200 * 3600,
  sandboxMaxConcurrentInstances: 10,
  sandboxMaxSnapshots: 10,
  sandboxMaxSnapshotBytes: 20_000_000_000,
  workflowsPerProject: 32,
  workflowSchedulesPerProject: 10,
  workflowMaxConcurrentInstances: 100,
  browserRuntimeSecondsPerMonth: 20 * 3600,
  browserRequestsPer10Seconds: 300,
  imageTransformationsPerMonth: 50_000,
  concurrentBuilds: 3,
  buildTimeoutMinutes: 15,
  maxProjects: 0,
  resourcesPerProject: 0,
};

export const PLAN_LIMITS: Record<BuiltinPlanId, PlanLimits> = {
  free: {
    requestsPerMonth: 3_000_000,
    cpuMsPerRequest: 10,
    maxCpuMsPerRequest: 10,
    subRequestsPerInvocation: 50,
    deploysPerDay: 100,
    aiNeuronsPerMonth: 100_000,
    retainedDeployments: 1,
    // 0 = unlimited in PlanLimits convention, so 1 effectively disables sandbox for free users.
    sandboxRuntimeSecondsPerMonth: 1,
    sandboxMaxConcurrentInstances: 1,
    sandboxMaxSnapshots: 10,
    sandboxMaxSnapshotBytes: 20_000_000_000,
    workflowsPerProject: 3,
    workflowSchedulesPerProject: 1,
    workflowMaxConcurrentInstances: 5,
    browserRuntimeSecondsPerMonth: 3 * 3600,
    browserRequestsPer10Seconds: 1,
    imageTransformationsPerMonth: 1000,
    concurrentBuilds: 1,
    buildTimeoutMinutes: 10,
    maxProjects: 0,
    resourcesPerProject: 0,
  },
  solo: {
    requestsPerMonth: 10_000_000,
    cpuMsPerRequest: 30,
    maxCpuMsPerRequest: 30_000,
    subRequestsPerInvocation: 50,
    deploysPerDay: 500,
    aiNeuronsPerMonth: 300_000,
    retainedDeployments: 5,
    sandboxRuntimeSecondsPerMonth: 30 * 3600,
    sandboxMaxConcurrentInstances: 2,
    sandboxMaxSnapshots: 10,
    sandboxMaxSnapshotBytes: 20_000_000_000,
    workflowsPerProject: 12,
    workflowSchedulesPerProject: 3,
    workflowMaxConcurrentInstances: 25,
    browserRuntimeSecondsPerMonth: 10 * 3600,
    browserRequestsPer10Seconds: 300,
    imageTransformationsPerMonth: 10_000,
    concurrentBuilds: 2,
    buildTimeoutMinutes: 15,
    maxProjects: 0,
    resourcesPerProject: 0,
  },
  pro: PRO_LIMITS,
  /** The initial default for self-hosted installations: bounded like `pro`. */
  standard: { ...PRO_LIMITS, maxProjects: 20, resourcesPerProject: 20 },
  sponsored: {
    requestsPerMonth: 0,
    cpuMsPerRequest: 50,
    maxCpuMsPerRequest: 30_000,
    subRequestsPerInvocation: 1000,
    deploysPerDay: 0,
    aiNeuronsPerMonth: 0,
    retainedDeployments: 0,
    sandboxRuntimeSecondsPerMonth: 0,
    sandboxMaxConcurrentInstances: 0,
    sandboxMaxSnapshots: 0,
    sandboxMaxSnapshotBytes: 0,
    workflowsPerProject: 0,
    workflowSchedulesPerProject: 0,
    workflowMaxConcurrentInstances: 0,
    browserRuntimeSecondsPerMonth: 0,
    browserRequestsPer10Seconds: 300,
    imageTransformationsPerMonth: 0,
    concurrentBuilds: 6,
    buildTimeoutMinutes: 20,
    maxProjects: 0,
    resourcesPerProject: 0,
  },
  custom: {
    requestsPerMonth: 0,
    cpuMsPerRequest: 0,
    maxCpuMsPerRequest: 0,
    subRequestsPerInvocation: 0,
    deploysPerDay: 0,
    aiNeuronsPerMonth: 0,
    retainedDeployments: 0,
    sandboxRuntimeSecondsPerMonth: 0,
    sandboxMaxConcurrentInstances: 0,
    sandboxMaxSnapshots: 0,
    sandboxMaxSnapshotBytes: 0,
    workflowsPerProject: 0,
    workflowSchedulesPerProject: 0,
    workflowMaxConcurrentInstances: 0,
    browserRuntimeSecondsPerMonth: 0,
    browserRequestsPer10Seconds: 0,
    imageTransformationsPerMonth: 0,
    concurrentBuilds: 0,
    buildTimeoutMinutes: 0,
    maxProjects: 0,
    resourcesPerProject: 0,
  },
};

/** Build container for free plans: `standard-3` (2 vCPU / 8 GiB / 16 GB, `BuildManager`). */
export const BUILD_INSTANCE_FREE = 'standard-3';
/** Build container for paid plans: `standard-4` (4 vCPU / 12 GiB / 20 GB, `BuildManagerLarge`). */
export const BUILD_INSTANCE_LARGE = 'standard-4';

/** Container instance size used for a plan's deploy builds. */
export type BuildInstanceType = typeof BUILD_INSTANCE_FREE | typeof BUILD_INSTANCE_LARGE;

/** The admin dashboard sections that hold plan limits, in display order. */
export const PLAN_LIMIT_GROUPS = [
  'Requests',
  'Projects',
  'Deployments and builds',
  'Workflows',
  'Sandbox',
  'Browser Run',
  'Images',
] as const;
export type PlanLimitGroup = (typeof PLAN_LIMIT_GROUPS)[number];

/**
 * How operators see a plan limit. A limit with a `capability` belongs to an optional
 * platform feature: while that capability is off, operators can't change the limit and
 * saved catalogs leave it out, so a runtime from before the feature stays a rollback
 * target. `capabilityOff` tells an operator who tries to change it how to turn it on.
 *
 * A limit with a `runtimeProtocol` is unknown to runtimes without that protocol, and
 * those runtimes require exactly their own limit keys. A saved plan keeps the limit only
 * when it differs from the default reads fill in, and while one does, rollback to such a
 * runtime is refused.
 */
export type PlanLimitField = Readonly<
  { label: string; group: PlanLimitGroup; runtimeProtocol?: PlanLimitRuntimeProtocol } & (
    | { capability?: never }
    | { capability: PlanLimitCapability; capabilityOff: string }
  )
>;

/** Capabilities that gate a plan limit. */
export type PlanLimitCapability = Extract<keyof PlatformCapabilities, 'images'>;

/** Runtime protocols that introduced plan limits. */
export type PlanLimitRuntimeProtocol = Extract<
  PlatformRuntimeProtocol,
  'projectLimits' | 'sandboxSnapshotLimits'
>;

/** Every plan limit, in the order the CLI lists them and the admin dashboard groups them. */
export const PLAN_LIMIT_FIELDS: Readonly<Record<keyof PlanLimits, PlanLimitField>> = {
  requestsPerMonth: { label: 'Requests per billing month', group: 'Requests' },
  cpuMsPerRequest: { label: 'Default CPU per request (ms)', group: 'Requests' },
  maxCpuMsPerRequest: { label: 'Maximum app CPU per request (ms)', group: 'Requests' },
  subRequestsPerInvocation: { label: 'Subrequests per invocation', group: 'Requests' },
  deploysPerDay: { label: 'Deployments per day', group: 'Deployments and builds' },
  aiNeuronsPerMonth: { label: 'AI neurons per billing month', group: 'Requests' },
  retainedDeployments: { label: 'Retained Worker deployments', group: 'Deployments and builds' },
  sandboxRuntimeSecondsPerMonth: {
    label: 'Sandbox runtime per billing month (seconds)',
    group: 'Sandbox',
  },
  sandboxMaxConcurrentInstances: { label: 'Concurrent Sandbox instances', group: 'Sandbox' },
  sandboxMaxSnapshots: {
    label: 'Sandbox snapshots per project',
    group: 'Sandbox',
    runtimeProtocol: 'sandboxSnapshotLimits',
  },
  sandboxMaxSnapshotBytes: {
    label: 'Sandbox snapshot storage per project (bytes)',
    group: 'Sandbox',
    runtimeProtocol: 'sandboxSnapshotLimits',
  },
  workflowsPerProject: { label: 'Workflow definitions per project', group: 'Workflows' },
  workflowSchedulesPerProject: {
    label: 'Recurring Workflow schedules per project',
    group: 'Workflows',
  },
  workflowMaxConcurrentInstances: {
    label: 'Concurrent Workflow instances per project',
    group: 'Workflows',
  },
  browserRuntimeSecondsPerMonth: {
    label: 'Browser Run time per billing month (seconds)',
    group: 'Browser Run',
  },
  browserRequestsPer10Seconds: {
    label: 'Browser Run requests per app in 10 seconds',
    group: 'Browser Run',
  },
  imageTransformationsPerMonth: {
    label: 'Image transformations per billing month',
    group: 'Images',
    capability: 'images',
    capabilityOff:
      'Turn on Cloudflare Images with `void platform feature images on` before changing its plan limit.',
  },
  concurrentBuilds: { label: 'Concurrent builds', group: 'Deployments and builds' },
  buildTimeoutMinutes: { label: 'Build timeout (minutes)', group: 'Deployments and builds' },
  maxProjects: {
    label: 'Projects per account',
    group: 'Projects',
    runtimeProtocol: 'projectLimits',
  },
  resourcesPerProject: {
    label: 'D1, KV, R2 and Queue resources per project',
    group: 'Projects',
    runtimeProtocol: 'projectLimits',
  },
};

export type EditablePlanLimit = keyof PlanLimits;

/** Whether an untrusted key names a plan limit operators can set. */
function isEditablePlanLimit(key: string): key is EditablePlanLimit {
  return Object.hasOwn(PLAN_LIMIT_FIELDS, key);
}

export const PLAN_EDITABLE_LIMIT_KEYS: ReadonlyArray<EditablePlanLimit> =
  tableKeys(PLAN_LIMIT_FIELDS);
export type PlanLimitsPatch = Partial<Pick<PlanLimits, EditablePlanLimit>>;

/**
 * The limits operators can change, and saved catalogs keep, with these capabilities:
 * every limit except those whose capability is off.
 */
export function editablePlanLimitKeys(
  capabilities: Partial<PlatformCapabilities>,
): Array<EditablePlanLimit> {
  return PLAN_EDITABLE_LIMIT_KEYS.filter((key) => {
    const { capability } = PLAN_LIMIT_FIELDS[key];
    return !capability || capabilities[capability] === true;
  });
}

/** The plan limits that runtimes without one of these protocols don't know. */
export function planLimitsIntroducedBy(
  protocols: ReadonlyArray<PlatformRuntimeProtocol>,
): Array<EditablePlanLimit> {
  return PLAN_EDITABLE_LIMIT_KEYS.filter((key) => {
    const { runtimeProtocol } = PLAN_LIMIT_FIELDS[key];
    return runtimeProtocol !== undefined && protocols.includes(runtimeProtocol);
  });
}

/**
 * Browser Run Quick Action rates a plan or project can use: unlimited, Cloudflare's
 * Workers Free account rate (1 every 10 seconds) and its Workers Paid rate (30 per second).
 */
export const BROWSER_REQUEST_RATES = [0, 1, 300] as const;
export type BrowserRequestRate = (typeof BROWSER_REQUEST_RATES)[number];

export function isBrowserRequestRate(value: unknown): value is BrowserRequestRate {
  return (BROWSER_REQUEST_RATES as ReadonlyArray<unknown>).includes(value);
}

const BROWSER_REQUEST_RATE_ERROR = 'browserRequestsPer10Seconds must be 0 (unlimited), 1, or 300.';

export type PlatformPlanDefinition = Readonly<{
  id: PlanId;
  name: string;
  archived: boolean;
  limits: PlanLimits;
  buildInstanceType: BuildInstanceType;
  /** The largest Sandbox an account can start. */
  sandboxMaxInstanceType: SandboxMaxInstanceType;
  allowShortSlugs: boolean;
  /**
   * Marks the built-in `standard` plan. Catalogs saved before it existed may hold an
   * operator's own plan with that ID, which must keep reading the defaults it had, so
   * only a marked plan reads `standard`'s defaults for limits it doesn't contain.
   */
  builtin?: true;
}>;
export type PlatformPlanReconciliation = Readonly<{
  revision: number;
  planIds: ReadonlyArray<PlanId>;
  cursor: string | null;
  complete: boolean;
  error?: Readonly<{ accountId: string; message: string }>;
}>;
export type PlatformPlanCatalog = Readonly<{
  revision: number;
  defaultPlanId: PlanId;
  plans: ReadonlyArray<PlatformPlanDefinition>;
  reconciliation: PlatformPlanReconciliation | null;
}>;

export function createDefaultPlanCatalog(
  defaultPlanId: BuiltinPlanId = 'free',
): PlatformPlanCatalog {
  return {
    revision: 0,
    defaultPlanId,
    plans: Object.entries(PLAN_LIMITS).map(([id, limits]) => ({
      id,
      name: id,
      archived: false,
      limits: { ...limits },
      buildInstanceType: id === 'free' ? BUILD_INSTANCE_FREE : BUILD_INSTANCE_LARGE,
      sandboxMaxInstanceType: DEFAULT_SANDBOX_MAX_INSTANCE_TYPE,
      allowShortSlugs: id !== 'free',
      ...(id === 'standard' ? { builtin: true as const } : {}),
    })),
    reconciliation: null,
  };
}

export function parsePlatformPlanId(value: unknown): PlanId {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    throw new Error(
      'Plan IDs must start with a lowercase letter and contain at most 64 lowercase letters, digits, or hyphens.',
    );
  }
  return value;
}

export function parsePlanName(value: unknown): string {
  if (!isPrintableText(value, 80)) {
    throw new Error('Plan names must contain 1 to 80 printable characters.');
  }
  return value.trim();
}

export function parsePlanLimitsPatch(value: unknown): PlanLimitsPatch {
  const input = record(value, 'Plan limits');
  for (const [key, limit] of Object.entries(input)) {
    if (!isEditablePlanLimit(key)) {
      throw new Error('Unknown or unenforced plan limit: ' + key + '.');
    }
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
      throw new Error(key + ' must be a nonnegative safe integer; 0 means unlimited.');
    }
  }
  if (
    input.browserRequestsPer10Seconds !== undefined &&
    !isBrowserRequestRate(input.browserRequestsPer10Seconds)
  ) {
    throw new Error(BROWSER_REQUEST_RATE_ERROR);
  }
  if (typeof input.buildTimeoutMinutes === 'number' && input.buildTimeoutMinutes > 60) {
    throw new Error(
      'buildTimeoutMinutes must be between 0 and 60; builds have a 60-minute platform maximum.',
    );
  }
  return input;
}

function validatePlanLimitValues(limits: Record<string, unknown>): void {
  for (const [key, limit] of Object.entries(limits)) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
      throw new Error(key + ' must be a nonnegative safe integer.');
    }
  }
}

function validatePlanLimitBounds(limits: PlanLimits): void {
  if (!isBrowserRequestRate(limits.browserRequestsPer10Seconds)) {
    throw new Error(BROWSER_REQUEST_RATE_ERROR);
  }
  if (limits.buildTimeoutMinutes > 60) {
    throw new Error(
      'buildTimeoutMinutes must be between 0 and 60; builds have a 60-minute platform maximum.',
    );
  }
  if (
    limits.maxCpuMsPerRequest !== 0 &&
    (limits.cpuMsPerRequest === 0 || limits.cpuMsPerRequest > limits.maxCpuMsPerRequest)
  ) {
    throw new Error(
      'cpuMsPerRequest must not exceed maxCpuMsPerRequest; an unlimited default requires an unlimited ceiling.',
    );
  }
}

export function validatePlanLimits(limits: PlanLimits): void {
  validatePlanLimitValues(limits);
  validatePlanLimitBounds(limits);
}

/**
 * Limits introduced after an installation saved its catalog.
 */
const ADDED_PLAN_LIMITS = [
  'workflowsPerProject',
  'workflowSchedulesPerProject',
  'workflowMaxConcurrentInstances',
  'browserRuntimeSecondsPerMonth',
  'browserRequestsPer10Seconds',
  'imageTransformationsPerMonth',
  'maxProjects',
  'resourcesPerProject',
  'sandboxMaxSnapshots',
  'sandboxMaxSnapshotBytes',
] as const satisfies ReadonlyArray<keyof PlanLimits>;

/**
 * Storage limits that were shown but never enforced. Catalogs saved before their
 * removal still contain them, and runtimes from before it still require them.
 */
export const REMOVED_PLAN_LIMITS = ['d1StorageBytes', 'r2StorageBytes', 'kvStorageBytes'] as const;

/**
 * The values a saved plan reads for limits it doesn't contain. A built-in plan
 * gets its own defaults; any other plan gets the Free defaults, so an upgrade
 * never lifts a quota by treating a missing limit as unlimited. `standard` counts
 * as built-in only when marked (see `builtin`). The Browser Run request rate is
 * the exception: Free's one render every 10 seconds would throttle every app of a
 * copied plan, so such a plan gets the `pro` rate.
 */
export function missingPlanLimitDefaults(
  plan: Pick<PlatformPlanDefinition, 'id' | 'builtin'>,
): PlanLimits {
  const builtin =
    plan.id === 'standard' && !plan.builtin
      ? undefined
      : Object.entries(PLAN_LIMITS).find(([id]) => id === plan.id)?.[1];
  return (
    builtin ?? {
      ...PLAN_LIMITS.free,
      browserRequestsPer10Seconds: PLAN_LIMITS.pro.browserRequestsPer10Seconds,
    }
  );
}

/** Adds the limits introduced after an installation saved its catalog. */
function completePlanLimits(
  plan: Pick<PlatformPlanDefinition, 'id' | 'builtin'>,
  limits: Record<string, unknown>,
): Record<string, unknown> {
  const defaults = missingPlanLimitDefaults(plan);
  const missing = ADDED_PLAN_LIMITS.filter((key) => !Object.hasOwn(limits, key));
  return missing.length
    ? { ...limits, ...Object.fromEntries(missing.map((key) => [key, defaults[key]])) }
    : limits;
}

function assertCompletePlanLimits(limits: Record<string, unknown>): asserts limits is PlanLimits {
  const required = Object.keys(PLAN_LIMITS.free);
  const supplied = Object.keys(limits);
  if (supplied.length !== required.length || required.some((key) => !supplied.includes(key))) {
    throw new Error('Plan limits must contain all supported fields.');
  }
  validatePlanLimitValues(limits);
}

export function parseBuildInstanceType(value: unknown): BuildInstanceType {
  if (value !== BUILD_INSTANCE_FREE && value !== BUILD_INSTANCE_LARGE) {
    throw new Error('buildInstanceType must be standard-3 or standard-4.');
  }
  return value;
}

/** The values of `sandboxMaxInstanceType`, smallest first. */
export const SANDBOX_MAX_INSTANCE_TYPES: ReadonlyArray<SandboxMaxInstanceType> = [
  ...SANDBOX_SIZE_NAMES,
  'none',
];

export function parseSandboxMaxInstanceType(value: unknown): SandboxMaxInstanceType {
  if (!isSandboxMaxInstanceType(value)) {
    throw new Error(
      `sandboxMaxInstanceType must be one of: ${SANDBOX_MAX_INSTANCE_TYPES.join(', ')}.`,
    );
  }
  return value;
}

/** Strict saved-state validation: invalid configuration must not silently lift quotas. */
export function parsePlatformPlanCatalog(value: unknown): PlatformPlanCatalog {
  const input = record(value, 'Plan catalog');
  const revision = input.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('Invalid plan catalog revision.');
  }
  if (!Array.isArray(input.plans) || input.plans.length === 0 || input.plans.length > 100) {
    throw new Error('A plan catalog must contain between 1 and 100 plans.');
  }
  const ids = new Set<string>();
  const plans = input.plans.map((value) => {
    const plan = record(value, 'Plan');
    const id = parsePlatformPlanId(plan.id);
    if (ids.has(id)) {
      throw new Error('Duplicate plan ID: ' + id + '.');
    }
    ids.add(id);
    if (typeof plan.archived !== 'boolean') {
      throw new Error('archived must be a boolean.');
    }
    if (typeof plan.allowShortSlugs !== 'boolean') {
      throw new Error('allowShortSlugs must be a boolean.');
    }
    if (plan.builtin !== undefined && plan.builtin !== true) {
      throw new Error('builtin must be true when present.');
    }
    const builtin = plan.builtin === true ? { builtin: true as const } : {};
    const saved = record(plan.limits, 'Plan limits');
    const limits = completePlanLimits(
      { id, ...builtin },
      Object.fromEntries(
        Object.entries(saved).filter(
          ([key]) => !(REMOVED_PLAN_LIMITS as ReadonlyArray<string>).includes(key),
        ),
      ),
    );
    assertCompletePlanLimits(limits);
    validatePlanLimitBounds(limits);
    return {
      id,
      name: parsePlanName(plan.name),
      archived: plan.archived,
      limits,
      buildInstanceType: parseBuildInstanceType(plan.buildInstanceType),
      sandboxMaxInstanceType: parseSandboxMaxInstanceType(
        plan.sandboxMaxInstanceType ?? DEFAULT_SANDBOX_MAX_INSTANCE_TYPE,
      ),
      allowShortSlugs: plan.allowShortSlugs,
      ...builtin,
    };
  });
  const defaultPlanId = parsePlatformPlanId(input.defaultPlanId);
  if (!plans.some((plan) => plan.id === defaultPlanId && !plan.archived)) {
    throw new Error('The default plan must exist and be active.');
  }
  let reconciliation: PlatformPlanReconciliation | null = null;
  if (input.reconciliation !== null) {
    const operation = record(input.reconciliation, 'Plan reconciliation');
    if (
      operation.revision !== revision ||
      typeof operation.complete !== 'boolean' ||
      !(operation.cursor === null || typeof operation.cursor === 'string') ||
      !Array.isArray(operation.planIds) ||
      operation.planIds.length > 100
    ) {
      throw new Error('Invalid plan reconciliation state.');
    }
    const planIds = operation.planIds.map(parsePlatformPlanId);
    if (planIds.some((id) => !ids.has(id))) {
      throw new Error('A reconciliation plan is missing.');
    }
    let error: PlatformPlanReconciliation['error'];
    if (operation.error !== undefined) {
      const failure = record(operation.error, 'Plan reconciliation failure');
      if (
        typeof failure.accountId !== 'string' ||
        typeof failure.message !== 'string' ||
        failure.message.length > 1000
      ) {
        throw new Error('Invalid plan reconciliation failure.');
      }
      error = { accountId: failure.accountId, message: failure.message };
    }
    reconciliation = {
      revision,
      complete: operation.complete,
      cursor: operation.cursor,
      planIds,
      ...(error ? { error } : {}),
    };
  }
  return { revision, defaultPlanId, plans, reconciliation };
}
