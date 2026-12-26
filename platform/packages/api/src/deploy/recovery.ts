import { retry, within } from '@void/deploy-core/async';
import { and, desc, eq, gt, ne, or, sql as drizzleSql } from 'drizzle-orm';
import { publishAppCallRouting } from '../app-calls.ts';
import { DEFAULT_DISPATCH_NAMESPACE } from '../constants.ts';
import { clearCronScheduler, syncCronScheduler } from '../cron-scheduler-client.ts';
import {
  beginDeploymentCompensation,
  getProject,
  getUser,
  getDeployment,
  holdsDeploymentCompensation,
  refreshRollbackLease,
  cancelDeployment,
  updateDeploymentStatus,
  releaseDeploymentCompensation,
  deleteRollbackLease,
  updateRollbackLeaseState,
  getDomainsByProjectId,
  getProjectResources,
  getAllProjectDeployments,
  markDeploymentRetained,
  setActiveDeployment,
  updateProjectType,
  TERMINAL_DEPLOYMENT_STATUSES,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { InvocationBudget } from '../invocation-budget.ts';
import { resolvePlanLimits } from '../plans.ts';
import { requireProjectCapability } from '../project-access.ts';
import { ProjectRequiresNormalizationError, requireNormalizedProject } from '../project-state.ts';
import {
  addQueueConsumer,
  removeQueueConsumer,
  getDispatchWorkerProxyToken,
} from '../provisioning/cloudflare-api.ts';
import {
  DurableObjectHostsNotInPlaceError,
  finishAfterHostMoves,
  moveDurableObjectHosts,
} from '../provisioning/durable-objects.ts';
import { reconcileManagedResources } from '../provisioning/reconcile.ts';
import { requestRotationIfReplacingUntrustedCode } from '../proxy-token-rotation.ts';
import {
  PENDING_ASSET_DEPLOYMENT_MS,
  readRecentAssetDeployments,
  recentAssetDeploymentsKey,
  RECENT_ASSET_DEPLOYMENT_LIMIT,
  queueRouteKey,
  queueRouteRecord,
} from '../routing-records.ts';
import type { RecentAssetDeployments } from '../routing-records.ts';
import { domainRouteKey, projectRouteKey } from '../routing.ts';
import { buildRoutingJson, buildStaticRoutingJson, computeDispatchLimits } from '../routing.ts';
import { deployments, projects } from '../schema.ts';
import { enqueueSecurityScanInTx } from '../security/enqueue.ts';
import type { SecurityScanEnqueued } from '../security/enqueue.ts';
import type { DeployManifest, Deployment, Project } from '../types.ts';
import {
  markUnusedProjectSubdomains,
  openProjectSubdomains,
  switchProjectProtection,
} from '../zero-trust/project.ts';
import {
  PROJECT_DELETING_ERROR_MESSAGE,
  SUPERSEDED_BUILD_ERROR_MESSAGE,
  assertBoundBuildStillActive,
  assertDeploymentNotCanceled,
} from './guards.ts';
import { deploymentAssetCount } from './serving-assets.ts';

export const CUTOVER_RECOVERY_STALE_MS = 90 * 60 * 1000;

const DEPLOYMENT_CANCEL_STALE_MS = 10 * 60 * 1000;

export const cutoverIntentKey = (deploymentId: string): string => `cutover-intent:${deploymentId}`;

export const cutoverReadyKey = (deploymentId: string): string => `cutover-ready:${deploymentId}`;

export const cutoverCompensatedKey = (deploymentId: string): string =>
  `cutover-compensated:${deploymentId}`;

/**
 * Flip a protected cutover to live under the project lock. Aborts when the
 * project is being deleted, another owner took over the cutover markers, the
 * deployment was canceled, or the bound build was superseded.
 *
 * Writes the security scan row in the same transaction (spec §6.1) and returns it;
 * the caller hands it to `finishSecurityScanEnqueue` after this resolves.
 */
export async function commitCutoverLive(
  db: Db,
  routing: KVNamespace,
  input: Readonly<{
    projectId: string;
    actorId: string;
    deploymentId: string;
    cutoverOwnerId: string;
    deployBuild: string | undefined;
    projectType: Project['type'];
    manifest: DeployManifest;
    env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES' | 'STATIC_ASSETS_R2'>;
  }>,
): Promise<SecurityScanEnqueued | null> {
  const { projectId, deploymentId, cutoverOwnerId } = input;
  const { scan, outgoingId } = await db.transaction(async (tx) => {
    await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const lockedProject = await getProject(tx, projectId);
    if (!lockedProject || lockedProject.status === 'deleting') {
      throw new Error(PROJECT_DELETING_ERROR_MESSAGE);
    }
    await requireActiveDeployAccess(tx, projectId, input.actorId);
    const [intent, ready] = await Promise.all([
      routing.get(cutoverIntentKey(deploymentId)).then(parseCutoverMarker),
      routing.get(cutoverReadyKey(deploymentId)).then(parseCutoverMarker),
    ]);
    if (
      intent?.ownerId !== cutoverOwnerId ||
      ready?.ownerId !== cutoverOwnerId ||
      intent.projectId !== projectId ||
      ready.projectId !== projectId
    ) {
      throw new Error(SUPERSEDED_BUILD_ERROR_MESSAGE);
    }
    await assertDeploymentNotCanceled(tx, deploymentId);
    // Re-check the bound build under a row lock before going live. The
    // up-front guard can pass and then a newer GitHub Actions run
    // supersede (cancel) this build while we spent minutes building and
    // uploading; without this re-check a superseded runner would still
    // go live with stale code. See `assertBoundBuildStillActive`.
    await assertBoundBuildStillActive(tx, input.deployBuild, projectId);
    // Asset GC takes this same project lock and protects hashes from every
    // nonterminal deployment. Serving placement was persisted before cutover
    // began, so no final object-store scan is needed.
    await updateDeploymentStatus(tx, deploymentId, 'live', undefined, { force: true });
    await updateProjectType(tx, projectId, input.projectType);
    await requestRotationIfReplacingUntrustedCode(tx, projectId, deploymentId);
    await setActiveDeployment(tx, projectId, deploymentId);
    await markDeploymentRetained(tx, deploymentId, true);
    const scan = await enqueueSecurityScanInTx(tx, input.env, {
      projectId,
      deploymentId,
      trigger: 'deploy',
    });
    // After the scan is queued: it skips a protected project only while the project is settled.
    await markUnusedProjectSubdomains(tx, projectId, input.manifest);
    return { scan, outgoingId: lockedProject.active_deployment_id };
  });

  await publishRecentAssetDeployments(db, input.env, projectId, deploymentId, outgoingId);
  return scan;
}

const RECENT_ASSETS_RETRY_MS = 1200;
const RECENT_ASSETS_DEADLINE_MS = 2000;

/**
 * The only writer of a project's recent asset deployments. Call it under the project lock. A cutover
 * may end only its own `pending` entry, since a newer one can already have replaced it, so `change`
 * gets the record with `deploymentId` no longer pending and anyone else's entry kept, and whether it was.
 * It returns null to write nothing.
 *
 * It tries twice. R2 allows one write a second to a key, and a small deploy can commit sooner than
 * that after its announcement.
 *
 * The record only helps, so a deploy never waits long for it or fails with it: everything here shares
 * one deadline, well inside the 10 seconds a transaction may sit idle. R2 calls can't be aborted, so a
 * write that was given up on can land after the lock is gone. It is conditional on the version it
 * read, so it can't replace a newer record. Failures are logged, and an entry one leaves behind lapses.
 */
async function updateRecentAssets(
  env: Pick<ApiEnv['Bindings'], 'STATIC_ASSETS_R2'>,
  projectId: string,
  deploymentId: string,
  change: (recent: RecentAssetDeployments, wasPending: boolean) => RecentAssetDeployments | null,
): Promise<void> {
  const key = recentAssetDeploymentsKey(projectId);
  const update = async (signal: AbortSignal) => {
    const stored = await env.STATIC_ASSETS_R2.get(key);
    const recent = readRecentAssetDeployments(stored && (await stored.text()));
    const wasPending = recent.pending === deploymentId;
    const next = change(wasPending ? { deployments: recent.deployments } : recent, wasPending);
    if (!next) {
      return;
    }
    signal.throwIfAborted();
    const written = await env.STATIC_ASSETS_R2.put(key, JSON.stringify(next), {
      onlyIf: stored ? { etagMatches: stored.etag } : { etagDoesNotMatch: '*' },
    });
    if (!written) {
      throw new Error('The recent asset deployments changed while they were updated');
    }
  };
  try {
    await within(
      {
        ms: RECENT_ASSETS_DEADLINE_MS,
        reason: () => new Error('Updating the recent asset deployments timed out'),
      },
      (signal) =>
        retry(() => update(signal), {
          delays: [RECENT_ASSETS_RETRY_MS],
          retryOn: () => true,
          signal,
        }),
    );
  } catch (error) {
    logRecentAssetsFailure(projectId, deploymentId, error);
  }
}

function logRecentAssetsFailure(projectId: string, deploymentId: string, error: unknown): void {
  console.warn(
    JSON.stringify({
      event: 'recent-asset-deployment-record-failed',
      projectId,
      deploymentId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

/**
 * Let dispatch find the files of both sides of a cutover from the moment routing changes. A request
 * can see either routing record for a while, and ask for a file only the other deployment has.
 *
 * The deployment going live becomes `pending` until its commit is published. The live one is usually
 * listed already, but not on the first deploy after a platform upgrade or after a failed write.
 *
 * Call this under the project lock, before the first routing write and once the deployment's asset index
 * exists: a request that looks for a missing index makes KV report it missing for a minute. Whatever
 * puts routing back must call `withdrawAssetCutover`.
 */
export async function announceAssetCutover(
  tx: Db,
  env: Pick<ApiEnv['Bindings'], 'STATIC_ASSETS_R2'>,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  const [live] = await tx
    .select({
      id: deployments.id,
      hasAssets: drizzleSql<boolean>`${deployments.asset_count} > 0 OR ${deployments.asset_hashes} <> '{}'`,
    })
    .from(projects)
    .innerJoin(deployments, eq(deployments.id, projects.active_deployment_id))
    .where(eq(projects.id, projectId));
  // A project's first deployment replaces nothing.
  if (!live) {
    return;
  }
  await updateRecentAssets(env, projectId, deploymentId, (recent) => ({
    deployments:
      live.hasAssets && !recent.deployments.includes(live.id)
        ? [live.id, ...recent.deployments].slice(0, RECENT_ASSET_DEPLOYMENT_LIMIT)
        : recent.deployments,
    pending: deploymentId,
    pendingUntil: Date.now() + PENDING_ASSET_DEPLOYMENT_MS,
  }));
}

/**
 * End the `pending` entry of a cutover that didn't commit. Call this under the project lock, along with
 * restoring its routing. Dispatch reads the list from R2 on every lookup, so it takes effect at once,
 * unlike deleting the deployment's index, which KV and dispatch cache.
 */
export async function withdrawAssetCutover(
  env: Pick<ApiEnv['Bindings'], 'STATIC_ASSETS_R2'>,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  await updateRecentAssets(env, projectId, deploymentId, (recent, wasPending) =>
    wasPending ? recent : null,
  );
}

export async function publishRecentAssetDeployments(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'STATIC_ASSETS_R2'>,
  projectId: string,
  deploymentId: string,
  outgoingId: string | null,
): Promise<void> {
  // Publish only committed history. Serialize the snapshot with the next cutover and project deletion.
  try {
    await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ active: projects.active_deployment_id, status: projects.status })
        .from(projects)
        .where(eq(projects.id, projectId))
        .for('update');
      if (current?.active !== deploymentId || current.status === 'deleting') {
        return;
      }
      const recent = await tx
        .select({ id: deployments.id })
        .from(deployments)
        .where(
          and(
            eq(deployments.project_id, projectId),
            eq(deployments.retained, true),
            eq(deployments.status, 'live'),
            or(gt(deployments.asset_count, 0), ne(deployments.asset_hashes, '{}')),
          ),
        )
        .orderBy(
          drizzleSql`CASE WHEN ${deployments.id} = ${deploymentId} THEN 0 WHEN ${deployments.id} = ${outgoingId} THEN 1 ELSE 2 END`,
          desc(deployments.created_at),
          desc(deployments.id),
        )
        .limit(RECENT_ASSET_DEPLOYMENT_LIMIT);
      await updateRecentAssets(env, projectId, deploymentId, (record) => ({
        ...record,
        deployments: recent.map((row) => row.id),
      }));
    });
  } catch (error) {
    logRecentAssetsFailure(projectId, deploymentId, error);
  }
}

export async function requireActiveDeployAccess(db: Db, projectId: string, actorUserId: string) {
  return requireProjectCapability(db, projectId, actorUserId, 'deploy');
}

export function databaseTimestampMs(value: string): number | null {
  const withSeparator = value.includes('T') ? value : value.replace(' ', 'T');
  const withZone = /[+-]\d{2}$/.test(withSeparator)
    ? `${withSeparator}:00`
    : /(?:Z|[+-]\d{2}:?\d{2})$/i.test(withSeparator)
      ? withSeparator
      : `${withSeparator}Z`;
  const parsed = new Date(withZone).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export type CutoverMarker = {
  projectId: string;
  ownerId: string;
  buildId: string | null;
};

export function parseCutoverMarker(raw: string | null): CutoverMarker | null {
  if (!raw) {
    return null;
  }
  try {
    const marker = JSON.parse(raw) as Partial<CutoverMarker>;
    if (
      typeof marker.projectId !== 'string' ||
      typeof marker.ownerId !== 'string' ||
      (marker.buildId !== null && typeof marker.buildId !== 'string')
    ) {
      return null;
    }
    return marker as CutoverMarker;
  } catch {
    return null;
  }
}

export function resolvePersistedDeploymentType(
  manifest: DeployManifest,
  deployment: Deployment,
  committedProjectType?: Project['type'],
): 'void' | 'spa' | 'static' | 'framework' {
  if (manifest.type) {
    return manifest.type;
  }
  if (manifest.framework) {
    return 'framework';
  }
  if (deployment.bundle_stored || manifest.workerMain) {
    return 'void';
  }
  if (committedProjectType) {
    return committedProjectType;
  }
  return manifest.assetConfig?.not_found_handling === 'single-page-application' ? 'spa' : 'static';
}

async function resolveCutoverProxyToken(
  env: ApiEnv['Bindings'],
  workerName: string,
  projectId: string,
): Promise<string> {
  const lookup = await getDispatchWorkerProxyToken(
    env.CF_ACCOUNT_ID,
    env.CF_API_TOKEN,
    env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
    workerName,
  );
  if (lookup.kind === 'found') {
    return lookup.token;
  }
  if (lookup.kind === 'error') {
    throw lookup.error;
  }
  // Only Workers from before the binding lack it. Their token was a generation-0
  // token, which the platform no longer mints, so the project needs a new deploy.
  throw new Error(
    `cutover recovery: Worker ${workerName} of project ${projectId} has no __VOID_PROXY_TOKEN binding. Redeploy the project.`,
  );
}

/** Make every persisted custom-domain key match one authoritative route. */
export async function reconcileProjectDomainRoutes(
  env: ApiEnv['Bindings'],
  domains: Awaited<ReturnType<typeof getDomainsByProjectId>>,
  routingJson: string | null,
): Promise<void> {
  for (const domain of domains) {
    const key = domainRouteKey(domain.hostname);
    if (domain.status === 'active' && routingJson !== null) {
      await env.ROUTING.put(key, routingJson);
    } else {
      // A hostname can become active at Cloudflare and have its route written
      // immediately before the PostgreSQL status update is interrupted. Treat
      // every persisted domain row as an authoritative key inventory so
      // recovery removes that pending-row/live-KV crash residue as well as
      // updating currently active domains.
      await env.ROUTING.delete(key);
    }
  }
}

/** Queue names declared by any of the project's persisted deployments. */
async function persistedQueueNames(db: Db, projectId: string): Promise<Set<string>> {
  const names = new Set<string>();
  for (const row of await getAllProjectDeployments(db, projectId)) {
    try {
      const rowManifest = row.manifest ? (JSON.parse(row.manifest) as DeployManifest) : null;
      for (const queue of rowManifest?.queues ?? []) {
        names.add(queue.name);
      }
    } catch {
      // Corrupt historical metadata cannot authorize a queue write.
    }
  }
  return names;
}

async function detachProjectQueue(
  env: ApiEnv['Bindings'],
  resources: Awaited<ReturnType<typeof getProjectResources>>,
  dispatchWorkerName: string,
  projectId: string,
  queueName: string,
): Promise<void> {
  const resource = resources.find(
    (entry) => entry.type === 'queue' && entry.binding_name === queueName,
  );
  if (resource) {
    await removeQueueConsumer(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      resource.cf_id,
      dispatchWorkerName,
    );
  }
  await env.ROUTING.delete(queueRouteKey(projectId, queueName));
}

/**
 * Idempotently make every authoritative external surface match one deployment.
 * With `verifyHosts`, Durable Object hosts are only checked, and one not on
 * `deployment`'s release throws `DurableObjectHostsNotInPlaceError`: a restore
 * moves hosts outside the project lock first (`finishAfterHostMoves`).
 */
export async function replayDeploymentCutover(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
  deployment: Deployment,
  committedProjectType?: Project['type'],
  options: Readonly<{ restoreCommitted?: boolean; verifyHosts?: boolean }> = {},
): Promise<void> {
  const currentOwner = await getUser(db, project.user_id);
  if (!currentOwner) {
    throw new Error('project owner is unavailable during routing publication');
  }
  const planLimits = await resolvePlanLimits(db, currentOwner.plan);
  if (!deployment.manifest) {
    throw new Error(`deployment ${deployment.id} has no manifest for cutover recovery`);
  }
  const manifest = JSON.parse(deployment.manifest) as DeployManifest;
  const targetType = resolvePersistedDeploymentType(manifest, deployment, committedProjectType);
  const isStatic = targetType === 'static' || targetType === 'spa';
  const workerName = `user-${project.slug}-${deployment.id}`;
  const existingRouting = await env.ROUTING.get(projectRouteKey(project));
  const existingEntry = existingRouting
    ? (JSON.parse(existingRouting) as { suspended?: string })
    : {};
  // Restoring committed code must not wait for Zero Trust reconciliation. The
  // publication resolver fails closed, as deploy compensation does. Promoting
  // a new deployment keeps the strict readiness gate.
  const { zeroTrust, afterRouting } = await switchProjectProtection(
    env,
    db,
    project.id,
    manifest,
    options,
  );
  const hasAssets = deploymentAssetCount(deployment) > 0;
  const routingJson = isStatic
    ? buildStaticRoutingJson({
        privatePreview: Boolean(project.preview_client_id),
        projectId: project.id,
        userId: project.user_id,
        deploymentId: deployment.id,
        assetConfig:
          manifest.assetConfig ??
          ({
            not_found_handling: targetType === 'spa' ? 'single-page-application' : '404-page',
          } as const),
        manifest,
        suspended: existingEntry.suspended,
        zeroTrust,
      })
    : buildRoutingJson({
        privatePreview: Boolean(project.preview_client_id),
        workerName,
        projectId: project.id,
        userId: project.user_id,
        manifest,
        deploymentId: deployment.id,
        dispatchLimits: computeDispatchLimits(planLimits, manifest.limits),
        suspended: existingEntry.suspended,
        hasCrons: !!manifest.schedules?.length,
        assetManifestId: hasAssets ? deployment.id : undefined,
        assetConfig: hasAssets ? manifest.assetConfig : undefined,
        zeroTrust,
        appCalls: await publishAppCallRouting(env, project, manifest),
      });

  // Complete every PostgreSQL read and validation before the first external
  // mutation. A failed statement aborts its surrounding recovery transaction;
  // if it happened after a KV/DO/Queue write, that same transaction could no
  // longer persist `compensating` or restore the authoritative deployment.
  const domains = await getDomainsByProjectId(db, project.id);
  const resources = await getProjectResources(db, project.id);
  const historicalQueueNames = await persistedQueueNames(db, project.id);
  const desiredQueues = isStatic ? [] : (manifest.queues ?? []);
  const desiredQueueNames = new Set(desiredQueues.map((queue) => queue.name));
  const desiredQueueResources = desiredQueues.map((queue) => {
    const resource = resources.find(
      (entry) => entry.type === 'queue' && entry.binding_name === queue.name,
    );
    if (!resource) {
      throw new Error(`cutover recovery is missing queue resource ${queue.name}`);
    }
    return { queue, resource };
  });
  const needsProxyToken = !isStatic && (!!manifest.schedules?.length || desiredQueues.length > 0);
  // The token the replayed Worker holds, which may be older than the issued one.
  const proxyToken = needsProxyToken
    ? await resolveCutoverProxyToken(env, workerName, project.id)
    : null;

  await reconcileManagedResources(
    env,
    db,
    project.id,
    deployment.id,
    manifest,
    undefined,
    undefined,
    { verifyHosts: options.verifyHosts },
  );
  await env.ROUTING.put(projectRouteKey(project), routingJson);
  await reconcileProjectDomainRoutes(env, domains, routingJson);
  await afterRouting();
  if (!isStatic && manifest.schedules?.length) {
    if (!proxyToken) {
      throw new Error('cutover recovery requires the Worker proxy token for schedules');
    }
    await syncCronScheduler(env, project.id, {
      workerName,
      schedules: manifest.schedules,
      proxyToken,
    });
  } else {
    await clearCronScheduler(env, project.id);
  }

  const dispatchWorkerName = env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
  for (const { queue, resource } of desiredQueueResources) {
    const consumer = await addQueueConsumer(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      resource.cf_id,
      dispatchWorkerName,
      {
        ...(queue.maxBatchSize !== null &&
          queue.maxBatchSize !== undefined && { batch_size: queue.maxBatchSize }),
        ...(queue.maxBatchTimeout !== null &&
          queue.maxBatchTimeout !== undefined && {
            max_wait_time_ms: queue.maxBatchTimeout * 1000,
          }),
        ...(queue.maxRetries !== null &&
          queue.maxRetries !== undefined && { max_retries: queue.maxRetries }),
        ...(queue.maxConcurrency !== null &&
          queue.maxConcurrency !== undefined && { max_concurrency: queue.maxConcurrency }),
        ...(queue.retryDelay !== null &&
          queue.retryDelay !== undefined && { retry_delay: queue.retryDelay }),
      },
    );
    if (consumer.status === 'conflict') {
      throw new Error(`queue consumer conflict: ${queue.name} owned by ${consumer.ownerScript}`);
    }
    const route = queueRouteRecord({
      workerName,
      projectId: project.id,
      queueName: queue.name,
      proxyToken: proxyToken ?? undefined,
      limits: computeDispatchLimits(planLimits, manifest.limits),
    });
    await env.ROUTING.put(route.key, route.value);
  }

  for (const queueName of historicalQueueNames) {
    if (!desiredQueueNames.has(queueName)) {
      await detachProjectQueue(env, resources, dispatchWorkerName, project.id, queueName);
    }
  }
}

export async function clearProjectExternalState(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
  { verifyHosts = false }: { verifyHosts?: boolean } = {},
): Promise<void> {
  // As in replayDeploymentCutover, finish DB work before any external delete
  // so a PostgreSQL error cannot strand a partially-cleared project while also
  // preventing the caller from persisting its compensation fence.
  const domains = await getDomainsByProjectId(db, project.id);
  const resources = await getProjectResources(db, project.id);
  const queueNames = await persistedQueueNames(db, project.id);

  await reconcileManagedResources(env, db, project.id, null, null, undefined, undefined, {
    verifyHosts,
  });
  await markUnusedProjectSubdomains(db, project.id, null);
  const afterRouting = await openProjectSubdomains(env, db, project.id, null);
  await env.ROUTING.delete(projectRouteKey(project));
  await reconcileProjectDomainRoutes(env, domains, null);
  await afterRouting();
  await clearCronScheduler(env, project.id);
  const dispatchWorkerName = env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
  for (const queueName of queueNames) {
    await detachProjectQueue(env, resources, dispatchWorkerName, project.id, queueName);
  }
}

export type SandboxDrainDeploymentSettlement = Readonly<{
  state: 'terminal' | 'cancel_requested' | 'waiting' | 'recovery_incomplete';
}>;

/** A rollback lease left `running` this long is treated as abandoned. */
const ROLLBACK_LEASE_STALE_MS = 30 * 60 * 1000;

/**
 * The time host moves that restore a deployment under a claim may take: until
 * the claim taken at `claimedAt` looks abandoned after `staleMs`, and in a
 * queued run, no longer than its `cutover` budget. The invocation's last 90
 * seconds are left for the locked finish.
 */
export function hostRestoreBudget(
  cutover: InvocationBudget | undefined,
  claimedAt = Date.now(),
  staleMs = CUTOVER_RECOVERY_STALE_MS,
): InvocationBudget {
  const claimLeftMs = claimedAt + staleMs - Date.now();
  return cutover ? cutover.share(claimLeftMs) : new InvocationBudget(claimLeftMs);
}

/** What a drain claimed under the lock, to restore outside it. */
type SandboxDrainClaim = Readonly<{
  projectId: string;
  committed: Deployment | null;
  claimedAt: number;
  staleMs: number;
  /** Throws once another recovery owns the deployment. */
  owns: () => Promise<void>;
  /**
   * Lets the next recovery or deploy take the deployment at once, if this
   * recovery still owns it. Runs however the restore ends.
   */
  release: () => Promise<void>;
  /**
   * Restores every surface under the lock and settles the deployment. Throws
   * `DurableObjectHostsNotInPlaceError` to move hosts again, unless this is
   * the `lastAttempt`.
   */
  finish: (tx: Db, lastAttempt: boolean) => Promise<SandboxDrainDeploymentSettlement>;
}>;

/**
 * Settle one abandoned deployment before the managed Sandbox drain deletes its
 * container. Ordinary requests receive the same two-phase cancellation grace
 * used by deploy admission. A protected cutover or rollback lease is claimed
 * under the project lock: a cutover by replacing its owner marker and
 * refreshing its compensation, a lease by adopting it. Durable Object hosts
 * then move back outside the lock, and a second locked transaction restores
 * every other surface to PostgreSQL's committed active deployment.
 * `cutover` is the host move budget of the queued run doing this.
 */
export async function settleDeploymentForSandboxDrain(
  env: ApiEnv['Bindings'],
  db: Db,
  deploymentId: string,
  options: { expiredInvocation?: boolean; reason?: string; cutover?: InvocationBudget } = {},
): Promise<SandboxDrainDeploymentSettlement> {
  const reason = options.reason ?? 'legacy managed Sandbox drain';
  const initial = await getDeployment(db, deploymentId);
  if (!initial || TERMINAL_DEPLOYMENT_STATUSES.includes(initial.status)) {
    return { state: 'terminal' };
  }

  const markerKeys: Array<string> = [];
  const claimed = await db.transaction(
    async (tx): Promise<SandboxDrainDeploymentSettlement | SandboxDrainClaim> => {
      await tx.execute(
        drizzleSql`SELECT id FROM projects WHERE id = ${initial.project_id} FOR UPDATE`,
      );
      const deployment = await getDeployment(tx, deploymentId);
      if (!deployment || TERMINAL_DEPLOYMENT_STATUSES.includes(deployment.status)) {
        return { state: 'terminal' };
      }
      const updatedAtMs = databaseTimestampMs(deployment.updated_at);
      if (updatedAtMs === null) {
        return { state: 'waiting' };
      }
      const ageMs = Date.now() - updatedAtMs;
      if (deployment.source === 'rollback-lease') {
        const project = await getProject(tx, deployment.project_id);
        if (!project || project.status === 'deleting' || !deployment.manifest) {
          return { state: 'recovery_incomplete' };
        }
        let lease: {
          targetDeploymentId: string;
          state: 'running' | 'retryable' | 'applied';
          ownerId: string;
        };
        try {
          const parsed = JSON.parse(deployment.manifest) as Partial<typeof lease>;
          if (
            typeof parsed.targetDeploymentId !== 'string' ||
            typeof parsed.ownerId !== 'string' ||
            (parsed.state !== 'running' &&
              parsed.state !== 'retryable' &&
              parsed.state !== 'applied')
          ) {
            return { state: 'recovery_incomplete' };
          }
          lease = parsed as typeof lease;
        } catch {
          return { state: 'recovery_incomplete' };
        }
        if (lease.state === 'applied') {
          if (project.active_deployment_id !== lease.targetDeploymentId) {
            return { state: 'recovery_incomplete' };
          }
          return {
            state: (await deleteRollbackLease(tx, deployment.id, lease.ownerId))
              ? 'terminal'
              : 'waiting',
          };
        }
        if (lease.state === 'running' && ageMs < ROLLBACK_LEASE_STALE_MS) {
          return { state: 'waiting' };
        }

        try {
          await requireNormalizedProject(tx, project);
        } catch (error) {
          if (error instanceof ProjectRequiresNormalizationError) {
            return { state: 'recovery_incomplete' };
          }
          throw error;
        }
        const owner = await getUser(tx, project.user_id);
        if (!owner) {
          return { state: 'recovery_incomplete' };
        }
        const recoveryOwnerId = crypto.randomUUID();
        // A running lease keeps out deploys and rollbacks, so this recovery
        // can move hosts outside the lock until the lease looks abandoned.
        const adopted = await updateRollbackLeaseState(
          tx,
          deployment.id,
          lease.targetDeploymentId,
          'running',
          recoveryOwnerId,
          lease.ownerId,
        );
        if (!adopted) {
          return { state: 'waiting' };
        }
        const markRetryable = (lockedTx: Db) =>
          updateRollbackLeaseState(
            lockedTx,
            deployment.id,
            lease.targetDeploymentId,
            'retryable',
            recoveryOwnerId,
            recoveryOwnerId,
          );
        return {
          projectId: project.id,
          committed: project.active_deployment_id
            ? await getDeployment(tx, project.active_deployment_id)
            : null,
          claimedAt: Date.now(),
          staleMs: ROLLBACK_LEASE_STALE_MS,
          owns: async () => {
            if (!(await refreshRollbackLease(db, deployment.id, recoveryOwnerId))) {
              throw new Error('The rollback lease recovery lost its lease.');
            }
          },
          release: async () => {
            await markRetryable(db);
          },
          finish: async (lockedTx, lastAttempt) => {
            // A request that adopted the lease once it looked abandoned
            // restores the project itself: write nothing after it.
            if (!(await refreshRollbackLease(lockedTx, deployment.id, recoveryOwnerId))) {
              return { state: 'waiting' };
            }
            const lockedProject = await getProject(lockedTx, project.id);
            if (!lockedProject || lockedProject.status === 'deleting') {
              return { state: 'recovery_incomplete' };
            }
            try {
              await restoreCommittedProject(env, lockedTx, lockedProject, lease.targetDeploymentId);
            } catch (error) {
              if (error instanceof DurableObjectHostsNotInPlaceError && !lastAttempt) {
                throw error;
              }
              console.error('[deploy-recovery] rollback lease restore failed', {
                deploymentId: deployment.id,
                err: error instanceof Error ? error.message : String(error),
              });
              await markRetryable(lockedTx);
              return { state: 'recovery_incomplete' };
            }
            return {
              state: (await deleteRollbackLease(lockedTx, deployment.id, recoveryOwnerId))
                ? 'terminal'
                : 'recovery_incomplete',
            };
          },
        };
      }

      if (deployment.status !== 'cutover' && deployment.status !== 'compensating') {
        if (deployment.status !== 'canceling') {
          const requested = await cancelDeployment(tx, deployment.id, reason);
          return { state: requested ? 'cancel_requested' : 'waiting' };
        }
        if (!options.expiredInvocation && ageMs < DEPLOYMENT_CANCEL_STALE_MS) {
          return { state: 'waiting' };
        }
        await updateDeploymentStatus(tx, deployment.id, 'canceled', reason, { force: true });
        return { state: 'terminal' };
      }

      const project = await getProject(tx, deployment.project_id);
      if (!project || project.status === 'deleting') {
        return { state: 'waiting' };
      }
      const compensatedKey = cutoverCompensatedKey(deployment.id);
      const [intentRaw, compensated] = await Promise.all([
        env.ROUTING.get(cutoverIntentKey(deployment.id)),
        env.ROUTING.get(compensatedKey),
      ]);
      const settle = async (lockedTx: Db, message: string) => {
        await updateDeploymentStatus(
          lockedTx,
          deployment.id,
          options.expiredInvocation ? 'canceling' : 'failed',
          options.reason ?? message,
          { force: true },
        );
        markerKeys.push(
          cutoverIntentKey(deployment.id),
          cutoverReadyKey(deployment.id),
          compensatedKey,
        );
        return { state: 'terminal' } as const;
      };
      if (compensated === project.id) {
        return settle(tx, 'cutover compensation completed');
      }
      // A fresh compensation moves Durable Object hosts back outside the
      // project lock; wait for it as for a fresh cutover.
      if (!options.expiredInvocation && ageMs < CUTOVER_RECOVERY_STALE_MS) {
        return { state: 'waiting' };
      }

      try {
        await requireNormalizedProject(tx, project);
      } catch (error) {
        if (error instanceof ProjectRequiresNormalizationError) {
          return { state: 'recovery_incomplete' };
        }
        throw error;
      }
      const committedActiveDeploymentId = project.active_deployment_id;
      if (committedActiveDeploymentId === deployment.id) {
        return { state: 'waiting' };
      }
      const owner = await getUser(tx, project.user_id);
      if (!owner) {
        return { state: 'recovery_incomplete' };
      }

      const intent = parseCutoverMarker(intentRaw);
      const recoveryMarker: CutoverMarker = {
        projectId: project.id,
        ownerId: crypto.randomUUID(),
        buildId: intent?.buildId ?? null,
      };
      // This durable owner change is the fence checked by the original cutover
      // and by its compensation path before either may mutate another surface.
      await env.ROUTING.put(cutoverIntentKey(deployment.id), JSON.stringify(recoveryMarker));
      // A fresh compensation keeps deploys and other recoveries out while this
      // one moves hosts outside the lock.
      const claim = await beginDeploymentCompensation(tx, deployment.id, [
        'cutover',
        'compensating',
      ]);
      if (claim === null) {
        return { state: 'waiting' };
      }
      return {
        projectId: project.id,
        committed: committedActiveDeploymentId
          ? await getDeployment(tx, committedActiveDeploymentId)
          : null,
        claimedAt: Date.now(),
        staleMs: CUTOVER_RECOVERY_STALE_MS,
        owns: async () => {
          if (!(await holdsDeploymentCompensation(db, deployment.id, claim))) {
            throw new Error('The cutover recovery lost its claim.');
          }
        },
        release: () => releaseDeploymentCompensation(db, deployment.id, claim),
        finish: async (lockedTx, lastAttempt) => {
          if (!(await holdsDeploymentCompensation(lockedTx, deployment.id, claim))) {
            return { state: 'waiting' };
          }
          const lockedProject = await getProject(lockedTx, project.id);
          if (!lockedProject || lockedProject.status === 'deleting') {
            return { state: 'waiting' };
          }
          try {
            await restoreCommittedProject(env, lockedTx, lockedProject, deployment.id);
            // Persist this before the database transition so a lost COMMIT
            // acknowledgement can be completed safely by the next drain request.
            await env.ROUTING.put(compensatedKey, project.id);
          } catch (error) {
            if (error instanceof DurableObjectHostsNotInPlaceError && !lastAttempt) {
              throw error;
            }
            console.error('[deploy-recovery] cutover restore failed', {
              deploymentId: deployment.id,
              err: error instanceof Error ? error.message : String(error),
            });
            // Nothing of this recovery is in flight any more: the next one may
            // retry at once.
            await releaseDeploymentCompensation(
              lockedTx,
              deployment.id,
              claim,
              options.reason ?? 'Sandbox drain cutover compensation incomplete',
            );
            return { state: 'recovery_incomplete' };
          }
          return settle(lockedTx, 'abandoned cutover recovered for managed Sandbox disable');
        },
      };
    },
  );

  let settlement: SandboxDrainDeploymentSettlement;
  if ('state' in claimed) {
    settlement = claimed;
  } else {
    const budget = hostRestoreBudget(options.cutover, claimed.claimedAt, claimed.staleMs);
    try {
      settlement = await finishAfterHostMoves(
        async () => {
          try {
            await moveDurableObjectHosts(env, db, claimed.projectId, claimed.committed, {
              budget,
              owns: claimed.owns,
            });
          } catch (error) {
            // A move that failed or lost its acknowledgement may still have
            // landed. The locked finish reads every host again.
            console.warn('[deploy-recovery] durable object host restore failed', {
              deploymentId,
              err: error instanceof Error ? error.message : String(error),
            });
          }
        },
        (lastAttempt) =>
          db.transaction(async (tx) => {
            await tx.execute(
              drizzleSql`SELECT id FROM projects WHERE id = ${claimed.projectId} FOR UPDATE`,
            );
            return claimed.finish(tx, lastAttempt);
          }),
        { deploymentId, budget },
      );
    } finally {
      // Every move has settled. However the restore ended, a later recovery or
      // deploy may take the deployment at once rather than once it is stale.
      await claimed.release().catch((error: unknown) => {
        console.warn('[deploy-recovery] releasing the recovery claim failed', {
          deploymentId,
          err: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  for (const markerKey of markerKeys) {
    await env.ROUTING.delete(markerKey).catch(() => {
      // The acknowledged database transition is authoritative. A later
      // recovery can safely remove any stale marker left by a failed cleanup.
    });
  }
  return settlement;
}

/**
 * Put every external surface back on the project's committed deployment, or
 * clear it when none is committed. That settles `abandonedId`, whose cutover
 * did not commit. The caller moved Durable Object hosts already, so here they
 * are only verified.
 */
export async function restoreCommittedProject(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
  abandonedId: string,
): Promise<void> {
  const committed = project.active_deployment_id
    ? await getDeployment(db, project.active_deployment_id)
    : null;
  if (committed) {
    await replayDeploymentCutover(env, db, project, committed, project.type, {
      restoreCommitted: true,
      verifyHosts: true,
    });
  } else {
    await clearProjectExternalState(env, db, project, { verifyHosts: true });
  }
  await withdrawAssetCutover(env, project.id, abandonedId);
}
