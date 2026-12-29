import { canonicalJson } from '@void/deploy-core';
import type { ProjectZeroTrustRouting } from '@void/edge';
import { and, eq, gt } from 'drizzle-orm';
import type { Db, DbOrTx, DeploymentSubdomains } from '../db.ts';
import {
  getCommittedDeployment,
  getDeployment,
  getDomainsByProjectId,
  getProject,
  deploymentSubdomains,
  getProjectDomain,
  projectDomainOf,
  getRoutedDeployment,
  getUser,
} from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { resolvePlanLimits } from '../plans.ts';
import { computeDispatchLimits } from '../routing-limits.ts';
import {
  isDomainRouteKey,
  QUEUE_ROUTE_PREFIX,
  readQueueRoute,
  serializeQueueRoute,
} from '../routing-records.ts';
import type { RoutingEntry } from '../routing-records.ts';
import { domainRouteKey, subdomainRouteFields, projectRouteKey } from '../routing.ts';
import { domains } from '../schema.ts';
import { routingSuspensionReason } from '../suspension.ts';
import type {
  Deployment,
  DeployManifest,
  Domain,
  Project,
  ProjectZeroTrust,
  User,
} from '../types.ts';
import { ZeroTrustConfigurationError, readZeroTrustConfigurationStrict } from './configuration.ts';
import type { ManagedAccessApplication, ZeroTrustConfiguration } from './configuration.ts';
import { ZeroTrustUnavailableError } from './errors.ts';
import { lockZeroTrustConfiguration } from './lock.ts';
import {
  domainDestinations,
  getProjectZeroTrustState,
  MAX_ZERO_TRUST_CUSTOM_DOMAINS_PER_PROJECT,
  putProjectState,
} from './state.ts';

export const MAX_ROUTING_KEYS_PER_RUN = 300;

/** Routing writes left in one invocation. `exhausted` stops the batch before another project. */
export type RoutingBudget = { remaining: number; exhausted?: boolean };

export function requiredRoutingBudget(row: Pick<ProjectZeroTrust, 'desired_protected'>): number {
  // Protected routes are published in one pass: slug plus every capped custom domain.
  return row.desired_protected ? MAX_ZERO_TRUST_CUSTOM_DOMAINS_PER_PROJECT + 1 : 1;
}

export function routingProtection(
  configuration: ZeroTrustConfiguration,
  protectedApplication: ManagedAccessApplication | null,
): ProjectZeroTrustRouting {
  const { wildcardApplication } = configuration;
  if (!wildcardApplication) {
    throw new ZeroTrustUnavailableError('The platform Access application is unavailable.');
  }
  return {
    teamDomain: configuration.teamDomain,
    audiences: [
      ...wildcardApplication.destinations.map((hostname) => ({
        hostname,
        audience: wildcardApplication.audience,
      })),
      ...(protectedApplication
        ? protectedApplication.destinations.map((hostname) => ({
            hostname,
            audience: protectedApplication.audience,
          }))
        : []),
    ],
  };
}

function managedProtectedApplication(
  row: ProjectZeroTrust,
  destinations: ReadonlyArray<string>,
): ManagedAccessApplication | null {
  return row.protected_application_id &&
    row.protected_application_name &&
    row.protected_application_audience
    ? {
        id: row.protected_application_id,
        name: row.protected_application_name,
        audience: row.protected_application_audience,
        destinations,
      }
    : null;
}

/**
 * The names of `routing.subdomains`, which the project's own application protects. The shared
 * application's `*.<domain>` covers one level, so without an entry here dispatch refuses them.
 */
async function protectedSubdomainHostnames(
  db: Db,
  projectId: string,
  configuration: ZeroTrustConfiguration,
  next: DeploymentSubdomains | undefined,
): Promise<ReadonlyArray<string>> {
  const project = await getProject(db, projectId);
  if (!project) {
    return [];
  }
  const { enabled } = next ?? deploymentSubdomains(await getRoutedDeployment(db, project));
  return enabled
    ? (configuration.wildcardApplication?.destinations ?? []).flatMap((hostname) =>
        hostname.startsWith('*.') ? [`*.${project.slug}${hostname.slice(1)}`] : [],
      )
    : [];
}

export async function resolveProjectZeroTrustRouting(
  db: DbOrTx,
  projectId: string,
  /** The deployment a route switch is about to serve. Without it, the routed deployment is read. */
  next?: DeploymentSubdomains,
): Promise<ProjectZeroTrustRouting | null> {
  return readProjectZeroTrustRouting(db, projectId, false, next);
}

async function readProjectZeroTrustRouting(
  db: DbOrTx,
  projectId: string,
  allowReconcilingPublic: boolean,
  next: DeploymentSubdomains | undefined,
): Promise<ProjectZeroTrustRouting | null> {
  await lockZeroTrustConfiguration(db, 'shared');
  const [configuration, row] = await Promise.all([
    readZeroTrustConfigurationStrict(db),
    getProjectZeroTrustState(db, projectId),
  ]);
  if (!configuration) {
    return null;
  }
  if (!row) {
    if (
      configuration.enabled ||
      (configuration.operation !== null && configuration.operation.kind !== 'disable')
    ) {
      throw new ZeroTrustUnavailableError('Project Zero Trust is still being initialized.');
    }
    return null;
  }
  if (!row.desired_protected) {
    if (
      configuration.enabled &&
      configuration.operation?.kind !== 'disable' &&
      (!row.bypass_application_id || (!allowReconcilingPublic && row.status !== 'ready'))
    ) {
      throw new ZeroTrustUnavailableError('The project public exception is still reconciling.');
    }
    return null;
  }
  if (!configuration.enabled || !configuration.wildcardApplication) {
    throw new ZeroTrustUnavailableError('Project Zero Trust is still being initialized.');
  }
  if (!row.effective_protected) {
    throw new ZeroTrustUnavailableError('Project Zero Trust is still reconciling.');
  }
  if (!row.protected_application_id) {
    return routingProtection(configuration, null);
  }
  const protectedApplication = managedProtectedApplication(row, [
    ...(await getDomainsByProjectId(db as Db, projectId)).flatMap(domainDestinations),
    ...(await protectedSubdomainHostnames(db, projectId, configuration, next)),
  ]);
  return routingProtection(configuration, protectedApplication);
}

/** An empty audience set makes dispatch deny every request until reconciliation finishes. */
const DENY_ALL_ROUTING: ProjectZeroTrustRouting = { teamDomain: '', audiences: [] };

/**
 * Read current protection inside the caller's project-row transaction before
 * publishing KV. When protection is not settled:
 * - a desired or effectively protected project gets the deny-all marker;
 * - a public project with a durable bypass stays public;
 * - anything else is unknown. A writer that can retry later (`retryable`)
 *   gets the error; every other writer must publish now and gets deny-all.
 */
export async function resolveProjectZeroTrustRoutingForPublication(
  db: DbOrTx,
  projectId: string,
  options: Readonly<{ retryable?: boolean; next?: DeploymentSubdomains }> = {},
): Promise<ProjectZeroTrustRouting | null> {
  try {
    // A durable bypass makes PUBLIC intent safe even while paginated cleanup
    // is unfinished. Reintroducing a deny marker behind its routing cursor
    // would strand already-completed keys. Deploys retain the stricter gate.
    return await readProjectZeroTrustRouting(db, projectId, true, options.next);
  } catch (error) {
    if (
      !(error instanceof ZeroTrustUnavailableError) &&
      !(error instanceof ZeroTrustConfigurationError)
    ) {
      throw error;
    }
    const row = await getProjectZeroTrustState(db, projectId);
    if (row && (row.desired_protected || row.effective_protected)) {
      return DENY_ALL_ROUTING;
    }
    if (row?.bypass_application_id) {
      return null;
    }
    if (options.retryable) {
      throw error;
    }
    return DENY_ALL_ROUTING;
  }
}

/**
 * KV can still return the previous project's route for a reused slug or
 * hostname. That payload carries its own project's Worker and protection, so
 * applying this project's protection to it could strip the Access gate from
 * a still-live Worker. Callers retry once KV converges.
 */
export function assertRouteBelongsToProject(
  entry: Record<string, unknown>,
  projectId: string,
): void {
  if (entry.projectId !== undefined && entry.projectId !== projectId) {
    throw new ZeroTrustUnavailableError(
      'Live routing still belongs to another project. Retry once routing converges.',
    );
  }
}

export function withProjectZeroTrustRouting(
  raw: string,
  protection: ProjectZeroTrustRouting | null,
  projectId: string,
): string {
  const entry = JSON.parse(raw) as Record<string, unknown>;
  assertRouteBelongsToProject(entry, projectId);
  if (protection) {
    entry.zeroTrust = protection;
  } else {
    delete entry.zeroTrust;
  }
  return JSON.stringify(entry);
}

function routingMatchesDeployment(
  entry: Record<string, unknown>,
  projectSlug: string,
  deploymentId: string,
): boolean {
  const identifiers = [entry.version, entry.staticDeploymentId, entry.deploymentId];
  if (typeof entry.workerName === 'string' && entry.workerName.length > 0) {
    if (entry.workerName !== `user-${projectSlug}-${deploymentId}`) {
      return false;
    }
    identifiers.push(deploymentId);
  }
  // Canonical builders identify the target. Unknown legacy snapshots cannot
  // prove freshness after a committed deployment, and conflicting fields must
  // not be hidden by another field that happens to match.
  const knownIdentifiers = identifiers.filter(
    (identifier) => typeof identifier === 'string' && identifier.length > 0,
  );
  return (
    knownIdentifiers.length > 0 &&
    knownIdentifiers.every((identifier) => identifier === deploymentId)
  );
}

type RoutedProject = Pick<
  Project,
  'id' | 'slug' | 'preview_client_id' | 'user_id' | 'active_deployment_id'
>;

/**
 * The fields of a route that change without a deploy. `projectRouteRefresh` updates them, and
 * `resolveRoutingUndo` ignores them. All other fields belong to the deployment.
 */
export const REFRESHED_ROUTE_FIELDS = [
  'userId',
  'limits',
  'suspended',
  'subdomains',
  'projectDomain',
  'zeroTrust',
] as const satisfies ReadonlyArray<keyof RoutingEntry>;

/** The deployment that a project, domain or queue route sends requests to. */
function routeDeploymentId(entry: Record<string, unknown>, projectSlug: string): string | null {
  const id = entry.version ?? entry.staticDeploymentId ?? entry.deploymentId;
  if (typeof id === 'string') {
    return id;
  }
  const worker = `user-${projectSlug}-`;
  return typeof entry.workerName === 'string' && entry.workerName.startsWith(worker)
    ? entry.workerName.slice(worker.length)
    : null;
}

/**
 * Returns the function that gives a route of the project the current `REFRESHED_ROUTE_FIELDS` from
 * PostgreSQL. Limits and subdomains also depend on the deployment. While the project switches to
 * another one, its active deployment isn't always the one that the route is for, so they are read
 * from the deployment that the route names. The caller holds the project lock, and can pass what it
 * read under that lock.
 */
export async function projectRouteRefresh(
  db: Db,
  project: RoutedProject,
  protection: ProjectZeroTrustRouting | null,
  read: Readonly<{
    owner?: User;
    domains?: ReadonlyArray<Domain>;
    deployment?: Deployment | null;
  }> = {},
): Promise<(key: string, raw: string) => Promise<string>> {
  const owner = read.owner ?? (await getUser(db, project.user_id));
  if (!owner) {
    throw new ZeroTrustUnavailableError('Project owner is unavailable.');
  }
  const planLimits = await resolvePlanLimits(db, owner.plan);
  const projectDomain = read.domains
    ? projectDomainOf(read.domains)
    : await getProjectDomain(db, project.id);
  const suspended = routingSuspensionReason(owner.suspended_reason);
  const known = new Map<string | null, Deployment | null>(
    read.deployment ? [[read.deployment.id, read.deployment]] : [],
  );
  const deploymentOf = async (entry: Record<string, unknown>): Promise<Deployment | null> => {
    const id = routeDeploymentId(entry, project.slug);
    if (!known.has(id)) {
      known.set(
        id,
        id === null
          ? // Only old versions wrote routes without one, so it isn't the deployment that goes live.
            await getCommittedDeployment(db, project)
          : await getDeployment(db, id),
      );
    }
    return known.get(id) ?? null;
  };
  const limitsOf = (deployment: Deployment | null) =>
    computeDispatchLimits(
      planLimits,
      deployment?.manifest ? (JSON.parse(deployment.manifest) as DeployManifest).limits : undefined,
    );
  return async (key, raw) => {
    if (key.startsWith(QUEUE_ROUTE_PREFIX)) {
      const route = readQueueRoute(raw);
      return route
        ? serializeQueueRoute({ ...route, limits: limitsOf(await deploymentOf(route)) })
        : raw;
    }
    if (key !== projectRouteKey(project) && !isDomainRouteKey(key)) {
      return raw;
    }
    const entry = JSON.parse(raw) as Record<string, unknown>;
    assertRouteBelongsToProject(entry, project.id);
    const deployment = await deploymentOf(entry);
    const limits = 'workerName' in entry ? limitsOf(deployment) : null;
    for (const field of REFRESHED_ROUTE_FIELDS) {
      delete entry[field];
    }
    return JSON.stringify({
      ...entry,
      userId: owner.id,
      ...(limits ? { limits } : {}),
      ...(suspended ? { suspended } : {}),
      ...subdomainRouteFields(deploymentSubdomains(deployment), projectDomain),
      ...(protection ? { zeroTrust: protection } : {}),
    });
  };
}

/** Workers KV can return an old route, or none, for up to a minute after it changed. */
function outdatedRouteError(key: string): ZeroTrustUnavailableError {
  return new ZeroTrustUnavailableError(
    `Cloudflare doesn't return the current routing of ${key.replace(/^domain:/, '')} yet. Try again in a minute.`,
  );
}

export async function publishProjectZeroTrustRoutingLocked(
  env: Pick<ApiEnv['Bindings'], 'ROUTING'>,
  db: Db,
  project: RoutedProject,
  protection: ProjectZeroTrustRouting | null,
  budget = { remaining: MAX_ROUTING_KEYS_PER_RUN },
): Promise<boolean> {
  const row = await getProjectZeroTrustState(db, project.id);
  // Protected destinations are capped separately. Clearing public routing has
  // no domain cap and checkpoints progress while holding the project lock.
  const cursor = protection ? null : (row?.routing_cursor ?? null);
  const next = await publishProjectRoutesLocked(env, db, project, protection, { budget, cursor });
  await putProjectState(db, project.id, {
    routing_cursor: next,
    ...(next === null ? {} : { status: 'reconciling' as const }),
  });
  return next === null;
}

/**
 * Rewrite what can change after deployment on every route of a project. Returns null once all are
 * written, or the cursor to go on from. The caller holds the project lock.
 */
export async function publishProjectRoutesLocked(
  env: Pick<ApiEnv['Bindings'], 'ROUTING'>,
  db: Db,
  project: RoutedProject,
  protection: ProjectZeroTrustRouting | null,
  options: Readonly<{
    budget: { remaining: number };
    cursor: string | null;
    /** Publish only the project's own route and that of this domain. */
    hostname?: string;
    /** Gets every route in place of Workers KV. */
    write?: (published: string, current: string | null) => void;
  }>,
): Promise<string | null> {
  const { budget, cursor } = options;
  // Cutover publishes before committing the project pointer. Read its target
  // once under the project lock so metadata changes can accompany that route,
  // but cannot republish a stale previous deployment from KV.
  const deployment = await getRoutedDeployment(db, project);
  const expectedDeploymentId = deployment?.id ?? project.active_deployment_id;
  const refresh = await projectRouteRefresh(db, project, protection, { deployment });
  const domainBudget = Math.max(0, budget.remaining - (cursor === null ? 1 : 0));
  const projectDomains = await db
    .select({ hostname: domains.hostname, status: domains.status, setup: domains.zone_setup })
    .from(domains)
    .where(
      and(
        eq(domains.project_id, project.id),
        cursor === null ? undefined : gt(domains.hostname, cursor),
        options.hostname === undefined ? undefined : eq(domains.hostname, options.hostname),
      ),
    )
    .orderBy(domains.hostname)
    .limit(domainBudget + 1);
  const page = projectDomains.slice(0, domainBudget);
  const keys = [
    ...(cursor === null
      ? [
          {
            key: projectRouteKey(project),
            expected: !!expectedDeploymentId,
            pending: false,
            isProjectDomain: false,
          },
        ]
      : []),
    ...page.map((domain) => ({
      key: domainRouteKey(domain.hostname),
      // A project domain is active before the first deployment, which writes the route.
      expected: domain.status === 'active' && (!domain.setup || !!expectedDeploymentId),
      pending: domain.status === 'pending',
      isProjectDomain: domain.setup !== null,
    })),
  ];
  let projectRoute: string | null = null;
  for (const { key, expected, pending, isProjectDomain } of keys) {
    budget.remaining -= 1;
    const current = await env.ROUTING.get(key);
    const raw =
      current ??
      // Nothing else copies the project's route to a project domain.
      (isProjectDomain
        ? (projectRoute ?? (await env.ROUTING.get(projectRouteKey(project))))
        : null);
    if (!raw) {
      // KV can return a cached miss even after a route was published. Keep its
      // cleanup checkpoint retryable instead of permanently skipping live keys.
      if (expected) {
        throw outdatedRouteError(key);
      }
      continue;
    }
    const entry = JSON.parse(raw) as Record<string, unknown>;
    if (entry.projectId !== undefined && entry.projectId !== project.id) {
      // A reused slug or hostname may still return the previous project's KV
      // value, even when this project has never deployed. Never republish or
      // delete another project's route based on that stale read.
      throw outdatedRouteError(key);
    }
    if (
      expectedDeploymentId &&
      !routingMatchesDeployment(entry, project.slug, expectedDeploymentId)
    ) {
      if (pending) {
        // Activation may have crashed before marking this domain active. Drop
        // obsolete residue so its next activation can publish the current slug
        // without getting stuck on reconciliation of the old deployment.
        await env.ROUTING.delete(key);
        continue;
      }
      throw outdatedRouteError(key);
    }
    // A fresh project lock does not make a cached KV snapshot fresh, so every
    // mutable field is rewritten from PostgreSQL.
    const published = await refresh(key, raw);
    if (options.write) {
      options.write(published, current);
    } else {
      await env.ROUTING.put(key, published);
    }
    if (key === projectRouteKey(project)) {
      projectRoute = published;
    }
  }
  return projectDomains.length <= domainBudget ? null : (page.at(-1)?.hostname ?? cursor ?? '');
}

/** Whether the routes already have what `publishProjectRoutesLocked` would write. */
export async function projectRoutesAreCurrent(
  env: Pick<ApiEnv['Bindings'], 'ROUTING'>,
  db: Db,
  project: RoutedProject,
  protection: ProjectZeroTrustRouting | null,
  { hostname }: Readonly<{ hostname?: string }> = {},
): Promise<boolean> {
  let current = true;
  await publishProjectRoutesLocked(env, db, project, protection, {
    budget: { remaining: Number.MAX_SAFE_INTEGER - 1 },
    cursor: null,
    hostname,
    write(published, existing) {
      current &&=
        existing !== null &&
        canonicalJson(JSON.parse(existing)) === canonicalJson(JSON.parse(published));
    },
  });
  return current;
}
