import { retry } from '@void/deploy-core/async';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import type { ProjectDomainCheckResponses } from '@void/platform';
import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { PlatformBusyError } from './cloudflare-read-budget.ts';
import { CUSTOM_HOSTNAME_SHAPE } from './custom-domain-verification.ts';
import {
  createProjectDomain,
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
import { platformAddresses } from './platform-addresses.ts';
import { installationAdminActor, recordProjectAuditEvent, SYSTEM_ACTOR } from './project-audit.ts';
import type { ProjectAuditActor } from './project-audit.ts';
import { domainHasRecords, ProjectDomainError } from './project-domain-error.ts';
import {
  createProjectDomainTraffic,
  deleteProjectDomainTraffic,
  findProjectDomainZone,
  inspectProjectDomainTraffic,
  projectDomainCleanupJob,
  requireProjectDomainPermissions,
  scheduleProjectDomainCleanup,
} from './project-domain-traffic.ts';
import type {
  DeletedProjectDomainTraffic,
  ProjectDomainTraffic,
  ProjectDomainZone,
} from './project-domain-traffic.ts';
import type { CfFetchOptions } from './provisioning/cloudflare-api.ts';
import type { DomainRequestLimit } from './provisioning/domain-request-limit.ts';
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
  projectCustomDomainLimit,
} from './zero-trust/state.ts';

/** Two requests must not add overlapping hostnames at the same time. */
export async function lockHostnames(db: DbOrTx): Promise<void> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('void:platform:hostnames', 0))`,
  );
}

/** The project domain of any project that `hostname` is a subdomain of. */
export async function getProjectDomainAbove(db: Db, hostname: string): Promise<Domain | null> {
  const [row] = await db
    .select()
    .from(domains)
    .where(
      and(
        isNotNull(domains.zone_setup),
        sql`starts_with(reverse(${hostname}), reverse('.' || ${domains.hostname}))`,
      ),
    )
    .limit(1);
  return row ?? null;
}

function overlaps(first: string, second: string): boolean {
  return first === second || first.endsWith(`.${second}`) || second.endsWith(`.${first}`);
}

/** A project domain must not overlap a hostname that the platform itself uses. */
function rejectPlatformDomain(env: ApiEnv['Bindings'], hostname: string): void {
  const platform = platformAddresses(env).find((address) => overlaps(address, hostname));
  if (platform) {
    throw new ProjectDomainError(
      409,
      'domain_in_use',
      `${hostname} can't be assigned to a project because this Void platform uses ${platform}. Use another domain.`,
    );
  }
}

async function requireSettledProject(db: Db, project: Project): Promise<void> {
  // A deployment publishes and restores whole routes, so it would undo a change made while it runs.
  // It also checked the certificate for the domain that the project had when it started.
  const running = await getActiveDeployment(db, project.id);
  if (running) {
    throw new ProjectDomainError(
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
    return `Deployment ${running.id} of ${slug} is going live and can't be canceled now. Try again when it's done. If it's stuck, deploy ${slug} again 90 minutes after it began. That completes it or restores the previous deployment.`;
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
  if (existing?.zone_setup && existing.project_id === project.id) {
    return existing;
  }
  if (existing) {
    const owner = await getProject(db, existing.project_id);
    throw new ProjectDomainError(
      409,
      'domain_in_use',
      `${hostname} is already used by the project ${owner?.slug ?? existing.project_id}. Remove it first: ${existing.zone_setup ? `void platform domain remove ${hostname}` : `void domain delete ${hostname} --project ${owner?.slug ?? existing.project_id}`}`,
    );
  }
  rejectPlatformDomain(env, hostname);
  const rows = await getDomainsByProjectId(db, project.id);
  const own = rows.find((domain) => domain.zone_setup);
  if (own) {
    throw new ProjectDomainError(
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
    throw new ProjectDomainError(
      409,
      'domain_in_use',
      `${hostname} overlaps ${nested.hostname}, a domain of the project ${nested.slug}. Remove that one first, or use another domain.`,
    );
  }
  if ((await getProjectZeroTrustState(db, project.id))?.desired_protected) {
    const limit = projectCustomDomainLimit({
      protectedSubdomains: await mayServeSubdomains(db, project),
      projectDomain: true,
    });
    if (rows.length >= limit) {
      throw new ProjectDomainError(
        409,
        'domain_limit_reached',
        `A protected project with a separate domain can have at most ${limit} domains, and ${project.slug} has ${rows.length} already. Remove one first.`,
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

/**
 * What a client shows an administrator before a change to a project's domain. Every plan and status
 * has it as `state`, and the client sends it back as `expected` with the change. The change is only
 * made if nothing that the administrator saw is different by then.
 */
export type ProjectDomainState = Readonly<{
  /** The ID of the project. */
  project: string;
  /** The ID of this assignment, or null before the domain is assigned. Assigning it again after a removal creates another one. */
  assignment: string | null;
  protected: boolean;
  /** The live deployment has `routing.subdomains`. */
  subdomains: boolean;
  /** `*.<slug>.<platform domain>` is served as before until the domain is active. */
  oldSubdomainsServed: boolean;
}>;

function changedSinceReview(hostname: string): ProjectDomainError {
  return new ProjectDomainError(
    409,
    'preview_changed',
    `The project or its domain ${hostname} changed after you reviewed this change. Nothing changed.`,
  );
}

/**
 * Call this with the locked project, in the transaction that makes the change. `shown` is the current
 * value of everything that the administrator saw before this change.
 */
function requireExpectedState(
  hostname: string,
  expected: ProjectDomainState | null,
  shown: Partial<ProjectDomainState>,
): void {
  const fields = Object.keys(shown) as Array<keyof ProjectDomainState>;
  if (fields.some((field) => expected?.[field] !== shown[field])) {
    throw changedSinceReview(hostname);
  }
}

export type ProjectDomainPlan = Readonly<{
  project: Readonly<{ id: string; slug: string; protected: boolean }>;
  hostname: string;
  /** `*.<slug>.<platform domain>`, or null on a platform without a domain. */
  oldSubdomains: string | null;
  /** The live deployment has `routing.subdomains`. Without it, no subdomains are served. */
  subdomains: boolean;
  /** The DNS records and Workers routes that don't exist yet. */
  creates: ReadonlyArray<ProjectDomainTraffic>;
  /** The project already has the domain, and the domain passed the HTTPS check. */
  active: boolean;
  state: ProjectDomainState;
}>;

type DescribedProject = Pick<ProjectDomainPlan, 'project' | 'oldSubdomains' | 'subdomains'>;

function stateOf(
  { project, oldSubdomains, subdomains }: DescribedProject,
  domain: Domain | null,
): ProjectDomainState {
  return {
    project: project.id,
    assignment: domain?.id ?? null,
    protected: project.protected,
    subdomains,
    oldSubdomainsServed:
      domain?.zone_setup?.oldSubdomainsServed ?? (subdomains && oldSubdomains !== null),
  };
}

async function describeProject(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<DescribedProject> {
  return {
    project: {
      id: project.id,
      slug: project.slug,
      protected: (await getProjectZeroTrustState(db, project.id))?.desired_protected ?? false,
    },
    oldSubdomains: platformProjectSubdomains(project, readPlatformApplication(env)),
    subdomains: (await routedDeploymentManifest(db, project))?.subdomains === true,
  };
}

async function requireZone(
  env: ApiEnv['Bindings'],
  hostname: string,
  notFound: string,
): Promise<ProjectDomainZone> {
  const zone = await findProjectDomainZone(env, hostname);
  if (!zone) {
    throw new ProjectDomainError(409, 'zone_not_found', notFound, {
      permissions: ['Zone Read', 'DNS Edit', 'Workers Routes Write'],
    });
  }
  return zone;
}

/** Read from Cloudflare before anything is saved. Any other failure can be temporary. */
async function check<T>(hostname: string, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof ProjectDomainError) {
      throw error;
    }
    console.error('[project-domain] check failed', { hostname, error });
    throw new ProjectDomainError(
      503,
      'check_failed',
      `${hostname} couldn't be checked because a Cloudflare API request failed. Nothing changed. Try again.`,
    );
  }
}

/**
 * Assign a zone of the platform's Cloudflare account to one project. This only saves the domain. Each
 * call to `continueProjectDomain` then runs one setup step. Assigning it to the same project again
 * restarts the setup and creates what is missing. With `expected: null`, this changes nothing and
 * returns what it would create.
 */
export async function addProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  input: Readonly<{
    project: string;
    hostname: string;
    /** The `state` of the plan that the administrator confirmed. */
    expected: ProjectDomainState | null;
    actorUserId: string | null;
  }>,
): Promise<ProjectDomainPlan> {
  const { hostname } = input;
  if (!CUSTOM_HOSTNAME_SHAPE.test(hostname)) {
    throw new ProjectDomainError(
      400,
      'invalid_domain',
      'Enter a domain, such as example-previews.dev.',
    );
  }
  const found =
    (await getProjectBySlug(db, input.project)) ?? (await getProject(db, input.project));
  if (!found) {
    throw new ProjectDomainError(
      404,
      'project_not_found',
      `This Void platform has no project ${input.project}.`,
    );
  }
  // Check the database first, because it needs no Cloudflare request.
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
      throw domainHasRecords(hostname, traffic.conflicts);
    }
    return { zone: visible, creates: traffic.creates };
  });
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${found.id} FOR UPDATE`);
    const project = await getProject(tx, found.id);
    if (!project || project.status === 'deleting') {
      throw new ProjectDomainError(409, 'project_deleting', `${found.slug} is being deleted.`);
    }
    if (project.preview_client_id) {
      throw new ProjectDomainError(
        409,
        'private_preview',
        "A private preview can't have a separate domain. Publish the app to a regular project first.",
      );
    }
    await requireStableZeroTrust(tx, project.id);
    await lockHostnames(tx);
    await requireSettledProject(tx, project);
    const existing = await requireAvailableDomain(env, tx, project, hostname);
    const described = await describeProject(env, tx, project);
    // A domain that was deleted at Cloudflare and added again has a new zone ID and certificate.
    const activatedAt =
      existing?.cf_hostname_id === zone.id ? (existing.zone_setup?.activatedAt ?? null) : null;
    const state = stateOf(described, existing);
    let assigned = existing;
    if (input.expected) {
      requireExpectedState(hostname, input.expected, state);
      if (existing?.zone_setup) {
        await tx
          .update(domains)
          .set({
            cf_hostname_id: zone.id,
            zone_setup: {
              ...existing.zone_setup,
              step: 'access',
              error: null,
              activatedAt,
            },
          })
          .where(eq(domains.id, existing.id));
      } else {
        assigned = await createProjectDomain(
          tx,
          project.id,
          hostname,
          zone.id,
          state.oldSubdomainsServed,
        );
        await recordProjectAuditEvent(tx, {
          projectId: project.id,
          actor: installationAdminActor(input.actorUserId),
          action: 'domain_assigned',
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
    return {
      ...described,
      hostname,
      creates,
      active: activatedAt !== null,
      state: stateOf(described, assigned),
    };
  });
}

async function saveSetup(db: DbOrTx, domainId: string, setup: ProjectDomainSetup): Promise<void> {
  await db.update(domains).set({ zone_setup: setup }).where(eq(domains.id, domainId));
}

/**
 * Save the result of a step, unless another run has gone past `from` meanwhile. It changes no other
 * field, because a deployment that ended during the step may have stopped serving the old subdomains.
 * If the domain or its project was removed during the step, this schedules the cleanup of what the
 * step created and fails.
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
    throw removedDuringStep(domain.hostname);
  }
}

function removedDuringStep(hostname: string): ProjectDomainError {
  return new ProjectDomainError(
    404,
    'domain_not_found',
    `${hostname} was removed during this step.`,
  );
}

/**
 * Run the next setup step of a domain: Access and the project's routes, then DNS records and Workers
 * routes. The domain gets no traffic before Access and the routes are ready. A failure is saved with
 * the domain, and the hourly job runs that step again.
 *
 * The last step is the HTTPS check. Cloudflare can take a day to issue the certificate, and only a
 * request from outside shows whether it works. So the caller requests the domain and passes the
 * `responses`. Without them, this step doesn't run.
 *
 * `assignment` is the ID from `ProjectDomainState`. Every write of a step uses it, so a step can't
 * change a later assignment of the same domain.
 */
export async function continueProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  assignment: string,
  responses: ProjectDomainCheckResponses | null = null,
  requests: CfFetchOptions = {},
): Promise<ProjectDomainStatus> {
  const domain = await getDomainByHostname(db, hostname);
  if (!domain?.zone_setup) {
    throw new ProjectDomainError(
      404,
      'domain_not_found',
      `${hostname} isn't assigned to a project.`,
    );
  }
  if (domain.id !== assignment) {
    throw changedSinceReview(hostname);
  }
  await runSetupStep(env, db, domain, domain.zone_setup, responses, requests);
  const project = await getProject(db, domain.project_id);
  const status = project && (await projectDomainStatus(env, db, project));
  if (status?.state.assignment !== assignment) {
    throw removedDuringStep(hostname);
  }
  return status;
}

async function runSetupStep(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
  setup: ProjectDomainSetup,
  responses: ProjectDomainCheckResponses | null,
  requests: CfFetchOptions,
): Promise<void> {
  const { hostname } = domain;
  const { step } = setup;
  if (step === 'done') {
    return;
  }
  if (step === 'https') {
    if (responses) {
      await requirePlatformResponses(env, db, domain, responses);
      await activateProjectDomain(env, db, domain);
    }
    return;
  }
  try {
    if (step === 'access') {
      await settleProjectDomains(env, db, domain.project_id);
    } else {
      await createProjectDomainTraffic(
        env,
        { id: domain.cf_hostname_id, name: hostname },
        requests,
      );
    }
  } catch (error) {
    if (error instanceof PlatformBusyError) {
      // The scheduled run ended here. Nothing is wrong with the domain, and the next run continues.
      throw error;
    }
    const conflicts =
      error instanceof ProjectDomainError && error.details?.conflicts
        ? ` ${error.details.conflicts.map(({ type, name, target }) => `${type} ${name} ${target}`).join(', ')}`
        : '';
    const failure = stepFailure(env, hostname, error);
    await saveStep(db, domain, step, step, `${failure.message}${conflicts}`.slice(0, 700));
    throw failure;
  }
  const next = step === 'access' ? 'dns' : setup.activatedAt === null ? 'https' : 'done';
  await saveStep(db, domain, step, next, null);
}

/** The error of a setup step. Its message is also saved, so it's the same after a reload. */
function stepFailure(env: ApiEnv['Bindings'], hostname: string, error: unknown): Error {
  if (error instanceof ProjectDomainError || error instanceof ZeroTrustUnavailableError) {
    return error;
  }
  console.error('[project-domain] step failed', { hostname, error });
  const cause = (error instanceof Error ? error.message : String(error))
    .replaceAll(env.CF_API_TOKEN, '[redacted]')
    .slice(0, 500)
    .replace(/\.$/, '');
  return new ProjectDomainError(
    502,
    'project_domain_step_failed',
    `This step failed: ${cause}. The completed steps are saved. Choose Continue, or run the command again.`,
    undefined,
    { cause: error },
  );
}

/**
 * The domain and its subdomains must reach this installation, not a server that the domain used
 * before. A response that the client could read has to say so. DNS records and Workers routes are only
 * checked in place of a response that it couldn't read.
 */
async function requirePlatformResponses(
  env: ApiEnv['Bindings'],
  db: Db,
  { project_id: projectId, hostname, cf_hostname_id: zoneId }: Domain,
  { domain, subdomain }: ProjectDomainCheckResponses,
): Promise<void> {
  const results = [domain, subdomain];
  let fromPlatform = results.every(
    (response) =>
      response === 'unreadable' ||
      (response.installationId === installationId(env) && response.hostname === hostname),
  );
  if (fromPlatform && results.includes('unreadable')) {
    // The client can't read the response behind the sign-in of a protected project, or before the
    // first deployment, which creates the route. Check the DNS records and Workers routes instead.
    const project = await getProject(db, projectId);
    const zone = { id: zoneId, name: hostname };
    fromPlatform =
      (!project?.active_deployment_id ||
        (await getProjectZeroTrustState(db, projectId))?.desired_protected === true) &&
      (await check(hostname, async () => {
        const { creates, conflicts } = await inspectProjectDomainTraffic(env, zone);
        return creates.length === 0 && conflicts.length === 0;
      }));
  }
  if (!fromPlatform) {
    throw new ProjectDomainError(
      409,
      'https_check_failed',
      `${hostname} responds over HTTPS, but the response isn't from this Void platform. DNS changes can take a few minutes. Try again later.`,
    );
  }
}

/** The domain passed the HTTPS check, so redirect the old subdomains to it. */
async function activateProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  { id, project_id: projectId }: Domain,
): Promise<void> {
  await retry(
    () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const project = await getProject(tx, projectId);
        const setup = (await getDomain(tx, id))?.zone_setup;
        if (!project || !setup) {
          throw new ProjectDomainError(404, 'domain_not_found', 'The domain was removed.');
        }
        if (setup.step !== 'https') {
          return;
        }
        await lockZeroTrustConfiguration(tx, 'shared');
        await requireSettledProject(tx, project);
        const next: ProjectDomainSetup = {
          step: 'done',
          error: null,
          activatedAt: new Date().toISOString(),
          oldSubdomainsServed: false,
        };
        await saveSetup(tx, id, next);
        await publishProjectRoutesLocked(
          env,
          tx,
          project,
          await resolveProjectZeroTrustRoutingForPublication(tx, projectId),
          everyRoute(),
        );
      }),
    { delays: [1100], retryOn: (error) => !(error instanceof ProjectDomainError) },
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

const continueSetup = (
  env: ApiEnv['Bindings'],
  db: Db,
  { hostname, id }: Domain,
  requests: DomainRequestLimit,
) => continueProjectDomain(env, db, hostname, id, null, requests.options);

/** Each takes at most 10 requests, so this is less than half of the hourly run's limit. */
const SETUPS_PER_RUN = 14;

/**
 * The hourly job. It continues a setup that stopped, because the page was closed or a step failed.
 * The HTTPS check waits for an administrator. For every other domain it
 * compares the routes and Access with the database and publishes them again when they differ. An
 * older platform version that ran after a rollback doesn't know the domain's fields and drops them.
 *
 * The setups end with `requests`, which the run's work on custom domains uses too. So that both get
 * a turn, one run continues only some of them.
 */
export async function reconcileProjectDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  requests: DomainRequestLimit,
): Promise<void> {
  let setups = 0;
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
        if (requests.ended || setups === SETUPS_PER_RUN) {
          continue;
        }
        setups += 1;
        await requests.forDomain(async () => {
          const { setup: next } = await continueSetup(env, db, domain, requests);
          if (next.step === 'dns') {
            await continueSetup(env, db, domain, requests);
          }
        });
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
  /** `*.<slug>.<platform domain>` if the live deployment has `routing.subdomains`, or null. */
  oldSubdomains: string | null;
  /**
   * The old subdomains are still served, because they were never redirected. Otherwise they return
   * 404 until a deploy or rollback with `routing.subdomains`, which checks their certificate.
   */
  oldSubdomainsServed: boolean;
  /** What was deleted at Cloudflare. Null when that failed and the cleanup job has it. */
  deleted: DeletedProjectDomainTraffic | null;
  /** The steps that failed. The platform runs them again automatically. */
  unfinished: ReadonlyArray<string>;
}>;

type ProjectDomainRemovalPlan = Pick<
  ProjectDomainRemoval,
  'removedFrom' | 'oldSubdomains' | 'oldSubdomainsServed'
> &
  Readonly<{
    /** Null when no project has the domain. */
    state: ProjectDomainState | null;
  }>;

/** The project that has the domain and what happens to its old subdomains. Changes nothing. */
export async function planProjectDomainRemoval(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
): Promise<ProjectDomainRemovalPlan> {
  rejectPlatformDomain(env, hostname);
  const domain = await getDomainByHostname(db, hostname);
  const project = domain?.zone_setup ? await getProject(db, domain.project_id) : null;
  if (!project) {
    return { removedFrom: null, oldSubdomains: null, oldSubdomainsServed: false, state: null };
  }
  const described = await describeProject(env, db, project);
  return {
    removedFrom: described.project,
    oldSubdomains: described.subdomains ? described.oldSubdomains : null,
    oldSubdomainsServed: domain?.zone_setup?.oldSubdomainsServed === true,
    state: stateOf(described, domain),
  };
}

/**
 * Remove a domain from its project, or delete what is left of it after the project was deleted. The
 * order is: the domain's route, the project's route, Access, then Workers routes and DNS records.
 *
 * If the old subdomains were redirected, this also **changes the saved manifest of the live
 * deployment**: it removes `routing.subdomains`. Their certificate hasn't been checked since, so they
 * stay disabled until the next deploy or rollback with the setting checks it. The project's audit log
 * contains the ID of the changed deployment.
 *
 * `expected` is the `state` that the administrator confirmed. If no project has the domain any more,
 * it doesn't matter, so a removal whose response was lost can run again.
 */
export async function removeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  expected: ProjectDomainState | null,
  actorUserId: string | null,
): Promise<ProjectDomainRemoval> {
  rejectPlatformDomain(env, hostname);
  const domain = await getDomainByHostname(db, hostname);
  const closed = domain ? await closeProjectDomain(env, db, domain, expected, actorUserId) : null;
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
    const zone = domain?.zone_setup
      ? { id: domain.cf_hostname_id, name: hostname }
      : await requireZone(
          env,
          hostname,
          `${hostname} isn't assigned to a project, and the platform's runtime token can't find it in the platform's Cloudflare account. If the domain is in the account, give the token these permissions for it: Zone Read, DNS Edit, Workers Routes Write.`,
        );
    deleted = await deleteRemovedDomainTraffic(env, db, zone);
  } catch (error) {
    if (!closed) {
      throw error;
    }
    unfinished.push(
      `DNS records and Workers routes: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    hostname,
    removedFrom: closed?.project ?? null,
    oldSubdomains: closed?.oldSubdomains ?? null,
    oldSubdomainsServed: closed?.oldSubdomainsServed ?? false,
    deleted,
    unfinished,
  };
}

/**
 * Delete what Cloudflare has for a domain that no project had. A project can get the domain while
 * this runs. Its setup then found the old DNS records and Workers routes, and this deleted them. So
 * this restarts the setup of that project, also when the deletion failed halfway. The hourly job
 * finishes it. It starts at the first step, because the DNS step can be running at that moment and
 * would save its own result.
 */
async function deleteRemovedDomainTraffic(
  env: ApiEnv['Bindings'],
  db: Db,
  zone: ProjectDomainZone,
  requests: CfFetchOptions = {},
): Promise<DeletedProjectDomainTraffic> {
  try {
    return await deleteProjectDomainTraffic(env, zone, requests);
  } finally {
    await db
      .update(domains)
      .set({ zone_setup: sql`${domains.zone_setup} || '{"step":"access"}'::jsonb` })
      .where(and(eq(domains.hostname, zone.name), isNotNull(domains.zone_setup)));
  }
}

/** Returns null if the domain was removed in the meantime. */
async function closeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  { id, project_id: projectId, hostname }: Domain,
  expected: ProjectDomainState | null,
  actorUserId: string | null,
): Promise<
  | (Pick<ProjectDomainPlan, 'project' | 'oldSubdomains'> & {
      readonly oldSubdomainsServed: boolean;
    })
  | null
> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    const domain = await getDomainByHostname(tx, hostname);
    if (!domain) {
      return null;
    }
    // Another project has it now, and this transaction didn't lock that project.
    if (!project || domain.id !== id) {
      throw changedSinceReview(hostname);
    }
    if (!domain.zone_setup) {
      throw new ProjectDomainError(
        409,
        'not_a_project_domain',
        `${hostname} is a custom domain of ${project.slug}. Remove it with: void domain delete ${hostname} --project ${project.slug}`,
      );
    }
    await lockZeroTrustConfiguration(tx, 'shared');
    await requireSettledProject(tx, project);
    const { oldSubdomainsServed } = domain.zone_setup;
    // Before the change below, which can disable the subdomains of the live deployment.
    const described = await describeProject(env, tx, project);
    // A removal doesn't show whether the project is protected.
    const { protected: _protected, ...shown } = stateOf(described, domain);
    requireExpectedState(hostname, expected, shown);
    await deleteDomain(tx, domain.id);
    await scheduleProjectDomainCleanup(tx, domain);
    await env.ROUTING.delete(domainRouteKey(hostname));
    await publishWithoutDomain(env, tx, project, {
      hostname,
      oldSubdomainsServed,
      actor: installationAdminActor(actorUserId),
    });
    return {
      project: described.project,
      oldSubdomains: described.subdomains ? described.oldSubdomains : null,
      oldSubdomainsServed,
    };
  });
}

/** Update the live deployment, the audit log and the routes of a project that lost its domain. */
async function publishWithoutDomain(
  env: ApiEnv['Bindings'],
  tx: Db,
  project: Project,
  removed: Readonly<{ hostname: string; oldSubdomainsServed: boolean; actor: ProjectAuditActor }>,
): Promise<void> {
  const { hostname, oldSubdomainsServed, actor } = removed;
  const live = project.active_deployment_id
    ? await getDeployment(tx, project.active_deployment_id)
    : null;
  const manifest = live?.manifest ? (JSON.parse(live.manifest) as DeployManifest) : null;
  const changed = manifest?.subdomains && !oldSubdomainsServed ? live : null;
  if (changed && manifest) {
    const { subdomains: _removed, ...rest } = manifest;
    await tx
      .update(deployments)
      .set({ manifest: JSON.stringify(rest) })
      .where(eq(deployments.id, changed.id));
  }
  await recordProjectAuditEvent(tx, {
    projectId: project.id,
    actor,
    action: 'domain_removed',
    details: { hostname, ...(changed ? { subdomainsDisabledIn: changed.id } : {}) },
  });
  await markDomainsChanged(tx, project.id);
  await publishProjectRoutesLocked(
    env,
    tx,
    project,
    await resolveProjectZeroTrustRoutingForPublication(tx, project.id),
    { ...everyRoute(), oldSubdomainsServed },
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
  requests: CfFetchOptions,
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
    if (route?.projectId !== projectId || route.projectDomain?.hostname !== hostname) {
      return;
    }
    await lockZeroTrustConfiguration(tx, 'shared');
    await requireSettledProject(tx, project);
    await publishWithoutDomain(env, tx, project, {
      hostname,
      oldSubdomainsServed: route.subdomains === true,
      actor: SYSTEM_ACTOR,
    });
  });
  // Another project may have the domain now, and its DNS records and routes with it.
  if (!domain) {
    await deleteRemovedDomainTraffic(env, db, { id: zoneId, name: hostname }, requests);
  }
  return true;
}

export type ProjectDomainStatus = Readonly<{
  hostname: string;
  setup: ProjectDomainSetup;
  oldSubdomains: string | null;
  /** The live deployment has `routing.subdomains`. */
  subdomains: boolean;
  state: ProjectDomainState;
}>;

/** The project domain and the state of its setup, or null. Reads only the database. */
export async function projectDomainStatus(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<ProjectDomainStatus | null> {
  const domain = (await getDomainsByProjectId(db, project.id)).find(({ zone_setup }) => zone_setup);
  if (!domain?.zone_setup) {
    return null;
  }
  const described = await describeProject(env, db, project);
  return {
    hostname: domain.hostname,
    setup: domain.zone_setup,
    oldSubdomains: described.oldSubdomains,
    subdomains: described.subdomains,
    state: stateOf(described, domain),
  };
}
