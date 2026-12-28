import { retry } from '@void/deploy-core/async';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import type { ProjectDomainAnswer } from '@void/platform';
import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { CUSTOM_HOSTNAME_SHAPE } from './custom-domain-verification.ts';
import {
  createOwnDomain,
  deleteDomain,
  enqueueProjectCleanupJobs,
  getActiveDeployment,
  getDeployment,
  getDomain,
  getDomainByHostname,
  getDomainsByProjectId,
  getProject,
  getProjectBySlug,
  mayServeSubdomains,
  routedDeploymentManifest,
} from './db.ts';
import type { Db, DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { installationAdminActor, recordProjectAuditEvent, SYSTEM_ACTOR } from './project-audit.ts';
import type { ProjectAuditActor } from './project-audit.ts';
import {
  createProjectDomainTraffic,
  deleteProjectDomainTraffic,
  findProjectDomainZone,
  inspectProjectDomainTraffic,
  projectDomainCleanupJob,
  ProjectDomainConflictError,
  ProjectDomainPermissionError,
  requireProjectDomainPermissions,
  scheduleProjectDomainCleanup,
} from './project-domain-traffic.ts';
import type {
  DeletedProjectDomainTraffic,
  ProjectDomainConflict,
  ProjectDomainPermission,
  ProjectDomainTraffic,
  ProjectDomainZone,
} from './project-domain-traffic.ts';
import { readRoutingEntry } from './routing-records.ts';
import { domainRouteKey, projectRouteKey } from './routing.ts';
import { deployments, domains, projects, projectZeroTrust } from './schema.ts';
import type { ProjectDomainSetup } from './schema.ts';
import type { DeployManifest, Deployment, Domain, Project } from './types.ts';
import { readZeroTrustConfigurationStrict } from './zero-trust/configuration.ts';
import { ZeroTrustUnavailableError } from './zero-trust/errors.ts';
import { lockZeroTrustConfiguration } from './zero-trust/lock.ts';
import {
  accessListsProjectDomains,
  reconcileProjectZeroTrustDomains,
} from './zero-trust/project.ts';
import {
  projectRoutesAreCurrent,
  publishProjectRoutesLocked,
  resolveProjectZeroTrustRouting,
  resolveProjectZeroTrustRoutingForPublication,
} from './zero-trust/routing.ts';
import {
  getProjectZeroTrustState,
  installationId,
  platformServiceHostnames,
  projectCustomDomainLimit,
} from './zero-trust/state.ts';

export type ProjectDomainRefusalCode =
  | 'answered_elsewhere'
  | 'check_failed'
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
    readonly status: 400 | 404 | 409 | 503,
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
  const running = await getActiveDeployment(db, project.id);
  if (running) {
    throw new ProjectDomainRefusal(
      409,
      'deployment_in_progress',
      describeRunningDeployment(running, project),
    );
  }
}

/** Which deployment holds the project, and the way on when it is stuck. */
function describeRunningDeployment(running: Deployment, { slug }: Project): string {
  if (running.source === 'rollback-lease' && running.manifest) {
    const { targetDeploymentId } = JSON.parse(running.manifest) as { targetDeploymentId: string };
    return `A rollback of ${slug} to deployment ${targetDeploymentId} is running. Try again when it's done. If it's stuck, start the same rollback again 30 minutes after it began.`;
  }
  if (running.status === 'cutover' || running.status === 'compensating') {
    return `Deployment ${running.id} of ${slug} is going live and can't be canceled now. Try again when it's done. If it's stuck, deploy ${slug} again 90 minutes after it began. That finishes it or restores the one before.`;
  }
  return `Deployment ${running.id} of ${slug} is running. Try again when it's done. If it's stuck, stop it: void platform deployment cancel ${running.id}. If it still runs 10 minutes later, deploy ${slug} again.`;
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
      `${hostname} belongs to the project ${owner?.slug ?? existing.project_id}. Remove it first: ${existing.zone_id ? `void platform domain remove ${hostname}` : `void domain delete ${hostname} --project ${owner?.slug ?? existing.project_id}`}`,
    );
  }
  refusePlatformDomain(env, hostname);
  const rows = await getDomainsByProjectId(db, project.id);
  const own = rows.find((domain) => domain.zone_id);
  if (own) {
    throw new ProjectDomainRefusal(
      409,
      'project_has_domain',
      `${project.slug} already has ${own.hostname}. Remove it first: void platform domain remove ${own.hostname}`,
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
  /** The live deployment has `routing.subdomains`. The names need it. */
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

async function requireZone(
  env: ApiEnv['Bindings'],
  hostname: string,
  notFound: string,
): Promise<ProjectDomainZone> {
  const zone = await findProjectDomainZone(env, hostname);
  if (!zone) {
    throw new ProjectDomainRefusal(409, 'zone_not_found', notFound, {
      permissions: ['Zone Read', 'DNS Edit', 'Workers Routes Write'],
    });
  }
  return zone;
}

/** Ask Cloudflare before anything is saved. No answer says nothing about the token or the domain. */
async function check<T>(hostname: string, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    const refusal = asRefusal(error);
    if (refusal) {
      throw refusal;
    }
    console.error('[project-domain] check failed', { hostname, error });
    throw new ProjectDomainRefusal(
      503,
      'check_failed',
      `Cloudflare didn't answer, so Void couldn't check ${hostname}. Nothing changed. Try again.`,
    );
  }
}

/** The error for the caller when they can fix the cause. Null for any other error. */
function asRefusal(error: unknown): ProjectDomainRefusal | null {
  if (error instanceof ProjectDomainPermissionError) {
    return new ProjectDomainRefusal(409, 'permission_missing', error.message, {
      permissions: error.permissions,
    });
  }
  if (error instanceof ProjectDomainConflictError) {
    return new ProjectDomainRefusal(409, 'domain_has_records', error.message, {
      conflicts: error.conflicts,
    });
  }
  return error instanceof ProjectDomainRefusal ? error : null;
}

/**
 * Give a whole zone of the platform's account to one project, or with `dryRun` say what that would
 * do. This only saves it. `continueProjectDomain` does the work, one step for each call. For the
 * same project again, it starts over and repairs what is missing.
 */
export async function addProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  input: Readonly<{
    project: string;
    hostname: string;
    dryRun: boolean;
    actorUserId: string | null;
  }>,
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
  const { zone, creates } = await check(hostname, async () => {
    const visible = await requireZone(
      env,
      hostname,
      `${hostname} is not an active domain in the platform's Cloudflare account, or the platform's runtime token has no access to it. Add the domain to the account. Then give the token these permissions for the domain: Zone Read, DNS Edit, Workers Routes Write.`,
    );
    await requireProjectDomainPermissions(env, visible);
    const traffic = await inspectProjectDomainTraffic(env, visible);
    if (traffic.conflicts.length > 0) {
      throw new ProjectDomainConflictError(hostname, traffic.conflicts);
    }
    return { zone: visible, creates: traffic.creates };
  });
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
    const described = await describeProject(env, tx, project);
    if (!input.dryRun) {
      if (existing?.zone_setup) {
        // A domain that was deleted at Cloudflare and added again has a new zone ID.
        await tx
          .update(domains)
          .set({
            cf_hostname_id: zone.id,
            zone_id: zone.id,
            zone_setup: { ...existing.zone_setup, step: 'access', error: null },
          })
          .where(eq(domains.id, existing.id));
      } else {
        await createOwnDomain(
          tx,
          project.id,
          hostname,
          zone.id,
          described.names && described.forwards ? 'answer' : 'closed',
        );
        await recordProjectAuditEvent(tx, {
          projectId: project.id,
          actor: installationAdminActor(input.actorUserId),
          action: 'domain_given',
          details: { hostname },
        });
      }
      await scheduleProjectDomainCleanup(tx, {
        project_id: project.id,
        hostname,
        cf_hostname_id: zone.id,
      });
      await markDomainsChanged(tx, project.id);
    }
    return { ...described, hostname, creates };
  });
}

async function saveSetup(db: DbOrTx, domainId: string, setup: ProjectDomainSetup): Promise<void> {
  await db.update(domains).set({ zone_setup: setup }).where(eq(domains.id, domainId));
}

/**
 * Only when no other run has gone past `from` meanwhile. It leaves the rest as it is: a deployment
 * that ended during the step may have closed the old names. Fails when the domain or its project was
 * removed during the step, and schedules the cleanup of what the step created.
 */
async function saveStep(
  db: Db,
  domain: Domain,
  from: ProjectDomainSetup['step'],
  step: ProjectDomainSetup['step'],
  error: string | null,
): Promise<void> {
  const saved = await db
    .update(domains)
    .set({
      zone_setup: sql`${domains.zone_setup} || ${JSON.stringify({ step, error })}::jsonb`,
    })
    .where(and(eq(domains.id, domain.id), sql`${domains.zone_setup}->>'step' = ${from}`))
    .returning({ id: domains.id });
  if (saved.length === 0 && !(await getDomain(db, domain.id))) {
    await scheduleProjectDomainCleanup(db, domain);
    throw new ProjectDomainRefusal(
      404,
      'domain_not_found',
      `${domain.hostname} was removed during this step.`,
    );
  }
}

/**
 * Do the next step of a saved domain: Access and the project's routes, then DNS and the Workers
 * routes. Nothing reaches the domain before Access and the routes agree. A failure is saved with the
 * domain, and the hourly job tries that step again.
 *
 * The last step needs an `answer` that the caller got from the domain over HTTPS: Cloudflare may
 * take a day for the certificate, and only a request from outside sees whether it works. Without
 * one, that step waits.
 */
export async function continueProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  answer: ProjectDomainAnswer | 'unreadable' | null = null,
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
  if (step === 'done' || (step === 'https' && !answer)) {
    return domain.zone_setup;
  }
  if (step === 'https' && answer) {
    await requireOwnAnswer(env, db, domain, answer);
    return forwardOldNames(env, db, domain);
  }
  try {
    if (step === 'access') {
      await settleProjectDomains(env, db, domain.project_id);
    } else {
      await createProjectDomainTraffic(env, { id: domain.zone_id, name: hostname });
    }
  } catch (error) {
    const conflicts =
      error instanceof ProjectDomainConflictError
        ? ` ${error.conflicts.map(({ type, name, target }) => `${type} ${name} ${target}`).join(', ')}`
        : '';
    const message = `${error instanceof Error ? error.message : String(error)}${conflicts}`
      .replaceAll(env.CF_API_TOKEN, '[redacted]')
      .slice(0, 500);
    await saveStep(db, domain, step, step, message);
    throw asRefusal(error) ?? error;
  }
  const next = step === 'access' ? 'dns' : domain.zone_setup.answeredAt === null ? 'https' : 'done';
  await saveStep(db, domain, step, next, null);
  return { ...domain.zone_setup, step: next, error: null };
}

/** The answer has to come from this installation, not from what the domain pointed at before. */
async function requireOwnAnswer(
  env: ApiEnv['Bindings'],
  db: Db,
  { project_id: projectId, hostname, cf_hostname_id: zoneId }: Domain,
  answer: ProjectDomainAnswer | 'unreadable',
): Promise<void> {
  let ours: boolean;
  if (answer === 'unreadable') {
    // Access stops the check of a protected project, and before the first deployment there is no
    // route to answer it. The domain's records and routes then say where the answer came from.
    const project = await getProject(db, projectId);
    const zone = { id: zoneId, name: hostname };
    ours =
      (!project?.active_deployment_id ||
        (await getProjectZeroTrustState(db, projectId))?.desired_protected === true) &&
      (await check(hostname, async () => {
        const { creates, conflicts } = await inspectProjectDomainTraffic(env, zone);
        return creates.length === 0 && conflicts.length === 0;
      }));
  } else {
    ours = answer.installationId === installationId(env) && answer.hostname === hostname;
  }
  if (!ours) {
    throw new ProjectDomainRefusal(
      409,
      'answered_elsewhere',
      `${hostname} answers, but not from this Void platform yet. After a change of DNS that can take a few minutes. Try again then.`,
    );
  }
}

/** The domain works, so the names below the platform address can lead to it. */
async function forwardOldNames(
  env: ApiEnv['Bindings'],
  db: Db,
  { id, project_id: projectId }: Domain,
): Promise<ProjectDomainSetup> {
  return retry(
    () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const project = await getProject(tx, projectId);
        const setup = (await getDomain(tx, id))?.zone_setup;
        if (!project || !setup) {
          throw new ProjectDomainRefusal(404, 'domain_not_found', 'The domain was removed.');
        }
        if (setup.step !== 'https') {
          return setup;
        }
        await lockZeroTrustConfiguration(tx, 'shared');
        await requireSettledProject(tx, project);
        const next: ProjectDomainSetup = {
          step: 'done',
          error: null,
          oldNames: 'forward',
          answeredAt: new Date().toISOString(),
        };
        await saveSetup(tx, id, next);
        await publishProjectRoutesLocked(
          env,
          tx,
          project,
          await resolveProjectZeroTrustRoutingForPublication(tx, projectId),
          everyRoute(),
        );
        return next;
      }),
    { delays: [1100], retryOn: (error) => !(error instanceof ProjectDomainRefusal) },
  );
}

/** Whether the routes and Access are what the project's domains and live deployment need. */
async function projectDomainsArePublished(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    // A running deployment publishes the routes itself.
    if (!project || project.status === 'deleting' || (await getActiveDeployment(tx, projectId))) {
      return true;
    }
    return (
      (await projectRoutesAreCurrent(
        env,
        tx,
        project,
        await resolveProjectZeroTrustRouting(tx, projectId),
      )) && (await accessListsProjectDomains(env, tx, project))
    );
  });
}

/**
 * The hourly job. It continues a setup that stopped, because the page was closed or a step failed.
 * The last step needs an answer over HTTPS and waits for an administrator. For every other domain it
 * compares the routes and Access with the database and publishes them again when they differ. An
 * older platform version that ran after a rollback doesn't know the domain's fields and drops them.
 */
export async function reconcileProjectDomains(env: ApiEnv['Bindings'], db: Db): Promise<void> {
  const assigned = await db
    .select()
    .from(domains)
    .where(isNotNull(domains.zone_setup))
    // In a new order each time, so domains that keep failing can't take every run.
    .orderBy(sql`random()`)
    .limit(100);
  for (const domain of assigned) {
    const { hostname, project_id: projectId, zone_setup: setup } = domain;
    try {
      // A cleanup run that ended while the domain was assigned again deleted the new job.
      await enqueueProjectCleanupJobs(db, [projectDomainCleanupJob(domain)]);
      if (setup?.step === 'access' || setup?.step === 'dns') {
        if ((await continueProjectDomain(env, db, hostname)).step === 'dns') {
          await continueProjectDomain(env, db, hostname);
        }
      } else if (!(await projectDomainsArePublished(env, db, projectId))) {
        await markDomainsChanged(db, projectId);
        await settleProjectDomains(env, db, projectId);
      }
    } catch (error) {
      console.warn('[project-domain] hourly job failed', { hostname, error });
    }
  }
}

export type ProjectDomainRemoval = Readonly<{
  hostname: string;
  /** The project that had it. Null when none does, for example after it was deleted. */
  removedFrom: ProjectDomainPlan['project'] | null;
  /** The names below its platform address. */
  forwards: string | null;
  /**
   * Those names go on answering: the domain never took them over. Otherwise they are closed until a
   * deploy asks for them and passes the certificate check.
   */
  oldNamesStay: boolean;
  /** What was deleted at Cloudflare. Null when that failed and the cleanup job has it. */
  deleted: DeletedProjectDomainTraffic | null;
  /** What this call couldn't finish. The platform tries it again by itself. */
  unfinished: ReadonlyArray<string>;
}>;

/** Whose domain it is and what happens to the old names, without a change. */
export async function planProjectDomainRemoval(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
): Promise<Pick<ProjectDomainRemoval, 'removedFrom' | 'forwards' | 'oldNamesStay'>> {
  refusePlatformDomain(env, hostname);
  const domain = await getDomainByHostname(db, hostname);
  const project = domain?.zone_id ? await getProject(db, domain.project_id) : null;
  if (!project) {
    return { removedFrom: null, forwards: null, oldNamesStay: false };
  }
  const described = await describeProject(env, db, project);
  return {
    removedFrom: described.project,
    forwards: described.forwards,
    oldNamesStay: domain?.zone_setup?.oldNames === 'answer',
  };
}

/**
 * Remove a domain from the project that has it, or finish that after the project is gone. It
 * closes first: the domain's route, then the names below the project's platform address, then
 * Access. The Workers routes and DNS records go last.
 *
 * Once the old names forwarded, this also **changes the saved manifest of the live deployment**: it
 * takes `routing.subdomains` out. Nothing has checked the certificate of those names since. Now
 * every reader of the manifest agrees that they are off, and the next deploy or rollback that asks
 * for them checks it. The project's audit log names the deployment that was changed.
 */
export async function removeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  actorUserId: string | null,
): Promise<ProjectDomainRemoval> {
  refusePlatformDomain(env, hostname);
  const domain = await getDomainByHostname(db, hostname);
  const closed = domain ? await closeProjectDomain(env, db, domain, actorUserId) : null;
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
      : await requireZone(
          env,
          hostname,
          `${hostname} isn't assigned to a project, and the platform's runtime token can't find it in the platform's Cloudflare account. If the domain is in the account, give the token these permissions for it: Zone Read, DNS Edit, Workers Routes Write.`,
        );
    deleted = await deleteProjectDomainTraffic(env, zone);
  } catch (error) {
    if (!closed) {
      throw asRefusal(error) ?? error;
    }
    unfinished.push(`DNS and routes: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    hostname,
    removedFrom: closed?.project ?? null,
    forwards: closed?.forwards ?? null,
    oldNamesStay: closed?.oldNamesStay ?? false,
    deleted,
    unfinished,
  };
}

async function closeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  { project_id: projectId, hostname }: Domain,
  actorUserId: string | null,
): Promise<
  (Pick<ProjectDomainPlan, 'project' | 'forwards'> & { readonly oldNamesStay: boolean }) | null
> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    const domain = await getDomainByHostname(tx, hostname);
    if (!project || domain?.project_id !== projectId) {
      return null;
    }
    if (!domain.zone_setup) {
      throw new ProjectDomainRefusal(
        409,
        'not_a_project_domain',
        `${hostname} is a custom domain of ${project.slug}. Remove it with: void domain delete ${hostname} --project ${project.slug}`,
      );
    }
    await lockZeroTrustConfiguration(tx, 'shared');
    await requireSettledProject(tx, project);
    const oldNamesStay = domain.zone_setup.oldNames === 'answer';
    await deleteDomain(tx, domain.id);
    await scheduleProjectDomainCleanup(tx, domain);
    await env.ROUTING.delete(domainRouteKey(hostname));
    await publishWithoutDomain(env, tx, project, {
      hostname,
      oldNamesStay,
      actor: installationAdminActor(actorUserId),
    });
    return { ...(await describeProject(env, tx, project)), oldNamesStay };
  });
}

/** Update the live deployment, the audit log and the routes of a project that lost its domain. */
async function publishWithoutDomain(
  env: ApiEnv['Bindings'],
  tx: Db,
  project: Project,
  removed: Readonly<{ hostname: string; oldNamesStay: boolean; actor: ProjectAuditActor }>,
): Promise<void> {
  const { hostname, oldNamesStay, actor } = removed;
  const live = project.active_deployment_id
    ? await getDeployment(tx, project.active_deployment_id)
    : null;
  const manifest = live?.manifest ? (JSON.parse(live.manifest) as DeployManifest) : null;
  const closes = manifest?.subdomains && !oldNamesStay ? live : null;
  if (closes && manifest) {
    const { subdomains: _closed, ...rest } = manifest;
    await tx
      .update(deployments)
      .set({ manifest: JSON.stringify(rest) })
      .where(eq(deployments.id, closes.id));
  }
  await recordProjectAuditEvent(tx, {
    projectId: project.id,
    actor,
    action: 'domain_removed',
    details: { hostname, ...(closes ? { subdomainsOffIn: closes.id } : {}) },
  });
  await markDomainsChanged(tx, project.id);
  await publishProjectRoutesLocked(
    env,
    tx,
    project,
    await resolveProjectZeroTrustRoutingForPublication(tx, project.id),
    { ...everyRoute(), subdomains: oldNamesStay },
  );
}

/**
 * One run of the domain's cleanup job. Returns false while the project still has the domain. An older
 * platform version removes the domain without its DNS records and Workers routes, and leaves the
 * redirect in the project's route. This finishes both.
 */
export async function cleanUpRemovedProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  { projectId, hostname, zoneId }: Readonly<Record<'projectId' | 'hostname' | 'zoneId', string>>,
): Promise<boolean> {
  const domain = await getDomainByHostname(db, hostname);
  if (domain?.zone_setup && domain.project_id === projectId) {
    return false;
  }
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    if (!project || project.status === 'deleting') {
      return;
    }
    const raw = await env.ROUTING.get(projectRouteKey(project));
    const route = raw ? readRoutingEntry(raw) : null;
    if (route?.projectId !== projectId || route.ownDomain?.hostname !== hostname) {
      return;
    }
    await lockZeroTrustConfiguration(tx, 'shared');
    await requireSettledProject(tx, project);
    await publishWithoutDomain(env, tx, project, {
      hostname,
      oldNamesStay: route.subdomains === true,
      actor: SYSTEM_ACTOR,
    });
  });
  // Another project may have the domain now, and its DNS records and routes with it.
  if (!domain) {
    await deleteProjectDomainTraffic(env, { id: zoneId, name: hostname });
  }
  return true;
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
