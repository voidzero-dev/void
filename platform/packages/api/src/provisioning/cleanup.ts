import { deleteVectorizeIndex } from '@void/deploy-cloudflare/api';
import { mapPool, sleep } from '@void/deploy-core/async';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import {
  sql as drizzleSql,
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  not,
  notInArray,
  or,
} from 'drizzle-orm';
import { Context } from 'hono';
import { aiLoggingKey } from '../ai-logging-policy.ts';
import { deleteProjectAssets, deleteWorkerBundle } from '../assets.ts';
import { deleteDispatchScript, dispatchScriptCleanupJob } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { DEFAULT_DISPATCH_NAMESPACE } from '../constants.ts';
import { clearCronScheduler } from '../cron-scheduler-client.ts';
import {
  TERMINAL_DEPLOYMENT_STATUSES,
  deleteProjectCascade,
  cleanupJobsForResource,
  enqueueProjectCleanupJobs,
  deleteProjectEmailDestinations,
  getActiveDeployment,
  getPendingDeploymentOperation,
  getDomainsByProjectId,
  getProject,
  getProjectDomain,
  getProjectResources,
  getUser,
  routedDeploymentManifest,
  terminateBuildsForProject,
} from '../db.ts';
import type { Db, ProjectCleanupJobInput } from '../db.ts';
import { runRetiredDeploymentCleanup } from '../deploy/retired-deployment.ts';
import { drainProjectEmailAdmissions } from '../email/admission.ts';
import { emailDomainRoutes, emailZoneConnections } from '../email/connection-schema.ts';
import { requestEmailDomainRemove, runEmailOperation } from '../email/connection-service.ts';
import { removeSharedEmailRecipients } from '../email/shared-recipient-service.ts';
import type { ApiEnv } from '../env.ts';
import { cancelContainerBuildDos } from '../github/cancel-builds.ts';
import { generateId } from '../id.ts';
import { isStoppedDatabaseRestore } from '../migrations/database-restore.ts';
import { getLegacyProjectWorkerName, getProjectDeploymentWorkerName } from '../naming.ts';
import { requireProjectCapability } from '../project-access.ts';
import { recordProjectAuditEvent, SYSTEM_ACTOR } from '../project-audit.ts';
import type { ProjectAuditActor } from '../project-audit.ts';
import {
  deleteProjectDomainTraffic,
  lockProjectWithDomain,
  projectDomainCleanupJob,
} from '../project-domain-traffic.ts';
import { cleanUpRemovedProjectDomain } from '../project-domain.ts';
import {
  deleteProjectIngress,
  projectIngressCleanup,
  projectIngressCleanupJob,
} from '../project-ingress.ts';
import { CLOSED_PROXY_TOKEN_STATE, proxyTokenStateKey } from '../proxy-token.ts';
import { projectAnalyticsOffKey } from '../routing-records.ts';
import { projectRouteKeys, projectUsageBlockKey } from '../routing.ts';
import { deleteProjectSandboxSnapshots } from '../sandbox-snapshots.ts';
import {
  deployments as deploymentsTable,
  domains,
  projectCleanupJobs,
  projectOwnershipPeriods,
  projects as projectsTable,
} from '../schema.ts';
import { cancelProjectSecurityScans } from '../security/scheduler.ts';
import { getCurrentBillingPeriodStart } from '../tiers.ts';
import type { Build, DeployManifest, Project, ProjectOwnershipPeriod, Resource } from '../types.ts';
import { METERED_USAGE_KINDS } from '../usage-metered.ts';
import { cleanupProjectZeroTrust } from '../zero-trust/project.ts';
import {
  deleteAiSearchNamespaceStep,
  deleteArtifactsNamespaceStep,
  deleteCustomHostname,
  deleteHyperdrive,
  deleteR2BucketStep,
  ignoreMissingCloudflareObject,
  revokeArtifactsTokensStep,
} from './cloudflare-api.ts';
import type { NamespaceCleanupStep } from './cloudflare-api.ts';
import {
  deleteContainerApplicationIdempotent,
  findContainerApplication,
  perDeployContainerApplicationName,
} from './containers.ts';
import { queueCustomDomainRouteDeletion, syncCustomDomainRoute } from './custom-domain-routes.ts';
import { DomainRequestLimit } from './domain-request-limit.ts';
import { deleteManagedDurableObject, finishDurableObjectDeletion } from './durable-objects.ts';
import { runEmailDestinationCleanup } from './email-destination-cleanup.ts';
import { deleteProjectPipeline } from './pipelines.ts';
import { RESOURCE_DRIVERS } from './resource-drivers.ts';
import { RouterRoutes } from './router-routes.ts';
import { deleteSandboxController, isManagedSandbox } from './sandbox-controller.ts';
import { deleteManagedWorkflow } from './workflows.ts';

function deleteCloudflareResource(
  accountId: string,
  apiToken: string,
  resource: Pick<Resource, 'type' | 'cf_id'>,
): Promise<void> {
  const resourceType = resource.type;

  switch (resourceType) {
    case 'ai-search':
      throw new Error('AI Search namespaces are deleted by ai-search-namespace cleanup jobs.');
    case 'vectorize':
      return deleteVectorizeIndex(platformCloudflareApi(apiToken), accountId, resource.cf_id);
    case 'pipeline':
      return deleteProjectPipeline({ accountId, apiToken }, resource.cf_id);
    case 'hyperdrive':
      return deleteHyperdrive(accountId, apiToken, resource.cf_id);
    case 'workflow':
    case 'durable-object':
      throw new Error('Durable Object deletion requires project ownership verification.');
    case 'container':
      return deleteContainerApplicationIdempotent(accountId, apiToken, resource.cf_id);
    default:
      return RESOURCE_DRIVERS[resourceType].delete({ accountId, apiToken }, resource.cf_id);
  }
}

function cleanupJob(
  projectId: string,
  kind: ProjectCleanupJobInput['kind'],
  target: string,
  payload: Record<string, string>,
): ProjectCleanupJobInput {
  return { project_id: projectId, kind, target: `${kind}:${projectId}:${target}`, payload };
}

function jobValue(job: ProjectCleanupJobInput, key: string): string {
  const value = job.payload[key];
  if (!value) {
    throw new Error(`Project cleanup job ${job.target} is missing ${key}`);
  }
  return value;
}

/**
 * The workers.dev ingress Worker and alias of a project; none on a platform
 * without workers.dev. Its name carries the project id, which is never reused,
 * so a failed delete never keeps the project row.
 */
function projectIngressJobs(
  env: ApiEnv['Bindings'],
  projectId: string,
  project: Pick<Project, 'slug'>,
): Array<ProjectCleanupJobInput> {
  const ingress = projectIngressCleanup(env, { id: projectId, slug: project.slug });
  return ingress ? [projectIngressCleanupJob(ingress)] : [];
}

// Kinds the scheduled retry runner executes. Rows of any other kind stay in the
// table untouched, so a job kind added by a newer platform version survives a
// rollback and never fills the retry batch.
const RETRYABLE_CLEANUP_JOB_KINDS = [
  'cf-resource',
  'worker',
  'worker-bundle',
  'retired-deployment',
  'durable-object-storage',
  'project-assets',
  'routing-key',
  'routing-put',
  'cron',
  'custom-domain-route',
  'custom-hostname',
  'project-ingress',
  'project-domain',
] as const satisfies ReadonlyArray<ProjectCleanupJobInput['kind']>;

/**
 * Kinds that run in bounded steps and only from the scheduled runner, one step per run, so their
 * Cloudflare calls stay within the runtime token's background share. Teardown and transfers queue
 * them instead of running them inline.
 */
const STEPPED_CLEANUP_JOB_KINDS = [
  'artifacts-namespace',
  'artifacts-tokens',
  'ai-search-namespace',
] as const satisfies ReadonlyArray<ProjectCleanupJobInput['kind']>;
const steppedCleanupJobKinds: ReadonlySet<string> = new Set(STEPPED_CLEANUP_JOB_KINDS);

/**
 * An R2 bucket is emptied in steps too. It keeps the `cf-resource` kind, so jobs that earlier
 * versions queued, and could never finish, are the same jobs.
 */
const isR2BucketJob = (job: ProjectCleanupJobInput) =>
  job.kind === 'cf-resource' && job.payload.type === 'r2';
const r2BucketJobFilter = drizzleSql`(${projectCleanupJobs.kind} = 'cf-resource' AND ${projectCleanupJobs.payload}->>'type' = 'r2')`;

/** Until an assignment ends, its job has nothing to do and must not take a place. */
const assignedProjectDomainJobFilter = drizzleSql`(${projectCleanupJobs.kind} = 'project-domain' AND EXISTS (
  SELECT 1 FROM ${domains} WHERE ${domains.id} = ${projectCleanupJobs.payload}->>'assignment'
))`;

/** Seconds between attempts to delete a bucket that waits for an unfinished multipart upload. */
const R2_UNFINISHED_UPLOAD_RETRY_SECONDS = 60 * 60;

/** A stepped job that is not finished: its next payload and when to run the next step. */
type UnfinishedCleanupJob = Readonly<{ payload: Record<string, string>; retryInSeconds: number }>;

function namespaceJobProgress(
  job: ProjectCleanupJobInput,
  step: NamespaceCleanupStep,
): UnfinishedCleanupJob | undefined {
  const namespace = jobValue(job, 'namespace');
  switch (step.state) {
    case 'done':
      return undefined;
    case 'continue':
      return { payload: { namespace, cursor: step.cursor }, retryInSeconds: 0 };
    case 'wait':
      // Cloudflare is still deleting the contents; list them again on a later run.
      return { payload: { namespace }, retryInSeconds: 120 };
  }
}

/** The jobs that delete what Cloudflare has for a domain. */
const DOMAIN_CLEANUP_JOB_KINDS: ReadonlySet<string> = new Set([
  'custom-hostname',
  'custom-domain-route',
  'project-domain',
]);

/** A deletion by a user has no limit. */
const forDomain = <T>(limit: DomainRequestLimit | undefined, work: () => Promise<T>): Promise<T> =>
  limit ? limit.forDomain(work) : work();

const jobZone = (job: ProjectCleanupJobInput) => ({
  id: jobValue(job, 'zoneId'),
  name: jobValue(job, 'hostname'),
});

/** Runs a job, or one step of a stepped job; returns what is left of an unfinished one. */
async function executeCleanupJob(
  env: ApiEnv['Bindings'],
  db: Db,
  job: ProjectCleanupJobInput,
  domainRequests?: DomainRequestLimit,
): Promise<UnfinishedCleanupJob | undefined> {
  switch (job.kind) {
    case 'cf-resource':
      if (job.payload.type === 'durable-object' || job.payload.type === 'workflow') {
        const remove =
          job.payload.type === 'workflow' ? deleteManagedWorkflow : deleteManagedDurableObject;
        await remove(env, job.project_id, {
          cf_id: jobValue(job, 'cfId'),
          binding_name: jobValue(job, 'className'),
          metadata: JSON.parse(jobValue(job, 'metadata')) as Record<string, unknown>,
        });
        return;
      }
      if (isR2BucketJob(job)) {
        const step = await deleteR2BucketStep(
          env.CF_ACCOUNT_ID,
          env.CF_API_TOKEN,
          jobValue(job, 'cfId'),
        );
        return step === 'done'
          ? undefined
          : {
              payload: job.payload,
              retryInSeconds: step === 'continue' ? 0 : R2_UNFINISHED_UPLOAD_RETRY_SECONDS,
            };
      }
      await ignoreMissingCloudflareObject(() =>
        deleteCloudflareResource(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, {
          type: jobValue(job, 'type') as Resource['type'],
          cf_id: jobValue(job, 'cfId'),
        }),
      );
      return;
    case 'worker':
      await deleteDispatchScript(
        platformCloudflareApi(env.CF_API_TOKEN),
        env.CF_ACCOUNT_ID,
        jobValue(job, 'namespace'),
        jobValue(job, 'name'),
      );
      return;
    case 'worker-bundle':
      await deleteWorkerBundle(
        env.STATIC_ASSETS_R2,
        jobValue(job, 'projectId'),
        jobValue(job, 'deploymentId'),
      );
      return;
    case 'project-assets':
      await deleteProjectAssets(env.STATIC_ASSETS_R2, jobValue(job, 'projectId'));
      return;
    case 'routing-key':
      await env.ROUTING.delete(jobValue(job, 'key'));
      return;
    case 'routing-put':
      await env.ROUTING.put(jobValue(job, 'key'), jobValue(job, 'value'));
      return;
    case 'cron':
      await clearCronScheduler(env, jobValue(job, 'projectId'));
      return;
    case 'custom-hostname':
      await forDomain(domainRequests, () =>
        ignoreMissingCloudflareObject(() =>
          deleteCustomHostname(
            jobValue(job, 'zoneId'),
            env.CF_API_TOKEN,
            jobValue(job, 'hostnameId'),
            domainRequests?.options,
          ),
        ),
      );
      return;
    case 'project-domain':
      await forDomain(domainRequests, () =>
        deleteProjectDomainTraffic(env, db, jobZone(job), domainRequests?.options),
      );
      return;
    case 'project-ingress':
      await deleteProjectIngress(env, {
        name: jobValue(job, 'name'),
        projectId: jobValue(job, 'projectId'),
        installationId: jobValue(job, 'installationId'),
        aliasKey: jobValue(job, 'aliasKey'),
      });
      return;
    case 'artifacts-namespace':
      return namespaceJobProgress(
        job,
        await deleteArtifactsNamespaceStep(
          env.CF_ACCOUNT_ID,
          env.CF_API_TOKEN,
          jobValue(job, 'namespace'),
          job.payload.cursor ?? '',
        ),
      );
    case 'artifacts-tokens':
      return namespaceJobProgress(
        job,
        await revokeArtifactsTokensStep(
          env.CF_ACCOUNT_ID,
          env.CF_API_TOKEN,
          jobValue(job, 'namespace'),
          job.payload.cursor ?? '',
        ),
      );
    case 'ai-search-namespace':
      return namespaceJobProgress(
        job,
        await deleteAiSearchNamespaceStep(
          env.CF_ACCOUNT_ID,
          env.CF_API_TOKEN,
          jobValue(job, 'namespace'),
        ),
      );
    default:
      throw new Error(`unknown cleanup job kind: ${String((job as { kind: string }).kind)}`);
  }
}

/**
 * Run a job the scheduled runner claimed. `'removed'` means the job already deleted its own row,
 * so the caller must leave the table alone.
 */
async function executeDueCleanupJob(
  db: Db,
  env: ApiEnv['Bindings'],
  job: ProjectCleanupJobInput,
  domainRequests: DomainRequestLimit,
  routes: RouterRoutes,
): Promise<UnfinishedCleanupJob | 'removed' | undefined> {
  if (job.kind === 'durable-object-storage') {
    // It deletes its row under the project lock. A class can be added back and deleted again, so
    // by now the same target may hold a newer deletion.
    await finishDurableObjectDeletion(env, db, job.project_id, jobValue(job, 'cfId'));
    return 'removed';
  }
  if (job.kind === 'project-domain') {
    await domainRequests.forDomain(() =>
      cleanUpRemovedProjectDomain(
        env,
        db,
        {
          projectId: job.project_id,
          zone: jobZone(job),
          trafficDeleted: job.payload.trafficDeleted !== undefined,
        },
        domainRequests.options,
      ),
    );
    return;
  }
  if (job.kind === 'retired-deployment') {
    await runRetiredDeploymentCleanup(env, db, job.project_id, jobValue(job, 'deploymentId'));
    return;
  }
  if (job.kind === 'custom-domain-route') {
    await domainRequests.forDomain(() =>
      syncCustomDomainRoute(env, db, routes, jobValue(job, 'hostname')),
    );
    return;
  }
  return executeCleanupJob(env, db, job, domainRequests);
}

/** Cleanup jobs run at once, by a deletion and by the scheduled retry runner. */
const CLEANUP_JOBS_AT_ONCE = 5;

async function runCleanupBatch(
  env: ApiEnv['Bindings'],
  db: Db,
  jobs: ReadonlyArray<ProjectCleanupJobInput>,
  domainRequests?: DomainRequestLimit,
): Promise<{ warnings: Array<string>; failed: Array<ProjectCleanupJobInput> }> {
  const warnings: Array<string> = [];
  const failed: Array<ProjectCleanupJobInput> = [];
  await mapPool(
    jobs,
    async (job) => {
      // Left for the scheduled runner, which the caller's job record hands it to.
      if (steppedCleanupJobKinds.has(job.kind) || isR2BucketJob(job)) {
        failed.push(job);
        return;
      }
      try {
        await executeCleanupJob(env, db, job, domainRequests);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warnings.push(`Failed to delete ${job.target}: ${message}`);
        failed.push(job);
      }
    },
    { concurrency: CLEANUP_JOBS_AT_ONCE },
  );
  return { warnings, failed };
}

/**
 * Critical CF cleanup. These deletes MUST succeed before the DB cascade,
 * otherwise we orphan CF state with no DB pointer left for retry.
 *
 * Currently:
 *   - Container application(s) referenced by `resources` rows of type
 *     `container`.
 *   - Per-deploy container application orphans located by deterministic name
 *     (recovery for deploys whose container POST succeeded but whose resources
 *     UPSERT did not commit before the deploy rolled back).
 *
 * Throws on the first non-404 failure. The caller MUST NOT proceed to
 * `deleteProjectCascade` if this throws.
 */
async function cleanupCriticalResources(
  context: Context<ApiEnv>,
  projectId: string,
  inFlightDeploymentIds: ReadonlyArray<string>,
): Promise<void> {
  // Snapshot records outlive the project; the scheduled sweep deletes them.
  await deleteProjectSandboxSnapshots(context.get('db'), projectId);
  const resources = await getProjectResources(context.get('db'), projectId);
  for (const resource of resources) {
    if (resource.type !== 'container') {
      continue;
    }
    await deleteContainerApplicationIdempotent(
      context.env.CF_ACCOUNT_ID,
      context.env.CF_API_TOKEN,
      resource.cf_id,
    );
  }

  // Orphan-recovery fallback: a past `provisionPerDeployContainer` failure
  // could have left a CF container app behind without a corresponding
  // `resources` row (e.g. CF POST succeeded, DB UPSERT failed, deploy rolled
  // back). The primary loop above only catches container apps that have a
  // row; this fallback walks the project's Sandbox deployments and locates
  // per-deploy container orphans by deterministic name
  // (`perDeployContainerApplicationName`).
  //
  // A deployment whose Sandbox cleanup already completed is skipped, so the
  // work tracks the Sandbox deployments still left, not the project's whole
  // history. One attempt handles a bounded number of them and records each
  // as complete; a retry continues where the previous attempt stopped.
  //
  // Race-mitigation (full fix is project-level locking — see design-doc 0067):
  // an in-flight deploy whose container POST lands AFTER our first scan
  // would leak as an orphan once the DB cascade nulls its deployment row.
  // Only deployments that were still in flight when `lockAndMarkDeleting`
  // flipped the status can do that: the deploy pipeline refuses to admit a new
  // one once the project is `deleting`. Scan those again after a short delay;
  // the second pass catches any POST that completed during the gap.
  // `assertProjectNotDeleting` / `assertDeploymentNotCanceled` checks in the
  // deploy pipeline mean an in-flight deploy aborts shortly after the status
  // flip, so a 2s delay is comfortably longer than the worst-case
  // post-status-flip container POST tail.
  const alreadyDeletedCfIds = new Set(
    resources.filter((r) => r.type === 'container').map((r) => r.cf_id),
  );
  const remaining = await sweepSandboxDeployments(context, projectId, alreadyDeletedCfIds, {
    inFlightDeploymentIds,
    limit: SANDBOX_DEPLOYMENTS_PER_TEARDOWN,
  });
  if (remaining > 0) {
    throw new ProjectOperationInProgressError(
      `Project deletion is still removing Sandbox deployments (${remaining} left). Retry to continue.`,
    );
  }
  if (inFlightDeploymentIds.length === 0) {
    return;
  }
  await sleep(2000);
  await sweepSandboxDeployments(context, projectId, alreadyDeletedCfIds, {
    inFlightDeploymentIds,
    onlyInFlight: true,
    limit: SANDBOX_DEPLOYMENTS_PER_TEARDOWN,
  });
}

/**
 * Sandbox deployments one teardown attempt cleans up. Each costs about five
 * provider calls, so this keeps an attempt well inside the per-invocation
 * subrequest limit alongside the rest of teardown. Plans with unlimited
 * retention can keep more than this; deletion then continues on retry.
 */
const SANDBOX_DEPLOYMENTS_PER_TEARDOWN = 60;

/**
 * Remove the Sandbox controller and per-deploy container of the project's
 * Sandbox deployments whose cleanup has not completed, at most `limit` of them,
 * and return how many are left. Deployments still in flight at the start of
 * teardown are always checked, even when marked complete, because their deploy
 * may have created a container after an earlier pass. `alreadyDeletedCfIds`
 * gains each container this deletes.
 */
async function sweepSandboxDeployments(
  context: Context<ApiEnv>,
  projectId: string,
  alreadyDeletedCfIds: Set<string>,
  options: Readonly<{
    inFlightDeploymentIds: ReadonlyArray<string>;
    onlyInFlight?: true;
    limit: number;
  }>,
): Promise<number> {
  const db = context.get('db');
  const inFlight = new Set(options.inFlightDeploymentIds);
  if (options.onlyInFlight && inFlight.size === 0) {
    return 0;
  }
  // Read only the manifests that can name a Sandbox, never the asset hashes.
  const rows = await db
    .select({ id: deploymentsTable.id, manifest: deploymentsTable.manifest })
    .from(deploymentsTable)
    .where(
      and(
        eq(deploymentsTable.project_id, projectId),
        options.onlyInFlight
          ? inArray(deploymentsTable.id, [...inFlight])
          : drizzleSql`${deploymentsTable.manifest} LIKE '%"sandbox"%'`,
      ),
    )
    .orderBy(desc(deploymentsTable.created_at), asc(deploymentsTable.id));
  const pending = rows.flatMap((row) => {
    const manifest = parseDeploymentManifest(row.manifest);
    if (!manifest?.sandbox) {
      return [];
    }
    // `deleteSandboxController` stamps the stored manifest with this marker.
    const runtime = manifest.sandbox.runtime as { cleanupComplete?: unknown } | undefined;
    if (!inFlight.has(row.id) && runtime?.cleanupComplete === true) {
      return [];
    }
    return [{ id: row.id, manifest, sandbox: manifest.sandbox }];
  });
  // In-flight deployments first: the second pass and a retry depend on them.
  pending.sort((a, b) => Number(inFlight.has(b.id)) - Number(inFlight.has(a.id)));
  for (const deployment of pending.slice(0, options.limit)) {
    // A late provider write can land after this sweep, even if the deployment
    // becomes terminal before the next request. Keep it eligible for that retry.
    const cleanupComplete = !inFlight.has(deployment.id);
    if (isManagedSandbox(deployment.manifest)) {
      await deleteSandboxController(
        context.env.CF_ACCOUNT_ID,
        context.env.CF_API_TOKEN,
        projectId,
        deployment.id,
        deployment.sandbox,
        context.env.SANDBOX_CONCURRENCY_COUNTER,
        db,
        cleanupComplete,
      );
      continue;
    }
    const orphanName = perDeployContainerApplicationName(
      projectId,
      deployment.id,
      deployment.sandbox.containerName,
    );
    const orphan = await findContainerApplication(
      context.env.CF_ACCOUNT_ID,
      context.env.CF_API_TOKEN,
      orphanName,
    );
    if (orphan && !alreadyDeletedCfIds.has(orphan.id)) {
      await deleteContainerApplicationIdempotent(
        context.env.CF_ACCOUNT_ID,
        context.env.CF_API_TOKEN,
        orphan.id,
      );
      alreadyDeletedCfIds.add(orphan.id);
    }
    // Record the result for Sandbox deploys from before the managed runtime.
    await db
      .update(deploymentsTable)
      .set({
        manifest: drizzleSql`jsonb_set(${deploymentsTable.manifest}::jsonb, '{sandbox,runtime}', COALESCE(${deploymentsTable.manifest}::jsonb #> '{sandbox,runtime}', '{}'::jsonb) || jsonb_build_object('cleanupComplete', ${cleanupComplete}::boolean))::text`,
      })
      .where(eq(deploymentsTable.id, deployment.id));
  }
  return Math.max(0, pending.length - options.limit);
}

/**
 * Best-effort manifest parse for orphan-recovery enumeration. Manifests are
 * stored as JSON-encoded text on `deployments.manifest`. Returns `null` for
 * absent or unparseable bodies so the caller can skip those rows.
 */
function parseDeploymentManifest(raw: string | null): DeployManifest | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as DeployManifest;
  } catch {
    return null;
  }
}

/**
 * Delete the routes of a project that is being deleted. Its slug and hostnames belong to it as long as
 * its row exists, and the lock keeps the row. When two deletions of the project run, the later one can
 * get here after another project got a hostname. It finds no row then, and deletes nothing.
 */
async function deleteProjectRoutes(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<void> {
  const projectDomain = await getProjectDomain(db, projectId);
  await db.transaction(async (tx) => {
    const project = await lockProjectWithDomain(tx, projectId, projectDomain?.hostname);
    if (project) {
      const keys = projectRouteKeys(project, await getDomainsByProjectId(tx, projectId));
      await mapPool(keys, (key) => env.ROUTING.delete(key), { concurrency: CLEANUP_JOBS_AT_ONCE });
    }
  });
}

/**
 * Deployment Workers one teardown attempt deletes itself. The rest go to the
 * scheduled cleanup runner, which handles 50 jobs per run.
 */
const WORKERS_PER_TEARDOWN = 25;

/**
 * Delete external resources and persist failed operations before the project
 * cascade. Names that another project can claim (the slug route, domain routes,
 * and legacy Worker name) must succeed first so a later retry cannot erase a
 * replacement project's state. The provider calls one attempt makes stay
 * bounded however many deployments the project has had.
 */
async function cleanupBestEffortResources(
  context: Context<ApiEnv>,
  projectId: string,
  project: Pick<Project, 'slug' | 'preview_client_id'>,
  domainRequests: DomainRequestLimit | undefined,
): Promise<{ warnings: ReadonlyArray<string>; cleanedCfIds: ReadonlySet<string> }> {
  const warnings: Array<string> = [];
  const failedJobs: Array<ProjectCleanupJobInput> = [];
  const warn = (msg: string, job: ProjectCleanupJobInput) => (err: unknown) => {
    warnings.push(`${msg}: ${err instanceof Error ? err.message : String(err)}`);
    failedJobs.push(job);
  };
  // cf_ids whose CF object this sweep attempted to delete, so the post-cascade
  // race-window cleanup can skip them (it only needs the rows created AFTER the
  // snapshot below).
  const cleanedCfIds = new Set<string>();

  const db = context.get('db');
  const [projectDeployments, [projectRow], resources, projectDomains] = await Promise.all([
    // Only what selecting Worker names needs: a project can have thousands of
    // rows, each with a manifest and asset hashes this sweep never reads.
    db
      .select({
        id: deploymentsTable.id,
        status: deploymentsTable.status,
        retained: deploymentsTable.retained,
      })
      .from(deploymentsTable)
      .where(eq(deploymentsTable.project_id, projectId))
      .orderBy(desc(deploymentsTable.created_at), asc(deploymentsTable.id)),
    db
      .select({ activeDeploymentId: projectsTable.active_deployment_id })
      .from(projectsTable)
      .where(eq(projectsTable.id, projectId)),
    getProjectResources(db, projectId),
    getDomainsByProjectId(db, projectId),
  ]);

  const dispatchNamespace = context.env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE;
  const workerJob = (name: string) => dispatchScriptCleanupJob(projectId, dispatchNamespace, name);

  // Names another project can claim go first, before any work that grows with
  // the project's history, so that work can never starve them. The legacy
  // Worker name is derived only from the reusable slug, as are the slug and
  // custom-domain routes. A failed delete keeps the project row and its names
  // reserved for a safe retry: a later project with the same slug must never be
  // touched by this project's scheduled retry.
  const legacyWorkerName = getLegacyProjectWorkerName(project.slug);
  const legacyWorker = await runCleanupBatch(context.env, db, [workerJob(legacyWorkerName)]);
  if (legacyWorker.failed.length > 0) {
    throw new Error('Could not remove the legacy project Worker; retry project deletion.');
  }
  await deleteProjectRoutes(context.env, db, projectId).catch((error: unknown) => {
    throw new Error('Could not remove project routing; retry project deletion.', { cause: error });
  });

  // Deployment Worker names embed the deployment id, which is never reused, so
  // their deletion can safely outlive the project. Delete a bounded number here,
  // starting with the Workers that can still serve or hold bindings: the active,
  // retained and in-flight deployments. Every other deployment was evicted or
  // failed. Its Worker is normally gone, but eviction and compensation only log
  // a failed delete, so the row does not prove it. Deletes beyond the bound go
  // to the scheduled cleanup runner, which works through them in batches.
  const isCurrent = (deployment: (typeof projectDeployments)[number]) =>
    deployment.retained ||
    deployment.id === projectRow?.activeDeploymentId ||
    !TERMINAL_DEPLOYMENT_STATUSES.includes(deployment.status);
  const ordered = [
    ...projectDeployments.filter(isCurrent),
    ...projectDeployments.filter((deployment) => !isCurrent(deployment)),
  ];
  const current = ordered.slice(0, WORKERS_PER_TEARDOWN);
  const deferred = ordered
    .slice(WORKERS_PER_TEARDOWN)
    .map((deployment) => workerJob(getProjectDeploymentWorkerName(project.slug, deployment.id)));
  // Recorded before the cascade removes the deployment rows that name them.
  for (let index = 0; index < deferred.length; index += 500) {
    await enqueueProjectCleanupJobs(db, deferred.slice(index, index + 500));
  }

  // Delete user-facing worker scripts before queue resources so CF no longer
  // sees queue bindings in attached Workers.
  const workerResult = await runCleanupBatch(
    context.env,
    context.get('db'),
    current.map((deployment) =>
      workerJob(getProjectDeploymentWorkerName(project.slug, deployment.id)),
    ),
  );
  warnings.push(...workerResult.warnings);
  failedJobs.push(...workerResult.failed);

  // Delete the project's R2 objects: static assets under `assets/{projectId}/`
  // and every deployment's stored Worker bundle under
  // `worker-bundles/{projectId}/`, among others. The retention cleanup loop only
  // walks hashes referenced by retained manifests, so any bytes uploaded via the
  // direct-to-R2 presigned PUTs that never landed in a finalized deploy (TOCTOU
  // race against teardown, abandoned upload, etc.) are durable orphans without
  // this sweep. Best-effort: failures here become warnings — the surrounding
  // teardown still cascades the DB rows.
  await deleteProjectAssets(context.env.STATIC_ASSETS_R2, projectId).catch(
    warn(
      `Failed to delete static assets for project ${projectId}`,
      cleanupJob(projectId, 'project-assets', projectId, { projectId }),
    ),
  );

  const cleanup: Array<ProjectCleanupJobInput> = [];

  // Best-effort CF resource cleanup (D1, KV, R2, Queue, Hyperdrive — user-
  // provisioned resources). Container resources were handled as critical above.
  for (const resource of resources) {
    if (resource.type === 'container') {
      continue;
    }
    cleanedCfIds.add(resource.cf_id);
    cleanup.push(
      // Queue routing keys are removed below; R2 bucket and namespace jobs are queued, not run.
      ...cleanupJobsForResource(projectId, resource).filter((job) => job.kind !== 'routing-key'),
    );
  }

  // Clear cron scheduler DO unconditionally — /clear is idempotent
  // (deleteAll + deleteAlarm). KV `hasCrons` is omitted when false and
  // missing on older entries; the PG manifest is the authoritative source,
  // and unconditional clear avoids a stale-KV gate.
  cleanup.push(
    // The forwarding Worker a workers.dev platform created for this project.
    ...projectIngressJobs(context.env, projectId, project),
    cleanupJob(projectId, 'cron', projectId, { projectId }),
    cleanupJob(projectId, 'routing-key', `ai-block:${projectId}`, { key: `ai-block:${projectId}` }),
    ...METERED_USAGE_KINDS.map((kind) => {
      const key = projectUsageBlockKey(kind, projectId);
      return cleanupJob(projectId, 'routing-key', key, { key });
    }),
    cleanupJob(projectId, 'routing-key', `browser-rate:${projectId}`, {
      key: `browser-rate:${projectId}`,
    }),
    // Retire any account mirror left by the removed tenant-owned Sandbox proxy.
    cleanupJob(projectId, 'routing-key', `project:${projectId}`, { key: `project:${projectId}` }),
    // Proxy token accept floor: closed, not deleted. A missing floor accepts
    // the legacy token, so deleting it would revive every token ever issued.
    cleanupJob(projectId, 'routing-put', proxyTokenStateKey(projectId), {
      key: proxyTokenStateKey(projectId),
      value: CLOSED_PROXY_TOKEN_STATE,
    }),
  );

  // Queue routing KV entries
  for (const q of resources) {
    if (q.type !== 'queue') {
      continue;
    }
    cleanup.push(
      ...cleanupJobsForResource(projectId, q).filter((job) => job.kind === 'routing-key'),
    );
  }

  // Custom hostnames from CF. Their routing keys were removed above.
  for (const domain of projectDomains) {
    // A project domain has none. Its DNS records and Workers routes are deleted with the project.
    if (domain.zone_setup) {
      cleanup.push(projectDomainCleanupJob(domain));
      continue;
    }
    cleanup.push(
      cleanupJob(
        projectId,
        'custom-hostname',
        `${context.env.CF_ZONE_ID}:${domain.cf_hostname_id}`,
        {
          zoneId: context.env.CF_ZONE_ID,
          hostnameId: domain.cf_hostname_id,
        },
      ),
    );
  }

  const remaining = await runCleanupBatch(context.env, context.get('db'), cleanup, domainRequests);
  warnings.push(...remaining.warnings);
  failedJobs.push(...remaining.failed);
  // The project and resource rows still exist here. If writing the retry
  // record fails, abort teardown rather than erase the only recovery handles.
  await enqueueProjectCleanupJobs(context.get('db'), failedJobs);
  return { warnings, cleanedCfIds };
}

/**
 * Acquire the project-row lock, flip status='deleting' (if not already), mark
 * every non-terminal deployment as 'canceling', and terminalize every in-flight
 * build. Returns the terminalized builds so the caller can stop their container
 * DOs. Idempotent for repeated teardown attempts.
 *
 * Holding the FOR UPDATE lock across the status flip + deployment cancellation
 * serializes with the deploy pipeline's atomic precheck-and-claim transaction,
 * which also locks the project row and checks status. Any in-flight deploy
 * that already passed its own status check will observe status='canceling' on
 * its NEXT `assertDeploymentNotCanceled` / `assertProjectNotDeleting` call
 * inside `routes/deploy.ts` and abort before issuing further CF mutations
 * (worker PUT, asset session, routing flip, etc.).
 *
 * Builds are terminalized HERE — at the very start of teardown, before any CF
 * cleanup — rather than only in `deleteProjectCascade` at the end. A build-scoped
 * deploy token is accepted while its bound build row is active
 * (`middleware/auth.ts`), so leaving builds active through the (multi-second) CF
 * cleanup window would let a still-live token keep hitting deploy-token
 * provisioning routes (e.g. POST /:id/database) and create CF resources the
 * cascade then orphans. The CAS in `terminateBuildsForProject` revokes each
 * token now; the caller stops the container DOs immediately after this commit.
 * The project FOR UPDATE lock is the one build-creation takes, so a racing
 * push/OIDC either committed before this lock (caught here) or serializes after
 * it (caught by `deleteProjectCascade`'s own terminate at the end).
 */
async function lockAndMarkDeleting(
  db: Db,
  projectId: string,
  actor: ProjectAuditActor,
  expectedOwnerUserId?: string,
): Promise<Readonly<{
  ownerUserId: string;
  ownerBillingCycleStart: string | null;
  ownershipStartedAt: string;
  ownershipEndedAt: string;
  /** Deployments still in flight, now canceling, whose deploy may yet act. */
  inFlightDeploymentIds: ReadonlyArray<string>;
  cancelledBuilds: ReadonlyArray<{
    id: string;
    executor: Build['executor'];
    status: Build['status'];
    instance_type: string | null;
  }>;
}> | null> {
  return await db.transaction(async (tx) => {
    await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const lockedProject = await getProject(tx, projectId);
    if (!lockedProject) {
      throw new Error('project disappeared during deletion');
    }
    // User deletion discovers projects before teardown. Recheck ownership
    // under the lock shared with transfers before deleting anything.
    if (expectedOwnerUserId && lockedProject.user_id !== expectedOwnerUserId) {
      return null;
    }
    // The route precheck can go stale. Authorize again under the same lock as
    // the irreversible status transition. Operator cleanup has no actor here.
    // A project member's capability is checked again under the project lock.
    if (actor.kind === 'user' && actor.userId) {
      await requireProjectCapability(tx, projectId, actor.userId, 'delete');
    }
    const activeDeployment = await getActiveDeployment(tx, projectId);
    if (
      activeDeployment?.source === 'rollback-lease' &&
      !isStoppedDatabaseRestore(activeDeployment)
    ) {
      throw new ProjectOperationInProgressError();
    }
    if (await getPendingDeploymentOperation(tx, projectId)) {
      throw new ProjectOperationInProgressError(
        'Deployment execution is still settling. Cancel it or wait for its result, then retry.',
      );
    }
    const owner = await getUser(tx, lockedProject.user_id);
    if (!owner) {
      throw new Error('project owner disappeared during deletion');
    }
    const [openOwnership] = await tx
      .select()
      .from(projectOwnershipPeriods)
      .where(
        and(
          eq(projectOwnershipPeriods.project_id, projectId),
          isNull(projectOwnershipPeriods.ends_at),
        ),
      )
      .for('update')
      .limit(1);
    if (openOwnership && openOwnership.owner_user_id !== lockedProject.user_id) {
      throw new Error('project ownership history does not match the current owner');
    }
    const [latestClosedOwnership] = openOwnership
      ? []
      : await tx
          .select()
          .from(projectOwnershipPeriods)
          .where(
            and(
              eq(projectOwnershipPeriods.project_id, projectId),
              isNotNull(projectOwnershipPeriods.ends_at),
            ),
          )
          .orderBy(desc(projectOwnershipPeriods.ends_at))
          .for('update')
          .limit(1);
    let ownership: ProjectOwnershipPeriod | undefined;
    if (openOwnership) {
      [ownership] = await tx
        .update(projectOwnershipPeriods)
        .set({ ends_at: drizzleSql`clock_timestamp()` })
        .where(eq(projectOwnershipPeriods.id, openOwnership.id))
        .returning();
    } else if (
      lockedProject.status === 'deleting' &&
      latestClosedOwnership?.owner_user_id === lockedProject.user_id
    ) {
      // A previous teardown attempt may have stopped after detaching usage.
      // Extend its cutoff so the retry reconciles activity through this attempt.
      [ownership] = await tx
        .update(projectOwnershipPeriods)
        .set({
          ends_at: drizzleSql`greatest(${projectOwnershipPeriods.ends_at}, clock_timestamp())`,
        })
        .where(eq(projectOwnershipPeriods.id, latestClosedOwnership.id))
        .returning();
    } else {
      [ownership] = await tx
        .insert(projectOwnershipPeriods)
        .values({
          id: generateId('pown'),
          project_id: projectId,
          owner_user_id: lockedProject.user_id,
          starts_at: latestClosedOwnership?.ends_at ?? lockedProject.created_at,
          ends_at: drizzleSql`clock_timestamp()`,
        })
        .returning();
    }
    if (!ownership?.ends_at) {
      throw new Error('Project teardown requires a closed ownership period.');
    }
    if (lockedProject.status !== 'deleting') {
      await tx
        .update(projectsTable)
        .set({ status: 'deleting' })
        .where(eq(projectsTable.id, projectId));
      // Recorded once, when deletion becomes irreversible; retries add nothing.
      await recordProjectAuditEvent(tx, { projectId, actor, action: 'project_deleted' });
    }
    // Mark every non-terminal deployment as 'canceling' so the deploy
    // pipeline's `assertDeploymentNotCanceled` checks observe the cancellation
    // and abort before further CF mutations. We do this regardless of whether
    // the project status was already 'deleting' to cover replays where the
    // status flip succeeded but the deployment cancellation didn't commit
    // (e.g. earlier teardown crashed mid-tx).
    const inFlight = await tx
      .update(deploymentsTable)
      .set({
        status: 'canceling',
        updated_at: drizzleSql`now()`,
        error_message: drizzleSql`COALESCE(${deploymentsTable.error_message}, 'project deleted')`,
      })
      .where(
        and(
          eq(deploymentsTable.project_id, projectId),
          notInArray(deploymentsTable.status, TERMINAL_DEPLOYMENT_STATUSES),
        ),
      )
      .returning({ id: deploymentsTable.id });
    // Revoke in-flight build deploy tokens up front (see doc above). Idempotent
    // on replay (already-terminal builds are not re-matched by the CAS).
    return {
      ownerUserId: lockedProject.user_id,
      ownerBillingCycleStart: owner.billing_cycle_start,
      ownershipStartedAt: ownership.starts_at,
      ownershipEndedAt: ownership.ends_at,
      inFlightDeploymentIds: inFlight.map((deployment) => deployment.id),
      cancelledBuilds: await terminateBuildsForProject(tx, projectId, {
        reason: 'project deleted',
      }),
    };
  });
}

async function detachProjectUsage(
  context: Context<ApiEnv>,
  projectId: string,
  options: Readonly<{
    ownerUserId: string;
    ownerBillingCycleStart: string | null;
    ownershipStartedAt: string;
    ownershipEndedAt: string;
  }>,
): Promise<void> {
  const stub = context.env.USAGE_COUNTER.get(
    context.env.USAGE_COUNTER.idFromName(options.ownerUserId),
  );
  const response = await stub.fetch(
    new Request('https://do/detach-project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId,
        userId: options.ownerUserId,
        ...(options.ownerBillingCycleStart
          ? {
              billingPeriodStart: getCurrentBillingPeriodStart(
                options.ownerBillingCycleStart,
              ).toISOString(),
            }
          : {}),
        ownershipStartedAt: options.ownershipStartedAt,
        ownershipEndedAt: options.ownershipEndedAt,
      }),
    }),
  );
  if (!response.ok) {
    throw new Error(`UsageCounter /detach-project returned HTTP ${response.status}`);
  }
}

/** A teardown step is still running. Every message is a sentence ending in its retry step. */
export class ProjectOperationInProgressError extends Error {
  constructor(message = 'Project operation in progress. Retry when it finishes.') {
    super(message);
    this.name = 'ProjectOperationInProgressError';
  }
}

/**
 * Delete the CF object (and queue routing KV entry) behind any resource whose row
 * the cascade removed but whose cf_id the pre-cascade best-effort sweep did NOT
 * already handle. These are orphan-on-concurrent-create races: a provisioning
 * route (`POST/PUT /:id/database`) or a deploy (`provisionBindings`) that inserted
 * a `resources` row AFTER `cleanupBestEffortResources` took its one-time snapshot
 * but before the cascade — so the CF object was never deleted, yet its only
 * durable handle (the row) is now gone. `deleteProjectCascade` atomically writes
 * cleanup jobs for the COMPLETE set of missed resources before COMMIT (its FOR
 * UPDATE conflicts with the INSERT's FK FOR KEY SHARE), so failures remain
 * retryable. Containers are excluded — they have their own deterministic-name
 * double-sweep in `cleanupCriticalResources`. Failures become warnings backed by jobs. Normally a
 * no-op (no concurrent create → every row was in the snapshot). See design-doc 0067.
 */
async function cleanupRaceWindowResourceOrphans(
  context: Context<ApiEnv>,
  projectId: string,
  deletedResources: ReadonlyArray<Resource>,
  cleanedCfIds: ReadonlySet<string>,
): Promise<ReadonlyArray<string>> {
  const orphans = deletedResources.filter(
    (r) => r.type !== 'container' && !cleanedCfIds.has(r.cf_id),
  );
  const jobs = orphans.flatMap((resource) => cleanupJobsForResource(projectId, resource));
  const result = await runCleanupBatch(context.env, context.get('db'), jobs);
  const failedTargets = new Set(result.failed.map((job) => job.target));
  const completedTargets = jobs.flatMap((job) =>
    !failedTargets.has(job.target) ? [job.target] : [],
  );
  if (completedTargets.length > 0) {
    await context
      .get('db')
      .delete(projectCleanupJobs)
      .where(inArray(projectCleanupJobs.target, completedTargets))
      .catch((error: unknown) =>
        console.error('[project-cleanup] completed job delete failed:', error),
      );
  }
  // Failed jobs were committed atomically with the project cascade and remain
  // in the ledger for scheduled retries after the project row is gone.
  return result.warnings;
}

/**
 * Retries due cleanup jobs and runs one step of a stepped job. Keeps the two-minute tier
 * active when a batch made progress and more work is due. Failures keep their own delays.
 *
 * When `domainRequests` has ended, the jobs for domains stay for a later run.
 */
export async function reconcileProjectCleanupJobs(
  db: Db,
  env: ApiEnv['Bindings'],
  domainRequests: DomainRequestLimit = new DomainRequestLimit('hourly'),
): Promise<boolean> {
  const routes = new RouterRoutes(env, env.CF_ZONE_ID, domainRequests.options);
  const batchSize = 50;
  const due = await db
    .select()
    .from(projectCleanupJobs)
    .where(
      and(
        lte(projectCleanupJobs.next_attempt_at, drizzleSql`now()`),
        inArray(projectCleanupJobs.kind, [...RETRYABLE_CLEANUP_JOB_KINDS]),
        not(r2BucketJobFilter),
        not(assignedProjectDomainJobFilter),
      ),
    )
    // A failed job goes behind the jobs that were due before its retry, so jobs that keep failing
    // can't take every run.
    .orderBy(
      asc(projectCleanupJobs.next_attempt_at),
      asc(projectCleanupJobs.created_at),
      asc(projectCleanupJobs.target),
    )
    .limit(batchSize + 1);
  // Look one job ahead without claiming it or increasing the per-run request budget.
  const moreDue = due.length > batchSize;
  if (moreDue) {
    due.pop();
  }
  // At most one stepped job per run: a step makes up to CLEANUP_CALLS_PER_STEP Cloudflare
  // calls, and runs come every two minutes.
  const steps = await db
    .select()
    .from(projectCleanupJobs)
    .where(
      and(
        lte(projectCleanupJobs.next_attempt_at, drizzleSql`now()`),
        or(inArray(projectCleanupJobs.kind, [...STEPPED_CLEANUP_JOB_KINDS]), r2BucketJobFilter),
      ),
    )
    .orderBy(asc(projectCleanupJobs.next_attempt_at), asc(projectCleanupJobs.target))
    .limit(2);
  const [steppedJob, nextSteppedJob] = steps;
  if (steppedJob) {
    due.push(steppedJob);
  }
  let continues = false;
  await mapPool(
    due,
    async (job) => {
      if (DOMAIN_CLEANUP_JOB_KINDS.has(job.kind) && domainRequests.ended) {
        return;
      }
      // A later invocation can observe the same due snapshot. Claim without
      // holding a database transaction open across provider I/O.
      const claimedUntil = new Date(Date.now() + 15 * 60_000).toISOString();
      const claimed = await db
        .update(projectCleanupJobs)
        .set({
          attempts: drizzleSql`${projectCleanupJobs.attempts} + 1`,
          next_attempt_at: claimedUntil,
        })
        .where(
          and(
            eq(projectCleanupJobs.target, job.target),
            lte(projectCleanupJobs.next_attempt_at, drizzleSql`now()`),
          ),
        )
        .returning({ target: projectCleanupJobs.target });
      if (claimed.length === 0) {
        return;
      }
      try {
        const unfinished = await executeDueCleanupJob(db, env, job, domainRequests, routes);
        if (unfinished === 'removed') {
          continues ||= moreDue;
          return;
        }
        if (unfinished) {
          await db
            .update(projectCleanupJobs)
            .set({
              payload: unfinished.payload,
              last_error: null,
              // The database clock, as the due query compares against.
              next_attempt_at: drizzleSql`now() + make_interval(secs => ${unfinished.retryInSeconds})`,
            })
            .where(eq(projectCleanupJobs.target, job.target));
          continues ||= unfinished.retryInSeconds === 0;
          return;
        }
        // A domain can be added and deleted again while its job runs. That deletion sets a new
        // time on the same row, so the row stays for it.
        await db
          .delete(projectCleanupJobs)
          .where(
            and(
              eq(projectCleanupJobs.target, job.target),
              eq(projectCleanupJobs.next_attempt_at, claimedUntil),
            ),
          );
        continues ||= job === steppedJob ? nextSteppedJob !== undefined : moreDue;
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error))
          .replaceAll(env.CF_API_TOKEN, '[redacted]')
          .slice(0, 500);
        await db
          .update(projectCleanupJobs)
          .set({ last_error: message })
          .where(eq(projectCleanupJobs.target, job.target));
        console.warn(`[project-cleanup] retry failed for ${job.target}: ${message}`);
      }
    },
    { concurrency: CLEANUP_JOBS_AT_ONCE },
  );
  return continues;
}

/**
 * Void doesn't order the certificate for `*.<slug>.<platform domain>`, so it can't delete it either.
 * While it exists, the next project with this slug can use these subdomains.
 */
async function subdomainCertificateReminder(
  context: Context<ApiEnv>,
  projectId: string,
): Promise<ReadonlyArray<string>> {
  const db = context.get('db');
  const project = await getProject(db, projectId);
  const subdomains =
    project && platformProjectSubdomains(project, readPlatformApplication(context.env));
  const used =
    subdomains &&
    ((await routedDeploymentManifest(db, project))?.subdomains ||
      (await getProjectDomain(db, project.id)));
  return used
    ? [
        `If Cloudflare has a certificate for ${subdomains}, a platform administrator should delete it. Otherwise the next project named ${project.slug} can use these subdomains.`,
      ]
    : [];
}

/**
 * Tear down a project end-to-end:
 *   1. Take FOR UPDATE on the project row, flip status='deleting' (if not
 *      already), mark all non-terminal deployments as 'canceling' so any
 *      in-flight deploy aborts before further CF mutations, and terminalize all
 *      in-flight builds (revoking their deploy tokens). Then stop the container
 *      DOs of those builds — BEFORE any CF cleanup runs, so a still-running build
 *      can't keep acting on its now-revoked token during the cleanup window.
 *   2. Run critical CF cleanup (container apps, per-deploy container orphan
 *      recovery). Throws on non-404 failure; the caller should surface a 5xx
 *      and the DB row remains, allowing retry.
 *   3. Delete CF resources (D1, KV, R2, queues, Hyperdrive, custom hostnames,
 *      routing entries, deployment Workers). Persist failed operations for
 *      scheduled retry; keep reusable names reserved if their deletion fails.
 *      Then delete the project's Zero Trust Access applications, whose
 *      handles exist only on the project row.
 *   4. Cascade-delete the project from the DB (terminalize any build that raced
 *      in after step 1 → domains → resources → secrets → builds → deployments →
 *      project), then best-effort stop the container DOs of any such late build
 *      and delete the CF object behind any resource that raced the step-3
 *      snapshot (a provisioning route / deploy that inserted a row after it).
 *      The cascade records those race-window cleanup jobs atomically.
 *
 * This is the ONLY caller of `cleanupCriticalResources`,
 * `cleanupBestEffortResources`, and `deleteProjectCascade` for the project-
 * teardown flow. Route handlers must use this helper instead of calling those
 * pieces directly so the lock + status flip + deployment/build cancellation
 * cannot be bypassed.
 */
export async function teardownProject(
  context: Context<ApiEnv>,
  projectId: string,
  project: Pick<Project, 'slug' | 'preview_client_id' | 'status'>,
  options: Readonly<{
    /** Who deleted the project, for its audit log; a user's capability is checked again. */
    actor: ProjectAuditActor;
    expectedOwnerUserId?: string;
    /** The limit of the scheduled run that deletes the project. */
    domainRequests?: DomainRequestLimit;
  }>,
): Promise<{ warnings: ReadonlyArray<string>; ownerChanged?: true }> {
  // Always run lock + mark — idempotent for `status='deleting'` (the helper
  // skips the flip and just (re-)marks any non-terminal deployments + builds).
  // This covers retried teardown after partial failure where the previous
  // attempt crashed before the cancellations committed.
  const deletion = await lockAndMarkDeleting(
    context.get('db'),
    projectId,
    options.actor,
    options.expectedOwnerUserId,
  );
  if (deletion === null) {
    return { warnings: [], ownerChanged: true };
  }
  const certificateReminder = await subdomainCertificateReminder(context, projectId);
  // Stop the container DOs for the builds revoked above BEFORE any CF cleanup
  // begins (post-commit, never under the row lock — it's a DO round-trip), so
  // their tokens are dead and their containers stopped before we touch CF.
  await cancelContainerBuildDos(context.env, deletion.cancelledBuilds, 'project deleted');
  // Security scans (edge #26): with the project `deleting`, the fence already refuses
  // every write of a running scan. Canceling gives its budget reserve back to the
  // platform month (which outlives the project) and stops the container now. A failed
  // cancel throws so the teardown is retried before the cascade drops the rows and,
  // with them, the reserve the platform month still counts.
  await cancelProjectSecurityScans(context.env, context.get('db'), projectId);

  // Detach after the durable status change and before cleanup so a failed DO
  // call leaves the project row available for retry.
  await detachProjectUsage(context, projectId, deletion);

  const emailDrain = await drainProjectEmailAdmissions(context.get('db'), projectId);
  if (emailDrain.inFlight > 0) {
    throw new ProjectOperationInProgressError(
      emailDrain.inFlight === 1
        ? 'Project deletion is waiting on 1 email provider attempt with an unresolved outcome. Retry when it settles.'
        : `Project deletion is waiting on ${emailDrain.inFlight} email provider attempts with unresolved outcomes. Retry when they settle.`,
    );
  }

  await cleanupCriticalResources(context, projectId, deletion.inFlightDeploymentIds);
  await removeSharedEmailRecipients(context.get('db'), context.env, projectId);
  // Customer-side cleanup is durable and may continue after project deletion.
  await cleanupProjectEmailAssignments(context, projectId);
  const { warnings: bestEffortWarnings, cleanedCfIds } = await cleanupBestEffortResources(
    context,
    projectId,
    project,
    options.domainRequests,
  );
  // MUST run before `deleteProjectCascade`: the cascade destroys the
  // `email_destinations` rows the cross-project reference count is computed
  // from, so afterwards there is no way to tell whether an account-level CF
  // destination is still in use — the orphan becomes unrecoverable. Lives
  // here rather than in `routes/delete.ts` so the two admin teardown paths
  // (admin project delete, admin user delete) get it too.
  await cleanupProjectEmailDestinations(context, projectId);
  // Access application IDs live only on the project row, so deletion must
  // succeed before the cascade. It runs after every retryable step above: a
  // retried teardown must never leave a routed public project without its
  // bypass or a protected one without its exact application.
  await cleanupProjectZeroTrust(context.env, context.get('db'), projectId);
  // A project that is being deleted gets no new domains, so these are all of them.
  const customDomains = (await getDomainsByProjectId(context.get('db'), projectId)).filter(
    (domain) => !domain.zone_setup,
  );
  for (const domain of customDomains) {
    await queueCustomDomainRouteDeletion(context.env, context.get('db'), domain);
  }
  // deleteProjectCascade re-terminalizes under the project lock to catch a build
  // that raced in after step 1 committed (build creation takes the same lock),
  // and returns both that build and every resource row it deleted.
  const { cancelledBuilds, deletedResources } = await deleteProjectCascade(
    context.get('db'),
    projectId,
    cleanedCfIds,
  );
  await cancelContainerBuildDos(context.env, cancelledBuilds, 'project deleted');
  const { domainRequests } = options;
  const routes = new RouterRoutes(context.env, context.env.CF_ZONE_ID, domainRequests?.options);
  for (const { hostname } of customDomains) {
    await forDomain(domainRequests, () =>
      syncCustomDomainRoute(context.env, context.get('db'), routes, hostname),
    ).catch((error: unknown) =>
      console.warn(`[project-cleanup] the queued job deletes the route of ${hostname}:`, error),
    );
  }
  // Close the orphan-on-concurrent-create window: delete the CF object behind any
  // resource whose row was created AFTER the best-effort snapshot above (so its
  // cf_id isn't in `cleanedCfIds`) and just cascade-deleted. Normally empty.
  const orphanWarnings = await cleanupRaceWindowResourceOrphans(
    context,
    projectId,
    deletedResources,
    cleanedCfIds,
  );
  // The AI logging key goes only once the row is gone. Until then a token can still
  // pass the live owner check, and a missing key means the gateway setting, so an
  // earlier removal would log prompts of a project set to `off` while teardown
  // runs or waits for a retry. A failed delete leaves an orphan key; the hourly
  // sweep removes it.
  // The visit-analytics off marker goes at the same point, so a project that
  // turned analytics off records no page views while teardown runs. An orphan
  // left by a failed delete is inert: project IDs are never reused.
  // A deploy that checked the project before teardown began can still create
  // the workers.dev ingress during it, so delete it once more (idempotent).
  const lateKeys = await runCleanupBatch(context.env, context.get('db'), [
    cleanupJob(projectId, 'routing-key', aiLoggingKey(projectId), { key: aiLoggingKey(projectId) }),
    cleanupJob(projectId, 'routing-key', projectAnalyticsOffKey(projectId), {
      key: projectAnalyticsOffKey(projectId),
    }),
    ...projectIngressJobs(context.env, projectId, project),
  ]);
  // The ingress has no other record once the row is gone; keep its retry.
  await enqueueProjectCleanupJobs(
    context.get('db'),
    lateKeys.failed.filter((job) => job.kind === 'project-ingress'),
  ).catch((error: unknown) =>
    console.error('[project-cleanup] ingress retry record failed:', error),
  );
  return {
    warnings: [
      ...bestEffortWarnings,
      ...orphanWarnings,
      ...lateKeys.warnings,
      ...certificateReminder,
    ],
  };
}

/** Renewal and this expiry claim both serialize on the project row. */
export async function reapExpiredPreviews(
  db: Db,
  env: ApiEnv['Bindings'],
  domainRequests: DomainRequestLimit,
): Promise<void> {
  const candidates = await db
    .select()
    .from(projectsTable)
    .where(
      and(
        isNotNull(projectsTable.preview_client_id),
        lte(projectsTable.preview_expires_at, drizzleSql`now()`),
      ),
    )
    .limit(3);
  for (const project of candidates) {
    const claimed = await db
      .update(projectsTable)
      .set({ status: 'deleting' })
      .where(
        and(
          eq(projectsTable.id, project.id),
          lte(projectsTable.preview_expires_at, drizzleSql`now()`),
        ),
      )
      .returning();
    if (!claimed.length) {
      continue;
    }
    const context = new Context<ApiEnv>(new Request('https://preview.invalid/'), { env });
    context.set('db', db);
    try {
      // The preview expired; nobody asked for this deletion.
      await teardownProject(context, project.id, project, {
        actor: SYSTEM_ACTOR,
        domainRequests,
      });
    } catch (error) {
      console.error('[preview] teardown will retry', { projectId: project.id, error });
    }
  }
}

/** Revoke project consent and hand last-reference tags to durable cleanup. */
async function cleanupProjectEmailDestinations(
  context: Context<ApiEnv>,
  projectId: string,
): Promise<void> {
  const db = context.get('db');
  const tags = await deleteProjectEmailDestinations(db, projectId);
  for (const tag of tags) {
    await runEmailDestinationCleanup(
      db,
      { accountId: context.env.CF_ACCOUNT_ID, apiToken: context.env.CF_API_TOKEN },
      tag,
    );
  }
}

/** Disable project email assignments and record durable provider cleanup. */
async function cleanupProjectEmailAssignments(
  context: Context<ApiEnv>,
  projectId: string,
): Promise<void> {
  const db = context.get('db');
  // New connection-backed assignments are independent of project cascade.
  // Disable authority first; provider cleanup remains in the operation ledger
  // even if project teardown later removes its owning row.
  const assignments = await db
    .select()
    .from(emailDomainRoutes)
    .where(eq(emailDomainRoutes.project_id, projectId));
  for (const assignment of assignments) {
    if (assignment.desired_state === 'removed') {
      // An administrator may remove an owner-managed assignment while leaving
      // its connection resources for the manager. Project teardown inherits
      // cleanup authority, but only after the last live sibling is gone.
      const [connection] = await db
        .select({ id: emailZoneConnections.id, credentialId: emailZoneConnections.credential_id })
        .from(emailZoneConnections)
        .where(eq(emailZoneConnections.id, assignment.connection_id))
        .limit(1);
      if (!connection?.credentialId) {
        continue;
      }
      const [sibling] = await db
        .select({ id: emailDomainRoutes.id })
        .from(emailDomainRoutes)
        .where(
          and(
            eq(emailDomainRoutes.connection_id, connection.id),
            ne(emailDomainRoutes.id, assignment.id),
            ne(emailDomainRoutes.desired_state, 'removed'),
          ),
        )
        .limit(1);
      if (sibling) {
        continue;
      }
    }
    // The durable intent must exist before the project can cascade away.
    // A provider failure after that point is safe to reconcile later.
    const opId = await requestEmailDomainRemove(
      db,
      context.env,
      assignment.id,
      { kind: 'system' },
      `teardown:${projectId}:${assignment.id}`,
      projectId,
    );
    if (!opId) {
      continue;
    }
    try {
      await runEmailOperation(db, context.env, opId);
    } catch (error) {
      // The disabled assignment and connection survive project deletion; the
      // scheduled reconciler or operator can inspect and resume the cleanup.
      console.error(
        '[email] project teardown left pending connection cleanup',
        assignment.id,
        error,
      );
    }
  }
}
