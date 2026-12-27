import { retry } from '@void/deploy-core/async';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { CUSTOM_HOSTNAME_SHAPE } from './custom-domain-verification.ts';
import {
  createOwnDomain,
  deleteDomain,
  enqueueProjectCleanupJobs,
  getActiveDeployment,
  getDeployment,
  getDomainByHostname,
  getDomainsByProjectId,
  getProject,
  getProjectBySlug,
  mayServeSubdomains,
  routedDeploymentManifest,
} from './db.ts';
import type { Db, DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import {
  createProjectDomainTraffic,
  deleteProjectDomainTraffic,
  findProjectDomainZone,
  inspectProjectDomainTraffic,
  projectDomainCleanupJob,
  ProjectDomainPermissionError,
} from './project-domain-traffic.ts';
import type {
  DeletedProjectDomainTraffic,
  ProjectDomainConflict,
  ProjectDomainPermission,
  ProjectDomainTraffic,
  ProjectDomainZone,
} from './project-domain-traffic.ts';
import { domainRouteKey } from './routing.ts';
import { deployments, domains, projectCleanupJobs, projects, projectZeroTrust } from './schema.ts';
import type { ProjectDomainSetup } from './schema.ts';
import type { DeployManifest, Domain, Project } from './types.ts';
import { readZeroTrustConfigurationStrict } from './zero-trust/configuration.ts';
import { ZeroTrustUnavailableError } from './zero-trust/errors.ts';
import { lockZeroTrustConfiguration } from './zero-trust/lock.ts';
import { reconcileProjectZeroTrustDomains } from './zero-trust/project.ts';
import {
  publishProjectRoutesLocked,
  resolveProjectZeroTrustRouting,
  resolveProjectZeroTrustRoutingForPublication,
} from './zero-trust/routing.ts';
import {
  getProjectZeroTrustState,
  platformServiceHostnames,
  projectCustomDomainLimit,
} from './zero-trust/state.ts';

export type ProjectDomainRefusalCode =
  | 'deployment_in_progress'
  | 'domain_has_records'
  | 'domain_in_use'
  | 'domain_limit_reached'
  | 'domain_not_found'
  | 'invalid_domain'
  | 'not_a_project_domain'
  | 'permission_missing'
  | 'private_preview'
  | 'project_deleting'
  | 'project_has_domain'
  | 'project_not_found'
  | 'zone_not_found';

/** Why a project can't get or lose a domain of its own now. The message says what to do. */
export class ProjectDomainRefusal extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: ProjectDomainRefusalCode,
    message: string,
    readonly details?: Readonly<{
      permissions?: ReadonlyArray<ProjectDomainPermission>;
      conflicts?: ReadonlyArray<ProjectDomainConflict>;
    }>,
  ) {
    super(message);
    this.name = 'ProjectDomainRefusal';
  }
}

/** Two projects must not take names above or below each other at the same time. */
export async function lockDomainNames(db: DbOrTx): Promise<void> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('void:platform:domain-names', 0))`,
  );
}

/** The project's own domain, of any project, that `hostname` is below. */
export async function getOwnDomainAbove(db: Db, hostname: string): Promise<Domain | null> {
  const [row] = await db
    .select()
    .from(domains)
    .where(
      and(
        isNotNull(domains.zone_id),
        sql`starts_with(reverse(${hostname}), reverse('.' || ${domains.hostname}))`,
      ),
    )
    .limit(1);
  return row ?? null;
}

function overlaps(first: string, second: string): boolean {
  return first === second || first.endsWith(`.${second}`) || second.endsWith(`.${first}`);
}

/** The platform's own routes and records must never be taken for a project's. */
function refusePlatformDomain(env: ApiEnv['Bindings'], hostname: string): void {
  const application = readPlatformApplication(env);
  const platform = [
    application.baseDomain,
    application.zoneName,
    env.EMAIL_SENDER_DOMAIN,
    ...platformServiceHostnames(env),
  ].find((address) => address && overlaps(address.toLowerCase(), hostname));
  if (platform) {
    throw new ProjectDomainRefusal(
      409,
      'domain_in_use',
      `This Void platform uses ${platform} itself, so ${hostname} can't belong to one project. Use another domain.`,
    );
  }
}

async function requireSettledProject(db: Db, project: Project): Promise<void> {
  // A running switch publishes and restores whole routes, so a change below it would be undone. A
  // deploy that is still building passed the check for the names this project had then.
  if (await getActiveDeployment(db, project.id)) {
    throw new ProjectDomainRefusal(
      409,
      'deployment_in_progress',
      `A deployment or rollback of ${project.slug} is running. Try again when it's done.`,
    );
  }
}

/** A project that is only behind can go on: its reconciliation is part of adding the domain. */
async function requireStableZeroTrust(db: Db, projectId: string): Promise<void> {
  await lockZeroTrustConfiguration(db, 'shared');
  const configuration = await readZeroTrustConfigurationStrict(db);
  if (!configuration) {
    return;
  }
  const { enabled, operation } = configuration;
  if (
    (operation && (operation.kind === 'disable' || !enabled)) ||
    (enabled && !(await getProjectZeroTrustState(db, projectId)))
  ) {
    throw new ZeroTrustUnavailableError(
      'Zero Trust is changing for the whole platform. Try again when `void platform zero-trust status` says it is ready.',
    );
  }
}

async function requireAvailableDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
  hostname: string,
): Promise<Domain | null> {
  const existing = await getDomainByHostname(db, hostname);
  if (existing?.zone_id && existing.project_id === project.id) {
    return existing;
  }
  if (existing) {
    const owner = await getProject(db, existing.project_id);
    throw new ProjectDomainRefusal(
      409,
      'domain_in_use',
      `${hostname} belongs to the project ${owner?.slug ?? existing.project_id}. Take it away first: ${existing.zone_id ? `void platform domain remove ${hostname}` : `void domain delete ${hostname} --project ${owner?.slug ?? existing.project_id}`}`,
    );
  }
  refusePlatformDomain(env, hostname);
  const rows = await getDomainsByProjectId(db, project.id);
  const own = rows.find((domain) => domain.zone_id);
  if (own) {
    throw new ProjectDomainRefusal(
      409,
      'project_has_domain',
      `${project.slug} already has ${own.hostname}. Take it away first: void platform domain remove ${own.hostname}`,
    );
  }
  const [nested] = await db
    .select({ hostname: domains.hostname, slug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.project_id))
    .where(
      or(
        sql`starts_with(reverse(${domains.hostname}), reverse(${`.${hostname}`}))`,
        sql`starts_with(reverse(${hostname}), reverse('.' || ${domains.hostname}))`,
      ),
    )
    .limit(1);
  if (nested) {
    throw new ProjectDomainRefusal(
      409,
      'domain_in_use',
      `${hostname} overlaps ${nested.hostname}, a domain of the project ${nested.slug}. Remove that one first, or use another domain.`,
    );
  }
  if ((await getProjectZeroTrustState(db, project.id))?.desired_protected) {
    const limit = projectCustomDomainLimit({
      protectedSubdomains: await mayServeSubdomains(db, project),
      ownDomain: true,
    });
    if (rows.length >= limit) {
      throw new ProjectDomainRefusal(
        409,
        'domain_limit_reached',
        `A protected project with a domain of its own can have at most ${limit} domains, and ${project.slug} has ${rows.length} already. Remove one first.`,
      );
    }
  }
  return null;
}

/** Until Access and every route match the domain's row, the hourly repair owns the project. */
async function markDomainsChanged(db: DbOrTx, projectId: string): Promise<void> {
  await db
    .update(projectZeroTrust)
    .set({ status: 'reconciling', updated_at: sql`now()` })
    .where(and(eq(projectZeroTrust.project_id, projectId), eq(projectZeroTrust.status, 'ready')));
}

/** All routes in one go: a change here has to be complete before the next step. */
const everyRoute = () => ({ budget: { remaining: Number.MAX_SAFE_INTEGER - 1 }, cursor: null });

async function settleAccess(env: ApiEnv['Bindings'], db: Db, projectId: string): Promise<void> {
  // Workers KV takes one write a second per key, and the caller may have just written these routes.
  await retry(() => reconcileProjectZeroTrustDomains(env, db, projectId), {
    delays: [1100],
    retryOn: () => true,
  });
}

/** Make Access and the routes match the project's domains, in that order. */
async function settleProjectDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<void> {
  await settleAccess(env, db, projectId);
  if ((await readZeroTrustConfigurationStrict(db))?.enabled) {
    return;
  }
  await retry(
    () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const project = await getProject(tx, projectId);
        if (project && project.status !== 'deleting') {
          await publishProjectRoutesLocked(
            env,
            tx,
            project,
            await resolveProjectZeroTrustRouting(tx, projectId),
            everyRoute(),
          );
        }
      }),
    { delays: [1100], retryOn: () => true },
  );
}

export type ProjectDomainPlan = Readonly<{
  project: Readonly<{ id: string; slug: string; protected: boolean }>;
  hostname: string;
  /** The names that forward to the domain, or null on a platform without a domain. */
  forwards: string | null;
  /** The live deployment has `routing.subdomains`, so the names answer right away. */
  names: boolean;
  /** The DNS records and Workers routes that don't exist yet. */
  creates: ReadonlyArray<ProjectDomainTraffic>;
}>;

async function describeProject(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<Pick<ProjectDomainPlan, 'project' | 'forwards' | 'names'>> {
  return {
    project: {
      id: project.id,
      slug: project.slug,
      protected: (await getProjectZeroTrustState(db, project.id))?.desired_protected ?? false,
    },
    forwards: platformProjectSubdomains(project, readPlatformApplication(env)),
    names: (await routedDeploymentManifest(db, project))?.subdomains === true,
  };
}

/** The zone, or a refusal that says how to make it one the platform can use. */
async function requireZone(env: ApiEnv['Bindings'], hostname: string): Promise<ProjectDomainZone> {
  const zone = await findProjectDomainZone(env, hostname);
  if (!zone) {
    throw new ProjectDomainRefusal(
      409,
      'zone_not_found',
      `No active domain ${hostname} in this platform's Cloudflare account, or the platform's runtime token can't read it. Add the domain to the account, then give the token Zone Read, DNS Edit and Workers Routes Write on it.`,
      { permissions: ['Zone Read', 'DNS Edit', 'Workers Routes Write'] },
    );
  }
  return zone;
}

function permissionRefusal(error: unknown): Error {
  return error instanceof ProjectDomainPermissionError
    ? new ProjectDomainRefusal(409, 'permission_missing', error.message, {
        permissions: error.permissions,
      })
    : (error as Error);
}

/**
 * Give a whole zone of the platform's account to one project, or with `dryRun` say what that would
 * do. This only saves it. `continueProjectDomain` does the work, one step for each call.
 */
export async function addProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  input: Readonly<{ project: string; hostname: string; dryRun: boolean }>,
): Promise<ProjectDomainPlan> {
  const { hostname } = input;
  if (!CUSTOM_HOSTNAME_SHAPE.test(hostname)) {
    throw new ProjectDomainRefusal(
      400,
      'invalid_domain',
      'Enter a whole domain, such as example-previews.dev.',
    );
  }
  const found =
    (await getProjectBySlug(db, input.project)) ?? (await getProject(db, input.project));
  if (!found) {
    throw new ProjectDomainRefusal(
      404,
      'project_not_found',
      `This Void platform has no project ${input.project}.`,
    );
  }
  // What this platform knows comes first: it needs no Cloudflare request.
  await requireAvailableDomain(env, db, found, hostname);
  const zone = await requireZone(env, hostname);
  const { creates, conflicts } = await inspectProjectDomainTraffic(env, zone).catch(
    (error: unknown) => {
      throw permissionRefusal(error);
    },
  );
  if (conflicts.length > 0) {
    throw new ProjectDomainRefusal(
      409,
      'domain_has_records',
      `${hostname} is in use. This project would answer in place of what is there. Remove it, or use another domain.`,
      { conflicts },
    );
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${found.id} FOR UPDATE`);
    const project = await getProject(tx, found.id);
    if (!project || project.status === 'deleting') {
      throw new ProjectDomainRefusal(409, 'project_deleting', `${found.slug} is being deleted.`);
    }
    if (project.preview_client_id) {
      throw new ProjectDomainRefusal(
        409,
        'private_preview',
        "A private preview can't have a domain of its own. Publish the app to a project of its own.",
      );
    }
    await requireStableZeroTrust(tx, project.id);
    await lockDomainNames(tx);
    await requireSettledProject(tx, project);
    const existing = await requireAvailableDomain(env, tx, project, hostname);
    if (!input.dryRun) {
      if (existing) {
        await saveSetup(tx, existing.id, { step: 'access', error: null });
      } else {
        await createOwnDomain(tx, project.id, hostname, zone.id);
        // A project that had this domain before may have left its DNS to the cleanup.
        await tx
          .delete(projectCleanupJobs)
          .where(
            and(
              eq(projectCleanupJobs.kind, 'project-domain'),
              sql`${projectCleanupJobs.payload}->>'hostname' = ${hostname}`,
            ),
          );
      }
      await markDomainsChanged(tx, project.id);
    }
    return { ...(await describeProject(env, tx, project)), hostname, creates };
  });
}

/** With `from`, only when no other run has gone past that step meanwhile. */
async function saveSetup(
  db: DbOrTx,
  domainId: string,
  setup: ProjectDomainSetup,
  from?: ProjectDomainSetup['step'],
): Promise<void> {
  await db
    .update(domains)
    .set({ zone_setup: setup })
    .where(
      and(
        eq(domains.id, domainId),
        from === undefined ? undefined : sql`${domains.zone_setup}->>'step' = ${from}`,
      ),
    );
}

/**
 * Do the next step of a saved domain: Access and the project's routes, then DNS and the Workers
 * routes. Nothing reaches the domain before Access and the routes agree. A failure is saved with the
 * domain, and the hourly job tries that step again.
 */
export async function continueProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
): Promise<ProjectDomainSetup> {
  const domain = await getDomainByHostname(db, hostname);
  if (!domain?.zone_id || !domain.zone_setup) {
    throw new ProjectDomainRefusal(
      404,
      'domain_not_found',
      `No project has ${hostname} as a domain of its own.`,
    );
  }
  const { step } = domain.zone_setup;
  if (step === 'done') {
    return domain.zone_setup;
  }
  try {
    if (step === 'access') {
      await settleProjectDomains(env, db, domain.project_id);
    } else {
      await createProjectDomainTraffic(env, { id: domain.zone_id, name: hostname });
    }
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error))
      .replaceAll(env.CF_API_TOKEN, '[redacted]')
      .slice(0, 500);
    await saveSetup(db, domain.id, { step, error: message }, step);
    throw permissionRefusal(error);
  }
  const next: ProjectDomainSetup = { step: step === 'access' ? 'dns' : 'done', error: null };
  await saveSetup(db, domain.id, next, step);
  return next;
}

/** Finish domains whose setup stopped, because the page was closed or a step failed. */
export async function continueUnfinishedProjectDomains(
  env: ApiEnv['Bindings'],
  db: Db,
): Promise<void> {
  const unfinished = await db
    .select({ hostname: domains.hostname })
    .from(domains)
    .where(and(isNotNull(domains.zone_id), sql`${domains.zone_setup}->>'step' <> 'done'`))
    .orderBy(domains.created_at)
    .limit(20);
  for (const { hostname } of unfinished) {
    try {
      let setup = await continueProjectDomain(env, db, hostname);
      if (setup.step !== 'done') {
        setup = await continueProjectDomain(env, db, hostname);
      }
    } catch (error) {
      console.warn('[project-domain] setup is still unfinished', { hostname, error });
    }
  }
}

export type ProjectDomainRemoval = Readonly<{
  hostname: string;
  /** The project that had it. Null when none does, for example after it was deleted. */
  removedFrom: ProjectDomainPlan['project'] | null;
  /** The names below its platform address. They stay closed until a deploy asks for them. */
  forwards: string | null;
  /** What was deleted at Cloudflare. Null when that failed and the cleanup job has it. */
  deleted: DeletedProjectDomainTraffic | null;
  /** What this call couldn't finish. The platform tries it again by itself. */
  unfinished: ReadonlyArray<string>;
}>;

/** Whose domain it is and which names stop forwarding, without a change. */
export async function planProjectDomainRemoval(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
): Promise<Pick<ProjectDomainRemoval, 'removedFrom' | 'forwards'>> {
  refusePlatformDomain(env, hostname);
  const domain = await getDomainByHostname(db, hostname);
  const project = domain?.zone_id ? await getProject(db, domain.project_id) : null;
  if (!project) {
    return { removedFrom: null, forwards: null };
  }
  const described = await describeProject(env, db, project);
  return { removedFrom: described.project, forwards: described.forwards };
}

/**
 * Take a domain away from the project that has it, or finish that after the project is gone. It
 * closes first: the domain's route, then the names below the project's platform address, then
 * Access. The Workers routes and DNS records go last.
 *
 * The live deployment loses `routing.subdomains` with the domain. Those names forwarded, and
 * nothing has checked their certificate since. Now every reader of the manifest agrees that they are
 * off, and the next deploy or rollback that asks for them checks it.
 */
export async function removeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
): Promise<ProjectDomainRemoval> {
  refusePlatformDomain(env, hostname);
  const domain = await getDomainByHostname(db, hostname);
  const closed = domain ? await closeProjectDomain(env, db, domain) : null;
  const unfinished: Array<string> = [];
  if (closed) {
    await settleAccess(env, db, closed.project.id).catch((error: unknown) => {
      // The project is marked, so the hourly Zero Trust repair finishes it.
      console.error('[project-domain] Access still lists a removed domain', { hostname, error });
      unfinished.push(`Access: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  let deleted: DeletedProjectDomainTraffic | null = null;
  try {
    const zone = domain?.zone_id
      ? { id: domain.zone_id, name: hostname }
      : await requireZone(env, hostname);
    deleted = await deleteProjectDomainTraffic(env, zone);
    if (domain) {
      await db
        .delete(projectCleanupJobs)
        .where(eq(projectCleanupJobs.target, projectDomainCleanupJob(domain).target));
    }
  } catch (error) {
    if (!closed) {
      throw permissionRefusal(error);
    }
    unfinished.push(`DNS and routes: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    hostname,
    removedFrom: closed?.project ?? null,
    forwards: closed?.forwards ?? null,
    deleted,
    unfinished,
  };
}

async function closeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  { project_id: projectId, hostname }: Domain,
): Promise<Pick<ProjectDomainPlan, 'project' | 'forwards'> | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    const domain = await getDomainByHostname(tx, hostname);
    if (!project || domain?.project_id !== projectId) {
      return null;
    }
    if (!domain.zone_id) {
      throw new ProjectDomainRefusal(
        409,
        'not_a_project_domain',
        `${hostname} is a custom domain of ${project.slug}. Remove it with: void domain delete ${hostname} --project ${project.slug}`,
      );
    }
    await lockZeroTrustConfiguration(tx, 'shared');
    await requireSettledProject(tx, project);
    const live = project.active_deployment_id
      ? await getDeployment(tx, project.active_deployment_id)
      : null;
    const manifest = live?.manifest ? (JSON.parse(live.manifest) as DeployManifest) : null;
    if (live && manifest?.subdomains) {
      const { subdomains: _closed, ...rest } = manifest;
      await tx
        .update(deployments)
        .set({ manifest: JSON.stringify(rest) })
        .where(eq(deployments.id, live.id));
    }
    await deleteDomain(tx, domain.id);
    await markDomainsChanged(tx, projectId);
    await enqueueProjectCleanupJobs(tx, [projectDomainCleanupJob(domain)]);
    const described = await describeProject(env, tx, project);
    await env.ROUTING.delete(domainRouteKey(hostname));
    await publishProjectRoutesLocked(
      env,
      tx,
      project,
      await resolveProjectZeroTrustRoutingForPublication(tx, projectId),
      everyRoute(),
    );
    return described;
  });
}

export type ProjectDomainStatus = Readonly<{
  hostname: string;
  setup: ProjectDomainSetup;
  forwards: string | null;
  /** The live deployment has `routing.subdomains`, so the names answer. */
  names: boolean;
}>;

/** The project's own domain and how far its setup is, or null. It asks Cloudflare nothing. */
export async function projectDomainStatus(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<ProjectDomainStatus | null> {
  const domain = (await getDomainsByProjectId(db, project.id)).find(({ zone_id }) => zone_id);
  if (!domain?.zone_setup) {
    return null;
  }
  const { forwards, names } = await describeProject(env, db, project);
  return { hostname: domain.hostname, setup: domain.zone_setup, forwards, names };
}
