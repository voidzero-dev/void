import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { retry } from '@void/deploy-core/async';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import type { ProjectDomainCheckResponses } from '@void/platform';
import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { DEFAULT_RATE_LIMIT_SECONDS } from './cloudflare-read-budget-store.ts';
import { busyWait, PlatformBusyError } from './cloudflare-read-budget.ts';
import { CUSTOM_HOSTNAME_SHAPE } from './custom-domain-verification.ts';
import {
  createProjectDomain,
  deleteDomain,
  deploymentSubdomains,
  getActiveDeployment,
  getDomain,
  getDomainByHostname,
  getDomainsByProjectId,
  getProject,
  getProjectBySlug,
  getRoutedDeployment,
  projectDomainOf,
  setPlatformSubdomains,
} from './db.ts';
import type { Db, DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { isDatabaseRestore } from './migrations/database-restore.ts';
import { platformAddresses } from './platform-addresses.ts';
import { installationAdminActor, recordProjectAuditEvent } from './project-audit.ts';
import { domainHasRecords, ProjectDomainError } from './project-domain-error.ts';
import {
  createProjectDomainTraffic,
  deleteProjectDomainTraffic,
  findProjectDomainZone,
  finishProjectDomainTraffic,
  inspectProjectDomainTraffic,
  isAtSetupStep,
  lockProjectWithDomain,
  PROJECT_DOMAIN_PERMISSIONS,
  projectDomainTrafficIsReady,
  requireProjectDomainPermissions,
  scheduleProjectDomainCleanup,
} from './project-domain-traffic.ts';
import type {
  DeletedProjectDomainTraffic,
  ProjectDomainTraffic,
} from './project-domain-traffic.ts';
import type { CfFetchOptions } from './provisioning/cloudflare-api.ts';
import type { DomainRequestLimit } from './provisioning/domain-request-limit.ts';
import { domainRouteKey, servesPlatformSubdomains } from './routing.ts';
import { domains, projects, projectZeroTrust } from './schema.ts';
import type { ProjectDomainSetup } from './schema.ts';
import type { Deployment, Domain, Project } from './types.ts';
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
  projectDomainLimit,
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
  if (isDatabaseRestore(running)) {
    return `The database of ${slug} is being restored. Try again when the restore ends, usually within 10 minutes.`;
  }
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
  const domainLimit = await projectDomainLimit(db, project, { projectDomain: true });
  if (domainLimit && domainLimit.count >= domainLimit.limit) {
    throw new ProjectDomainError(
      409,
      'domain_limit_reached',
      `A ${domainLimit.protectedProject ? 'protected ' : ''}project with a separate domain can have at most ${domainLimit.limit} domains${domainLimit.protectedProject ? '' : ' on this platform'}, and ${project.slug} has ${domainLimit.count} already. Remove one first.`,
    );
  }
  return null;
}

function projectIsBeingDeleted({ slug }: Project): ProjectDomainError {
  return new ProjectDomainError(409, 'project_deleting', `${slug} is being deleted.`);
}

/**
 * Change something for a domain while nobody can remove it, assign it again or delete its project.
 * `work` doesn't run when the setup started again or went past the step in `expected`. It runs again
 * when Workers KV fails, because KV takes one write a second per key and the caller may have just
 * written the same routes.
 */
async function changeAssignment(
  db: Db,
  { id, hostname, project_id: projectId }: Domain,
  expected: ProjectDomainSetup,
  work: (tx: Db, project: Project) => Promise<void>,
): Promise<void> {
  await retry(
    () =>
      db.transaction(async (tx) => {
        const project = await lockProjectWithDomain(tx, projectId, hostname);
        const setup = (await getDomain(tx, id))?.zone_setup;
        if (!project || !setup) {
          throw removedDuringStep(hostname);
        }
        if (project.status === 'deleting') {
          throw projectIsBeingDeleted(project);
        }
        if (setup.revision !== expected.revision || setup.step !== expected.step) {
          return;
        }
        await lockZeroTrustConfiguration(tx, 'shared');
        await work(tx, project);
      }),
    { delays: [1100], retryOn: (error) => !(error instanceof ProjectDomainError) },
  );
}

/**
 * Publish the domain's route and that of its project, unless both are current. Access writes the
 * routes of a project with many domains over several hours, and the domain can't wait for that: its
 * next steps send traffic to it.
 */
async function publishProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
  setup: ProjectDomainSetup,
): Promise<void> {
  const { hostname } = domain;
  await changeAssignment(db, domain, setup, async (tx, project) => {
    const routing = await resolveProjectZeroTrustRoutingForPublication(tx, project.id);
    if (!(await projectRoutesAreCurrent(env, tx, project, routing, { hostname }))) {
      await publishProjectRoutesLocked(env, tx, project, routing, { ...everyRoute(), hostname });
    }
  });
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
  /** The live deployment has `routing.subdomains`. Without it, no subdomains are served. */
  subdomains: boolean;
  /** `*.<slug>.<platform domain>` is served as before until the domain is active. */
  oldSubdomainsServed: boolean;
}>;

function changedSinceReview(hostname: string): ProjectDomainError {
  return new ProjectDomainError(
    409,
    'preview_changed',
    `The project or its domain ${hostname} is different from what you reviewed. Void changed nothing.`,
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
  project: Readonly<{ id: string; slug: string }>;
  hostname: string;
  /** `*.<slug>.<platform domain>`, or null on a platform without a domain. */
  oldSubdomains: string | null;
  /** The DNS records and Workers routes that don't exist yet. */
  creates: ReadonlyArray<ProjectDomainTraffic>;
  /** The project already has the domain, and the domain passed the HTTPS check. */
  active: boolean;
  /** The setup of `state.assignment`. Each `continueProjectDomain` for it needs the `revision`. */
  setup: ProjectDomainSetup | null;
  state: ProjectDomainState;
}>;

type DescribedProject = Pick<ProjectDomainPlan, 'project' | 'oldSubdomains' | 'state'>;

/** What an administrator sees of a project with `domain`, or of one that gets a domain. */
async function describeProject(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
  domain: Domain | null,
): Promise<DescribedProject> {
  const isProtected = (await getProjectZeroTrustState(db, project.id))?.desired_protected ?? false;
  const oldSubdomains = platformProjectSubdomains(project, readPlatformApplication(env));
  // The deletion of a project starts with its routes.
  const subdomains = deploymentSubdomains(
    project.status === 'deleting' ? null : await getRoutedDeployment(db, project),
  );
  return {
    project: { id: project.id, slug: project.slug },
    oldSubdomains,
    state: {
      project: project.id,
      assignment: domain?.id ?? null,
      protected: isProtected,
      subdomains: subdomains.enabled,
      oldSubdomainsServed:
        oldSubdomains !== null &&
        servesPlatformSubdomains(subdomains, domain && projectDomainOf([domain])),
    },
  };
}

/** Why something failed, for an administrator, without the body of Cloudflare's response. */
function describeFailure(env: ApiEnv['Bindings'], error: unknown): string {
  if (error instanceof CloudflareApiError) {
    if (error.status === 429) {
      return "Cloudflare limits the platform's requests right now";
    }
    const reasons = error.messages.map(({ message }) => message.replace(/\.$/, '')).join(', ');
    return `Cloudflare returned HTTP ${error.status}${reasons ? `: ${reasons}` : ''}`;
  }
  return (error instanceof Error ? error.message : String(error))
    .replaceAll(env.CF_API_TOKEN, '[redacted]')
    .slice(0, 500)
    .replace(/\.$/, '');
}

/** Read from Cloudflare before anything is saved. Any other failure can be temporary. */
async function check<T>(
  env: ApiEnv['Bindings'],
  hostname: string,
  ask: () => Promise<T>,
): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof ProjectDomainError) {
      throw error;
    }
    console.error('[project-domain] check failed', { hostname, error });
    const wait =
      error instanceof CloudflareApiError && error.status === 429
        ? ` in ${busyWait((error.retryAfterMs ?? DEFAULT_RATE_LIMIT_SECONDS * 1000) / 1000)}`
        : '';
    throw new ProjectDomainError(
      503,
      'check_failed',
      `${hostname} couldn't be checked: ${describeFailure(env, error)}. Nothing changed. Try again${wait}.`,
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
  const { zone, creates } = await check(env, hostname, async () => {
    const visible = await findProjectDomainZone(env, hostname);
    if (!visible) {
      throw new ProjectDomainError(
        409,
        'zone_not_found',
        `${hostname} is not an active domain in the platform's Cloudflare account, or the platform's runtime token has no access to it. Add the domain to the account. If Cloudflare is paused for the domain, turn it on again. Then give the token these permissions for the domain: ${PROJECT_DOMAIN_PERMISSIONS.join(', ')}.`,
        { permissions: PROJECT_DOMAIN_PERMISSIONS },
      );
    }
    await requireProjectDomainPermissions(env, visible);
    const traffic = await inspectProjectDomainTraffic(env, visible);
    if (traffic.conflicts.length > 0) {
      throw domainHasRecords(hostname, traffic.conflicts);
    }
    return { zone: visible, creates: traffic.creates };
  });
  return db.transaction(async (tx) => {
    // An assignment waits until a deletion for an earlier one is done. A plan changes nothing.
    const project = await lockProjectWithDomain(
      tx,
      found.id,
      input.expected ? hostname : undefined,
    );
    if (!project || project.status === 'deleting') {
      throw projectIsBeingDeleted(found);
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
    // A domain that was deleted at Cloudflare and added again has a new zone and certificate. Nothing
    // that belongs to the old assignment may act on it, so it gets another one.
    const current = existing?.cf_hostname_id === zone.id ? existing : null;
    let assigned = existing;
    if (input.expected) {
      requireExpectedState(
        hostname,
        input.expected,
        (await describeProject(env, tx, project, existing)).state,
      );
      if (current?.zone_setup) {
        const setup: ProjectDomainSetup = {
          ...current.zone_setup,
          revision: current.zone_setup.revision + 1,
          step: 'access',
          error: null,
        };
        await saveSetup(tx, current.id, setup);
        assigned = { ...current, zone_setup: setup };
      } else {
        if (existing) {
          await endAssignment(tx, existing);
        }
        assigned = await createProjectDomain(tx, project.id, hostname, zone.id);
        await scheduleProjectDomainCleanup(tx, assigned);
        await recordProjectAuditEvent(tx, {
          projectId: project.id,
          actor: installationAdminActor(input.actorUserId),
          action: 'domain_assigned',
          details: { hostname },
        });
      }
      await markDomainsChanged(tx, project.id);
    }
    return {
      ...(await describeProject(env, tx, project, assigned)),
      hostname,
      creates,
      active: current?.zone_setup ? current.zone_setup.activatedAt !== null : false,
      setup: assigned?.zone_setup ?? null,
    };
  });
}

/** Delete the row of an assignment. Its cleanup job then deletes what Cloudflare has for it. */
async function endAssignment(db: DbOrTx, domain: Domain): Promise<void> {
  await deleteDomain(db, domain.id);
  await scheduleProjectDomainCleanup(db, domain);
}

async function saveSetup(db: DbOrTx, domainId: string, setup: ProjectDomainSetup): Promise<void> {
  await db.update(domains).set({ zone_setup: setup }).where(eq(domains.id, domainId));
}

/**
 * Save the result of the step in `setup`. Returns false, and saves nothing, if the setup went past the
 * step or started again meanwhile.
 * If the assignment ended during the step, this fails, and its cleanup job deletes what the step
 * created.
 */
async function saveStep(
  db: Db,
  domain: Domain,
  setup: ProjectDomainSetup,
  step: ProjectDomainSetup['step'],
  error: string | null,
): Promise<boolean> {
  const saved = await db
    .update(domains)
    .set({
      zone_setup: sql`${domains.zone_setup} || ${JSON.stringify({ step, error })}::jsonb`,
    })
    .where(isAtSetupStep(domain.id, setup))
    .returning({ id: domains.id });
  if (saved.length === 0 && !(await getDomain(db, domain.id))) {
    throw removedDuringStep(domain.hostname);
  }
  return saved.length > 0;
}

function removedDuringStep(hostname: string): ProjectDomainError {
  return new ProjectDomainError(
    404,
    'domain_not_found',
    `${hostname} was removed during this step.`,
  );
}

/** One run of the setup of an assignment, as a client got it from the platform. */
export type ProjectDomainSetupRun = Readonly<{
  /** The ID from `ProjectDomainState`. */
  assignment: string;
  /** The `revision` from `ProjectDomainSetup`. */
  revision: number;
}>;

/**
 * Run the next setup step of a domain: Access and the project's routes, then DNS records and Workers
 * routes. The domain gets no traffic before Access and the routes are ready. A failure is saved with
 * the domain, and the hourly job runs that step again.
 *
 * The last step is the HTTPS check. Cloudflare can take a day to issue the certificate, and only a
 * request from outside shows whether it works. So the caller requests the domain and passes the
 * `responses`. Without them, this step doesn't run.
 *
 * Every write compares the assignment, the run and the step with the database under a lock. So a step
 * can't change a later assignment or a setup that started again. If the setup started again, or if
 * `responses` are for a step that is over, this changes nothing and returns the current status.
 */
export async function continueProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  { assignment, revision }: ProjectDomainSetupRun,
  responses: ProjectDomainCheckResponses | null = null,
  requests: CfFetchOptions = {},
): Promise<ProjectDomainStatus> {
  const { domain, setup } = await getAssignment(db, hostname, assignment);
  if (setup.revision === revision && (!responses || setup.step === 'https')) {
    await runSetupStep(env, db, domain, setup, responses, requests);
  }
  const project = await getProject(db, domain.project_id);
  const status = project && (await projectDomainStatus(env, db, project));
  if (status?.state.assignment !== assignment) {
    throw removedDuringStep(hostname);
  }
  return status;
}

async function getAssignment(
  db: Db,
  hostname: string,
  assignment: string,
): Promise<Readonly<{ domain: Domain; setup: ProjectDomainSetup }>> {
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
  return { domain, setup: domain.zone_setup };
}

/**
 * Whether `continueProjectDomain` would change the setup. False if the setup started again, or if it
 * waits for `responses` that the caller doesn't have. This throws the reason if the HTTPS check
 * fails.
 */
export async function changesProjectDomainSetup(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  { assignment, revision }: ProjectDomainSetupRun,
  responses: ProjectDomainCheckResponses | null,
): Promise<boolean> {
  const { domain, setup } = await getAssignment(db, hostname, assignment);
  if (setup.revision !== revision || setup.step === 'done') {
    return false;
  }
  if (setup.step !== 'https') {
    return !responses;
  }
  if (!responses) {
    return false;
  }
  let passes = false;
  await afterHttpsCheck(env, db, domain, setup, responses, async () => {
    passes = true;
  });
  return passes;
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
      await activateProjectDomain(env, db, domain, setup, responses);
    }
    return;
  }
  try {
    if (step === 'access') {
      await settleProjectDomains(env, db, domain.project_id);
      await publishProjectDomain(env, db, domain, setup);
    } else {
      await createProjectDomainTraffic(env, db, domain, setup, requests);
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
    const message = `${failure.message}${conflicts}`.slice(0, 700);
    if (await saveStep(db, domain, setup, step, message)) {
      throw failure;
    }
    // Nothing tries this step again, so the caller gets the current status instead of the failure.
    return;
  }
  const next = step === 'access' ? 'dns' : setup.activatedAt === null ? 'https' : 'done';
  await saveStep(db, domain, setup, next, null);
}

/** The error of a setup step. Its message is also saved, so it's the same after a reload. */
function stepFailure(env: ApiEnv['Bindings'], hostname: string, error: unknown): Error {
  if (error instanceof ProjectDomainError || error instanceof ZeroTrustUnavailableError) {
    return error;
  }
  console.error('[project-domain] step failed', { hostname, error });
  return new ProjectDomainError(
    502,
    'project_domain_step_failed',
    `This step failed: ${describeFailure(env, error)}. The completed steps are saved. The platform tries this step again every hour.`,
    undefined,
    { cause: error },
  );
}

/**
 * Whether the domain and its subdomains reach this installation, not a server that the domain used
 * before. A response that the client could read has to say so. In place of a response that it couldn't
 * read, this checks everything at Cloudflare that such a response depends on.
 */
async function respondsFromPlatform(
  env: ApiEnv['Bindings'],
  db: Db,
  { project_id: projectId, hostname, cf_hostname_id: zoneId }: Domain,
  { domain, subdomain }: ProjectDomainCheckResponses,
): Promise<boolean> {
  const results = [domain, subdomain];
  const fromPlatform = results.every(
    (response) =>
      response === 'unreadable' ||
      (response.installationId === installationId(env) && response.hostname === hostname),
  );
  if (!fromPlatform || !results.includes('unreadable')) {
    return fromPlatform;
  }
  // The client can't read the response behind the sign-in of a protected project, or before the
  // first deployment, which creates the route.
  const project = await getProject(db, projectId);
  return (
    (!project?.active_deployment_id ||
      (await getProjectZeroTrustState(db, projectId))?.desired_protected === true) &&
    (await check(env, hostname, () =>
      projectDomainTrafficIsReady(env, { id: zoneId, name: hostname }),
    ))
  );
}

/**
 * Run `work` if the domain passes the HTTPS check, and fail if it doesn't. Neither happens when the
 * setup started again during the check, because the result says nothing about the new one.
 */
async function afterHttpsCheck(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
  setup: ProjectDomainSetup,
  responses: ProjectDomainCheckResponses,
  work: (tx: Db, project: Project) => Promise<void>,
): Promise<void> {
  const passed = await respondsFromPlatform(env, db, domain, responses);
  await changeAssignment(db, domain, setup, async (tx, project) => {
    if (!passed) {
      throw new ProjectDomainError(
        409,
        'https_check_failed',
        `${domain.hostname} responds over HTTPS, but the response isn't from this Void platform. DNS changes can take a few minutes.`,
      );
    }
    await requireSettledProject(tx, project);
    await work(tx, project);
  });
}

/** The domain passed the HTTPS check, so redirect the old subdomains to it. */
async function activateProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
  setup: ProjectDomainSetup,
  responses: ProjectDomainCheckResponses,
): Promise<void> {
  await afterHttpsCheck(env, db, domain, setup, responses, async (tx, project) => {
    await saveSetup(tx, domain.id, {
      ...setup,
      step: 'done',
      error: null,
      activatedAt: new Date().toISOString(),
    });
    await stopServingPlatformSubdomains(tx, project);
    await publishProjectRoutesLocked(
      env,
      tx,
      project,
      await resolveProjectZeroTrustRoutingForPublication(tx, project.id),
      everyRoute(),
    );
  });
}

/**
 * From now on, the live deployment has its subdomains only on the project's domain. The deployment
 * remembers it, because nobody checks the certificate for `*.<slug>.<platform domain>` while the
 * domain is active. Any platform version can remove the domain afterwards.
 */
async function stopServingPlatformSubdomains(tx: Db, project: Project): Promise<void> {
  const live = await getRoutedDeployment(tx, project);
  if (live && deploymentSubdomains(live).onPlatformDomain) {
    await setPlatformSubdomains(tx, live.id, false);
  }
}

/**
 * Publish the routes and Access again if they aren't what the project's domains and live deployment
 * need. This fails while a deployment runs: it decides what the project needs next.
 */
async function repairProjectDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<void> {
  const published = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    if (!project || project.status === 'deleting') {
      return true;
    }
    await requireSettledProject(tx, project);
    return (
      (await projectRoutesAreCurrent(
        env,
        tx,
        project,
        await resolveProjectZeroTrustRouting(tx, projectId),
      )) && (await accessListsProjectDomains(env, tx, project))
    );
  });
  if (!published) {
    await markDomainsChanged(db, projectId);
    await settleProjectDomains(env, db, projectId);
  }
}

const continueSetup = (
  env: ApiEnv['Bindings'],
  db: Db,
  { hostname, id: assignment }: Domain,
  { revision }: ProjectDomainSetup,
  requests: DomainRequestLimit,
) => continueProjectDomain(env, db, hostname, { assignment, revision }, null, requests.options);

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
  requests.startStep();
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
      if (setup?.step === 'access' || setup?.step === 'dns') {
        if (requests.ended || setups === SETUPS_PER_RUN) {
          continue;
        }
        setups += 1;
        await requests.forDomain(async () => {
          const { setup: next } = await continueSetup(env, db, domain, setup, requests);
          if (next.step === 'dns') {
            await continueSetup(env, db, domain, setup, requests);
          }
        });
      } else {
        await repairProjectDomains(env, db, projectId);
      }
    } catch (error) {
      console.warn('[project-domain] hourly job did not finish', { hostname, error });
    }
  }
}

export type ProjectDomainRemoval = Readonly<{
  hostname: string;
  /** The project that had it. */
  removedFrom: ProjectDomainPlan['project'];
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

type ProjectDomainRemovalPlan = Pick<ProjectDomainRemoval, 'removedFrom' | 'oldSubdomains'> &
  Pick<ProjectDomainPlan, 'state'>;

const removalOf = ({
  project,
  oldSubdomains,
  state,
}: DescribedProject): ProjectDomainRemovalPlan => ({
  removedFrom: project,
  oldSubdomains: state.subdomains ? oldSubdomains : null,
  state,
});

/**
 * For a removal. If no project has the domain, there is nothing to remove: each assignment has a
 * cleanup job for what it had at Cloudflare.
 */
function domainHasNoProject(hostname: string): ProjectDomainError {
  return new ProjectDomainError(404, 'domain_not_found', `No project uses ${hostname}.`);
}

function notAProjectDomain(hostname: string, { slug }: Project): ProjectDomainError {
  return new ProjectDomainError(
    409,
    'not_a_project_domain',
    `${hostname} is a custom domain of ${slug}. Remove it with: void domain delete ${hostname} --project ${slug}`,
  );
}

/** The project that has the domain and what happens to its old subdomains. Changes nothing. */
export async function planProjectDomainRemoval(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
): Promise<ProjectDomainRemovalPlan> {
  const domain = await getDomainByHostname(db, hostname);
  const project = domain && (await getProject(db, domain.project_id));
  if (!project) {
    throw domainHasNoProject(hostname);
  }
  if (!domain.zone_setup) {
    throw notAProjectDomain(hostname, project);
  }
  return removalOf(await describeProject(env, db, project, domain));
}

/**
 * Remove a domain from its project. The order is: the domain's route, the project's route, Access,
 * then Workers routes and DNS records.
 *
 * If the old subdomains were redirected, they stay disabled until the next deploy or rollback with
 * `routing.subdomains` checks their certificate.
 *
 * `expected` is the `state` that the administrator confirmed.
 */
export async function removeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  hostname: string,
  expected: ProjectDomainState,
  actorUserId: string | null,
): Promise<ProjectDomainRemoval> {
  const domain = await getDomainByHostname(db, hostname);
  if (!domain) {
    throw domainHasNoProject(hostname);
  }
  const { removedFrom, oldSubdomains, state, projectIsDeleting } = await closeProjectDomain(
    env,
    db,
    domain,
    expected,
    actorUserId,
  );
  const unfinished: Array<string> = [];
  if (!projectIsDeleting) {
    await settleAccess(env, db, removedFrom.id).catch((error: unknown) => {
      // The project is marked, so the hourly Zero Trust repair finishes it.
      console.error('[project-domain] Access still lists a removed domain', { hostname, error });
      unfinished.push(`Access: ${describeFailure(env, error)}`);
    });
  }
  let deleted: DeletedProjectDomainTraffic | null = null;
  try {
    // If this deletes nothing, the DNS records and routes belong to a new assignment.
    deleted = (await deleteProjectDomainTraffic(env, db, {
      id: domain.cf_hostname_id,
      name: hostname,
    })) ?? { routes: 0, records: 0 };
  } catch (error) {
    unfinished.push(`DNS records and Workers routes: ${describeFailure(env, error)}`);
  }
  return {
    hostname,
    removedFrom,
    oldSubdomains,
    oldSubdomainsServed: state.oldSubdomainsServed,
    deleted,
    unfinished,
  };
}

async function closeProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  { id, project_id: projectId, hostname }: Domain,
  expected: ProjectDomainState,
  actorUserId: string | null,
): Promise<ProjectDomainRemovalPlan & Readonly<{ projectIsDeleting: boolean }>> {
  return db.transaction(async (tx) => {
    const project = await lockProjectWithDomain(tx, projectId, hostname);
    const domain = await getDomain(tx, id);
    if (!project || !domain) {
      throw changedSinceReview(hostname);
    }
    if (!domain.zone_setup) {
      throw notAProjectDomain(hostname, project);
    }
    // If the deletion of the project stopped halfway, don't publish the routes that it deleted. When
    // someone runs it again, it deletes the rest, also at Access.
    const projectIsDeleting = project.status === 'deleting';
    await lockZeroTrustConfiguration(tx, 'shared');
    if (!projectIsDeleting) {
      await requireSettledProject(tx, project);
    }
    const described = await describeProject(env, tx, project, domain);
    // A removal doesn't show whether the project is protected.
    const { protected: _protected, ...shown } = described.state;
    requireExpectedState(hostname, expected, shown);
    if (domain.zone_setup.activatedAt) {
      // Again, because an older platform version can have made the live deployment since then.
      await stopServingPlatformSubdomains(tx, project);
    }
    await endAssignment(tx, domain);
    await recordProjectAuditEvent(tx, {
      projectId,
      actor: installationAdminActor(actorUserId),
      action: 'domain_removed',
      details: { hostname },
    });
    await env.ROUTING.delete(domainRouteKey(hostname));
    if (!projectIsDeleting) {
      await markDomainsChanged(tx, projectId);
      await publishProjectRoutesLocked(
        env,
        tx,
        project,
        await resolveProjectZeroTrustRoutingForPublication(tx, projectId),
        everyRoute(),
      );
    }
    return { ...removalOf(described), projectIsDeleting };
  });
}

/**
 * One run of the cleanup job of an assignment that ended. An older platform version removes a domain
 * without its DNS records and Workers routes, and leaves the redirect in the project's route. So
 * this publishes the routes that the project needs now, whichever domain it has.
 */
export async function cleanUpRemovedProjectDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  {
    projectId,
    ...traffic
  }: Readonly<{ projectId: string }> & Parameters<typeof finishProjectDomainTraffic>[2],
  requests: CfFetchOptions,
): Promise<void> {
  await repairProjectDomains(env, db, projectId);
  await finishProjectDomainTraffic(env, db, traffic, requests);
}

export type ProjectDomainStatus = Readonly<{
  hostname: string;
  setup: ProjectDomainSetup;
  oldSubdomains: string | null;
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
  const { oldSubdomains, state } = await describeProject(env, db, project, domain);
  return { hostname: domain.hostname, setup: domain.zone_setup, oldSubdomains, state };
}
