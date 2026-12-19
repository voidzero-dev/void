import { isrCacheKey } from '@void/isr';
import {
  isSharedCacheableResponse,
  resolveRevalidateTtl,
  SHARED_CACHE_POLICY_VERSION,
} from '@void/isr/core';
import type { IsrCacheMetadata } from '@void/isr/core';
import { platformProjectHostname, readPlatformApplication } from '@void/platform';
import { sql as drizzleSql } from 'drizzle-orm';
import type { Context } from 'hono';
import { requestInsightsDeployBoost } from '../analytics/insights/boost.ts';
import type { AssetManifestEntry } from '../assets.ts';
import { deleteDispatchScript } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { clearCronScheduler, syncCronScheduler } from '../cron-scheduler-client.ts';
import {
  getActiveDeployment,
  getDeployment,
  getProject,
  updateDeploymentStatus,
  beginDeploymentCutover,
  getDomainsByProjectId,
  markDeploymentRetained,
  getRetainedDeploymentsExcluding,
  getProjectResources,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import type { DeploymentRunBudget } from '../invocation-budget.ts';
import { createIsrStore } from '../isr-store.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { resolvePlanLimits, workflowScheduleLimitError } from '../plans.ts';
import { addQueueConsumer, removeQueueConsumer } from '../provisioning/cloudflare-api.ts';
import {
  deleteContainerApplicationIdempotent,
  findContainerApplication,
  perDeployContainerApplicationName,
} from '../provisioning/containers.ts';
import {
  moveDurableObjectHosts,
  reconcileManagedDurableObjects,
} from '../provisioning/durable-objects.ts';
import type { provisionBindings } from '../provisioning/provision.ts';
import { reconcileManagedResources } from '../provisioning/reconcile.ts';
import {
  deleteCandidateSandboxController,
  deleteSandboxController,
  isManagedSandbox,
} from '../provisioning/sandbox-controller.ts';
import { getDeployTimeWorker } from '../routing-limits.ts';
import { queueRouteKey, queueRouteRecord } from '../routing-records.ts';
import { domainRouteKey, projectRouteKey } from '../routing.ts';
import { buildRoutingJson, computeDispatchLimits } from '../routing.ts';
import { finishSecurityScanEnqueue } from '../security/enqueue.ts';
import { recheckPublicRequestBestEffort } from '../security/public-gate-flow.ts';
import { REASON_REQUESTS_EXCEEDED } from '../suspension.ts';
import type { PlanLimits } from '../tiers.ts';
import type {
  DeployManifest,
  DeployEvent,
  Deployment,
  Project,
  DeploymentStatus,
} from '../types.ts';
import { collectWorkerModules } from '../worker-modules.ts';
import type { WorkerModule } from '../worker-upload.ts';
import { pinnedWorkflowDeployments } from '../workflow-retention.ts';
import { resolveProjectZeroTrustRouting } from '../zero-trust/routing.ts';
import { assetPackKey } from './asset-pack.ts';
import { clearIsrCache, serializePrerenderHeaders, packIsrValue } from './cache.ts';
import {
  SUPERSEDED_BUILD_ERROR_MESSAGE,
  assertDeploymentCanProceed,
  assertDeploymentNotCanceled,
} from './guards.ts';
import type { PreviousDeployManifest } from './persisted-manifest.ts';
import { prerenderTargets, prewarmPages } from './prerender.ts';
import {
  commitCutoverLive,
  cutoverIntentKey,
  cutoverReadyKey,
  hostRestoreBudget,
  parseCutoverMarker,
} from './recovery.ts';
import type { CutoverMarker, requireActiveDeployAccess } from './recovery.ts';
import { projectPublicUrls } from './shared.ts';

export async function publishWorkerDeployment(input: {
  currentStep: string;
  readonly projectId: string;
  readonly cutoverOwnerId: string;
  readonly deployBuild: string | undefined;
  readonly context: Context<ApiEnv>;
  readonly deployment: Deployment;
  cutoverProtected: boolean;
  currentStatus: DeploymentStatus;
  readonly markPhase: (next: string) => void;
  readonly manifest: DeployManifest;
  readonly emit: (event: DeployEvent) => void;
  readonly workerBindings: Awaited<ReturnType<typeof provisionBindings>>;
  readonly withProjectCutoverFence: <T>(
    deploymentId: string,
    mutate: (
      txDb: Db,
      currentOwner: Awaited<ReturnType<typeof requireActiveDeployAccess>>['owner'],
    ) => Promise<T>,
  ) => Promise<T>;
  readonly snapshotTrackedQueueConsumer: (queueId: string, scriptName: string) => Promise<void>;
  readonly putTrackedRouting: (key: string, value: string) => Promise<void>;
  readonly workerName: string;
  readonly previousManifest: Pick<PreviousDeployManifest, 'queues'> | null;
  readonly deleteTrackedRouting: (key: string) => Promise<void>;
  logger: DeployLogger;
  readonly project: Project;
  readonly snapshotCronState: () => Promise<void>;
  readonly assetCount: number;
  readonly deployedAssetCount: number;
  readonly assetConfig: DeployManifest['assetConfig'];
  routingSwitched: boolean;
  cronSchedulerWriteAttempted: boolean;
  readonly actor: ApiEnv['Variables']['user'];
  cutoverCommitted: boolean;
  readonly planLimits: Readonly<PlanLimits>;
  /** The deployment that was live before this cutover, if any. */
  readonly previousActiveDeploymentId: string | null;
  readonly assetManifest: Record<string, AssetManifestEntry>;
  readonly dispatchNamespace: string;
  readonly deleteAssetHashesWithProjectFence: (
    knownRetainedHashes: ReadonlySet<string>,
    hashes: ReadonlyArray<string>,
  ) => Promise<number>;
  readonly evictStoredWorkerBundle: (deploymentId: string) => Promise<void>;
  orphanSweepAfterResponse: (() => Promise<void>) | null;
  readonly sweepAssetOrphansWithProjectFence: (
    knownRetainedHashes: ReadonlySet<string>,
  ) => Promise<number>;
  readonly projectDomains: Awaited<ReturnType<typeof getDomainsByProjectId>>;
  readonly workerFiles: ReadonlyArray<WorkerModule>;
  readonly originalSources?: WorkerModule;
  readonly migrationsApplied: number;
  readonly finishOrphanSweep: () => Promise<void>;
  /** What a queued deployment run has left; undefined outside one. */
  readonly budget: DeploymentRunBudget | undefined;
}) {
  const {
    projectId,
    cutoverOwnerId,
    deployBuild,
    context,
    deployment,
    markPhase,
    manifest,
    emit,
    workerBindings,
    withProjectCutoverFence,
    snapshotTrackedQueueConsumer,
    putTrackedRouting,
    workerName,
    previousManifest,
    deleteTrackedRouting,
    project,
    snapshotCronState,
    assetCount,
    deployedAssetCount,
    assetConfig,
    actor,
    planLimits,
    assetManifest,
    dispatchNamespace,
    deleteAssetHashesWithProjectFence,
    evictStoredWorkerBundle,
    sweepAssetOrphansWithProjectFence,
    projectDomains,
    workerFiles,
    originalSources,
    migrationsApplied,
    finishOrphanSweep,
  } = input;

  input.currentStep = 'cutover_intent';
  const cutoverMarker: CutoverMarker = {
    projectId,
    ownerId: cutoverOwnerId,
    buildId: deployBuild ?? null,
  };
  await context.env.ROUTING.put(cutoverIntentKey(deployment.id), JSON.stringify(cutoverMarker));
  if (!input.cutoverProtected) {
    const claimed = await beginDeploymentCutover(context.get('db'), deployment.id);
    if (!claimed) {
      throw new Error('deployment canceled');
    }
    input.cutoverProtected = true;
    input.currentStatus = 'cutover';
  }

  input.currentStep = 'queue_setup';
  markPhase('queue_setup');
  const queueNames = (manifest.queues ?? []).map((q) => q.name);
  if (queueNames.length > 0) {
    emit({ event: 'queue_setup', queues: queueNames });
  }
  const dispatchWorkerName = context.env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
  const proxyToken = workerBindings.find((b) => b.name === '__VOID_PROXY_TOKEN')?.text;
  const queueConflicts: Array<{ queue: string; ownerScript: string }> = [];
  const projectResources = await getProjectResources(context.get('db'), projectId);
  await withProjectCutoverFence(deployment.id, async (txDb, currentOwner) => {
    for (const q of manifest.queues ?? []) {
      const queueBinding = workerBindings.find(
        (binding) => binding.type === 'queue' && binding.name === q.bindingName,
      );
      if (queueBinding?.queue_id) {
        await snapshotTrackedQueueConsumer(queueBinding.queue_id, dispatchWorkerName);
      }
    }
    const settledConsumerOutcomes = await Promise.allSettled(
      (manifest.queues ?? []).map(async (q) => {
        const queueBinding = workerBindings.find(
          (b) => b.type === 'queue' && b.name === q.bindingName,
        );
        if (!queueBinding?.queue_id) {
          return null;
        }
        const consumerResult = await addQueueConsumer(
          context.env.CF_ACCOUNT_ID,
          context.env.CF_API_TOKEN,
          queueBinding.queue_id,
          dispatchWorkerName,
          {
            ...(q.maxBatchSize !== null &&
              q.maxBatchSize !== undefined && { batch_size: q.maxBatchSize }),
            ...(q.maxBatchTimeout !== null &&
              q.maxBatchTimeout !== undefined && {
                max_wait_time_ms: q.maxBatchTimeout * 1000,
              }),
            ...(q.maxRetries !== null &&
              q.maxRetries !== undefined && { max_retries: q.maxRetries }),
            ...(q.maxConcurrency !== null &&
              q.maxConcurrency !== undefined && { max_concurrency: q.maxConcurrency }),
            ...(q.retryDelay !== null &&
              q.retryDelay !== undefined && { retry_delay: q.retryDelay }),
          },
        );
        if (consumerResult.status === 'conflict') {
          emit({
            event: 'queue_consumer_conflict',
            queue: q.name,
            ownerScript: consumerResult.ownerScript,
          });
          queueConflicts.push({ queue: q.name, ownerScript: consumerResult.ownerScript });
        }
        return { q, queueBinding, status: consumerResult.status };
      }),
    );
    const consumerErrors: Array<unknown> = [];
    for (const outcome of settledConsumerOutcomes) {
      if (outcome.status === 'rejected') {
        consumerErrors.push(outcome.reason);
      }
    }
    if (consumerErrors.length > 0) {
      throw new AggregateError(consumerErrors, 'one or more queue consumers failed to sync');
    }
    const consumerOutcomes = settledConsumerOutcomes
      .filter((outcome) => outcome.status === 'fulfilled')
      .map((outcome) => outcome.value);
    if (queueConflicts.length > 0) {
      const details = queueConflicts
        .map((conflict) => `${conflict.queue} owned by ${conflict.ownerScript}`)
        .join('; ');
      throw new Error(`queue consumer conflict: ${details}`);
    }
    // Resolved inside the fence, as the routing switch does, so a plan change or
    // transfer during the deploy cannot leave the relay on the old plan.
    const queueLimits = computeDispatchLimits(
      await resolvePlanLimits(txDb, currentOwner.plan),
      manifest.limits,
    );
    for (const outcome of consumerOutcomes) {
      if (!outcome) {
        continue;
      }
      const route = queueRouteRecord({
        workerName,
        projectId,
        queueName: outcome.q.name,
        proxyToken,
        limits: queueLimits,
      });
      await putTrackedRouting(route.key, route.value);
    }
    const desiredQueueNames = new Set((manifest.queues ?? []).map((queue) => queue.name));
    for (const previousQueue of previousManifest?.queues ?? []) {
      if (!desiredQueueNames.has(previousQueue.name)) {
        const resource = projectResources.find(
          (entry) => entry.type === 'queue' && entry.binding_name === previousQueue.name,
        );
        if (resource) {
          await snapshotTrackedQueueConsumer(resource.cf_id, dispatchWorkerName);
          await removeQueueConsumer(
            context.env.CF_ACCOUNT_ID,
            context.env.CF_API_TOKEN,
            resource.cf_id,
            dispatchWorkerName,
          );
        }
        await deleteTrackedRouting(queueRouteKey(projectId, previousQueue.name));
      }
    }
  });
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);

  const { schedules } = manifest;
  const hasCrons = schedules && schedules.length > 0;

  input.currentStep = 'cache_clear';
  await clearIsrCache(
    createIsrStore(context.env.STATIC_ASSETS_R2, context.env.ISR_CACHE),
    projectId,
    deployment.id,
  );
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);

  const prerenderPages = prerenderTargets(manifest);
  if (prerenderPages.length > 0) {
    // Only a deploy that prerenders reports this step, so a failure after a
    // skipped prerender is not blamed on it.
    input.currentStep = 'prerender';
    markPhase('prerender');
    input.logger.info('status_transition', 'status_change', {
      from: input.currentStatus,
      to: 'prerendering',
    });
    if (!input.cutoverProtected) {
      await updateDeploymentStatus(context.get('db'), deployment.id, 'prerendering');
      input.currentStatus = 'prerendering';
    }
    await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
    const application = readPlatformApplication(context.env);
    const slugHost = platformProjectHostname(project, application);
    const isrStore = createIsrStore(context.env.STATIC_ASSETS_R2);

    await prewarmPages({
      targets: prerenderPages,
      runSignal: input.budget?.uploads.signal,
      emit,
      onSkip: (pathname, reason, err) => {
        input.logger.warn('prerender', 'page_skipped', {
          pathname,
          reason,
          ...(err !== undefined && { err: err instanceof Error ? err.message : String(err) }),
        });
      },
      prewarm: async ({ pathname, ttl }, signal) => {
        const url = `https://${slugHost}${pathname}`;
        const userWorker = getDeployTimeWorker(
          context.env.DISPATCH,
          workerName,
          { planLimits: input.planLimits, manifestLimits: manifest.limits },
          'prewarm',
        );
        const response = await userWorker.fetch(new Request(url, { signal }));
        // Mirror dispatch's live-miss / background write gate so prewarm
        // cannot seed an entry the edge would refuse. A render that opts
        // out — `x-revalidate: 0` (→ effectiveTtl 0) or `Cache-Control:
        // private/no-store/no-cache`, or a CSP nonce — must NOT be warmed: dispatch serves
        // a HIT without re-checking opt-out, and `serializePrerenderHeaders`
        // strips `Cache-Control`, so the opt-out is only visible HERE,
        // before the write. `x-revalidate` overrides the TTL exactly as
        // dispatch's `resolveRevalidateTtl` does; a full 200 is required
        // (parity with the dispatch write sites — no partial/redirect body).
        const effectiveTtl = resolveRevalidateTtl(response, ttl);
        if (
          isSharedCacheableResponse(response) &&
          effectiveTtl > 0 &&
          (manifest.type !== 'framework' ||
            response.headers.get('content-type')?.toLowerCase().split(';', 1)[0]?.trim() ===
              'text/html')
        ) {
          // Host-scope the warmed key to the slug host implied by the
          // fetch URL — dispatch reads `<pid>/isr/v3/<did>/<host>/<path>`
          // keyed on the request hostname, so without this the warmed
          // bytes are a permanent cold miss (see @void/isr `isrCacheKey`).
          const key = isrCacheKey(projectId, deployment.id, slugHost, pathname);
          const headers = serializePrerenderHeaders(response);
          const body = await response.arrayBuffer();
          const packed = packIsrValue(headers, body);
          await isrStore.put(key, packed, {
            // `c` (createdAt) + `t` (ttl) are REQUIRED by dispatch's
            // `readIsrCache` — it returns null (permanent cold miss)
            // without them. `satisfies IsrCacheMetadata` makes any field
            // drift a typecheck error.
            metadata: {
              s: response.status,
              c: Date.now(),
              t: effectiveTtl,
              p: SHARED_CACHE_POLICY_VERSION,
            } satisfies IsrCacheMetadata,
          });
        }
      },
    });
  }
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);

  await snapshotCronState();
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
  // Moving a custom Durable Object host replays every release module onto it,
  // which takes minutes for a large app: longer than a transaction holding the
  // project lock keeps its connection. Move the hosts first. The reconcile under
  // the lock then finds them on this release, and moves only a host that another
  // operation changed in between.
  //
  // Without the lock, another deployment can take over this cutover and go live
  // while an upload is still in flight, so the upload lands after it. This
  // deployment checks it still owns the cutover before each batch of hosts.
  // Once it finds it does not, it moves no more hosts and puts the moved ones back
  // under the lock: compensation stands down for a deployment that lost
  // ownership, so nothing else would. Having lost its cutover, it holds no
  // claim, so only the lock keeps the deployment that took over from going
  // live while these moves run.
  const restoreHostsIfSuperseded = async (error: unknown): Promise<never> => {
    await context
      .get('db')
      .transaction(async (tx) => {
        await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const intent = parseCutoverMarker(
          await context.env.ROUTING.get(cutoverIntentKey(deployment.id)),
        );
        const ownsCutover =
          intent?.projectId === projectId &&
          intent.ownerId === cutoverOwnerId &&
          (await assertDeploymentNotCanceled(tx, deployment.id).then(
            () => true,
            () => false,
          ));
        if (ownsCutover) {
          return;
        }
        const lockedProject = await getProject(tx, projectId);
        if (!lockedProject || lockedProject.status === 'deleting') {
          return;
        }
        // Put back only the hosts that still run this release, onto the
        // release of the deployment that took over the cutover, or else the
        // committed one. The takeover moves the other hosts in a fence that
        // commits before it goes live, while the project still points at the
        // release it replaces. A host this deployment's last upload reached
        // after that fence goes to the takeover too, not back to that release.
        const takeover = await getActiveDeployment(tx, projectId);
        await moveDurableObjectHosts(
          context.env,
          tx,
          projectId,
          takeover?.status === 'cutover' && takeover.id !== deployment.id
            ? takeover
            : lockedProject.active_deployment_id
              ? await getDeployment(tx, lockedProject.active_deployment_id)
              : null,
          {
            budget: hostRestoreBudget(input.budget?.cutover),
            owns: async () => {},
            onlyFrom: deployment.id,
          },
        );
      })
      .catch((restoreError: unknown) => {
        input.logger.error('durable_objects', 'superseded_host_restore_failed', restoreError);
      });
    throw error;
  };
  // Workers KV can serve an old cutover intent for up to a minute, so the
  // PostgreSQL status is the check that holds: a takeover commits this
  // deployment as live, failed or compensating, all of which stop here.
  // Known gap: a takeover writes its intent inside the admission transaction,
  // before that status commits, and no committed row marks it earlier. Until
  // it commits, a stale KV read lets one more batch of host moves start.
  // Closing that needs a committed takeover record or the project lock before
  // each batch.
  const assertOwnsCutover = async (): Promise<void> => {
    const intent = parseCutoverMarker(
      await context.env.ROUTING.get(cutoverIntentKey(deployment.id)),
    );
    if (intent?.projectId !== projectId || intent.ownerId !== cutoverOwnerId) {
      throw new Error(SUPERSEDED_BUILD_ERROR_MESSAGE);
    }
    await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
  };
  // Host moves may run past the run's deadline, into time the application
  // upload cannot spend (`cutover`). A large upload otherwise left the hosts
  // too little time to start.
  const cutover = input.budget?.cutover;
  input.currentStep = 'durable_objects';
  markPhase('durable_objects');
  const hostsStartedAt = Date.now();
  try {
    // Only release uploads need the unlocked pass. Idle scripts are small,
    // and carry no deployment identity: publish them inside the cutover fence
    // so a superseded idle upload cannot land after its replacement goes live.
    const activeClasses = new Set(
      manifest.durableObjects?.bindings.map(({ className }) => className),
    );
    await reconcileManagedDurableObjects(
      context.env,
      context.get('db'),
      projectId,
      deployment.id,
      manifest,
      {
        budget: cutover,
        resources: projectResources.filter((resource) => activeClasses.has(resource.binding_name)),
        beforeHost: assertOwnsCutover,
      },
    );
    await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
  } catch (error) {
    await restoreHostsIfSuperseded(error);
  }
  // The routing switch's provider writes must leave compensation as long as
  // the host moves took, to move them back before the invocation ends.
  const routing = cutover?.share(cutover.remainingMs() - (Date.now() - hostsStartedAt));
  input.currentStep = 'routing_switch';
  markPhase('routing_switch');
  await withProjectCutoverFence(deployment.id, async (txDb, currentOwner) => {
    const currentLimits = await resolvePlanLimits(txDb, currentOwner.plan);
    const scheduleError = workflowScheduleLimitError(manifest.workflows, currentLimits);
    if (scheduleError) {
      throw new Error(scheduleError);
    }
    const dispatchLimits = computeDispatchLimits(currentLimits, manifest.limits);
    const existingRouting = await context.env.ROUTING.get(projectRouteKey(project));
    const existingEntry = existingRouting
      ? (JSON.parse(existingRouting) as { suspended?: string })
      : null;
    const zeroTrust = await resolveProjectZeroTrustRouting(txDb, projectId);
    const routingJson = buildRoutingJson({
      privatePreview: Boolean(project.preview_client_id),
      workerName,
      projectId,
      userId: project.user_id,
      manifest,
      deploymentId: deployment.id,
      dispatchLimits,
      suspended:
        existingEntry?.suspended ??
        (currentOwner.suspended_reason === REASON_REQUESTS_EXCEEDED
          ? REASON_REQUESTS_EXCEEDED
          : undefined),
      hasCrons,
      assetManifestId: assetCount > 0 ? deployment.id : undefined,
      assetConfig: assetCount > 0 ? assetConfig : undefined,
      zeroTrust,
    });
    const cutoverDomains = await getDomainsByProjectId(txDb, projectId);
    await reconcileManagedResources(
      context.env,
      txDb,
      projectId,
      deployment.id,
      manifest,
      undefined,
      routing?.endsAt,
    );
    await putTrackedRouting(projectRouteKey(project), routingJson);
    input.routingSwitched = true;
    input.logger = input.logger.with({ routingSwitched: true });
    input.logger.info('routing_switch', 'slug_routed', { slug: project.slug });

    for (const domain of cutoverDomains) {
      if (domain.status === 'active') {
        const domainKey = domainRouteKey(domain.hostname);
        await putTrackedRouting(domainKey, routingJson);
      }
    }

    input.currentStep = 'cron_setup';
    markPhase('cron_sync');
    input.cronSchedulerWriteAttempted = true;
    if (hasCrons) {
      await syncCronScheduler(context.env, projectId, {
        workerName,
        schedules,
        proxyToken,
      });
    } else {
      await clearCronScheduler(context.env, projectId);
    }
  }).catch(restoreHostsIfSuperseded);

  input.currentStep = 'db_finalize';
  markPhase('db_finalize');
  await context.env.ROUTING.put(cutoverReadyKey(deployment.id), JSON.stringify(cutoverMarker));
  input.logger.info('status_transition', 'status_change', {
    from: input.currentStatus,
    to: 'live',
    reason: 'wfp_deploy',
  });
  const securityScan = await commitCutoverLive(context.get('db'), context.env.ROUTING, {
    projectId,
    actorId: actor.id,
    deploymentId: deployment.id,
    cutoverOwnerId,
    deployBuild,
    projectType: manifest.type ?? (manifest.framework ? 'framework' : 'void'),
    env: context.env,
  });
  input.cutoverCommitted = true;
  input.currentStatus = 'live';
  await Promise.all([
    context.env.ROUTING.delete(cutoverIntentKey(deployment.id)),
    context.env.ROUTING.delete(cutoverReadyKey(deployment.id)),
  ]).catch(() => {
    // Stale markers are harmless once PostgreSQL is live.
  });
  if (manifest.sandbox?.runtime?.controller === deployment.id) {
    // Cutover moved the deployment to the project's controller, so the
    // candidate it prerendered with is unused. For a project's first Sandbox
    // deploy this is the project's controller, which is never deleted.
    await deleteCandidateSandboxController(
      context.env,
      context.get('db'),
      projectId,
      deployment.id,
      manifest.sandbox,
    );
  }
  // Only the live deployment's asset pack is read (design doc 0099).
  if (input.previousActiveDeploymentId) {
    await context.env.STATIC_ASSETS_R2.delete(
      assetPackKey(projectId, input.previousActiveDeploymentId),
    ).catch((error: unknown) => {
      input.logger.warn('retention_cleanup', 'previous_asset_pack_delete_failed', {
        previousDeploymentId: input.previousActiveDeploymentId,
        err: error instanceof Error ? error.message : String(error),
      });
    });
  }

  markPhase('retention_cleanup');
  const retentionLimit = planLimits.retainedDeployments;
  if (retentionLimit > 0) {
    const retained = await getRetainedDeploymentsExcluding(
      context.get('db'),
      projectId,
      deployment.id,
    );
    // Dispatch reads routing with a 60 s cache, so some requests still reach the
    // deployment this cutover replaced. Keep it until the next deploy even when
    // the plan retains fewer deployments.
    const toEvict = retained
      .slice(retentionLimit - 1)
      .filter((old) => old.id !== input.previousActiveDeploymentId);

    // Build the union of hashes that must remain in R2 after this deploy:
    // this deploy's manifest plus every kept retained deployment's
    // manifest. Always built (independent of `toEvict.length`) because
    // the post-eviction R2 keyspace sweep below uses it to opportunistically
    // GC direct-to-R2 orphans (bytes uploaded via presigned PUTs that
    // never finalized into a live deploy).
    const retainedHashes = new Set<string>();
    for (const [, entry] of Object.entries(assetManifest)) {
      retainedHashes.add(entry.hash);
    }
    const keptDeployments = retained.filter((old) => !toEvict.includes(old));
    for (const kept of keptDeployments) {
      if (kept.asset_hashes) {
        try {
          const keptManifest = JSON.parse(kept.asset_hashes) as Record<string, { hash: string }>;
          for (const entry of Object.values(keptManifest)) {
            retainedHashes.add(entry.hash);
          }
        } catch (e) {
          // A single corrupt asset_hashes blob must not poison the
          // sweep — skip the bad row and keep walking. The orphan sweep
          // is best-effort either way.
          input.logger.warn('retention_cleanup', 'retained_asset_hashes_parse_failed', {
            retainedDeploymentId: kept.id,
            err: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }

    const { evictable, protectedDeployments } = await context.get('db').transaction(async (tx) => {
      await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const lockedProject = await getProject(tx, projectId);
      const evictable: typeof toEvict = [];
      const protectedDeployments: typeof toEvict = [];
      const pinned = await pinnedWorkflowDeployments(tx, projectId, toEvict);
      for (const old of toEvict) {
        if (lockedProject?.active_deployment_id === old.id || pinned.has(old.id)) {
          protectedDeployments.push(old);
          continue;
        }
        await markDeploymentRetained(tx, old.id, false);
        evictable.push(old);
      }
      return { evictable, protectedDeployments };
    });

    let assetCleanupSafe = true;
    for (const activeToKeep of protectedDeployments) {
      if (!activeToKeep.asset_hashes) {
        assetCleanupSafe = false;
      } else {
        try {
          const activeManifest = JSON.parse(activeToKeep.asset_hashes) as Record<
            string,
            { hash: string }
          >;
          for (const entry of Object.values(activeManifest)) {
            retainedHashes.add(entry.hash);
          }
        } catch (e) {
          assetCleanupSafe = false;
          input.logger.warn('retention_cleanup', 'active_asset_hashes_parse_failed', {
            retainedDeploymentId: activeToKeep.id,
            err: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }

    const isrEvictions: Array<string> = [];
    for (const old of evictable) {
      try {
        const oldWorkerName = `user-${project.slug}-${old.id}`;
        await deleteDispatchScript(
          platformCloudflareApi(context.env.CF_API_TOKEN),
          context.env.CF_ACCOUNT_ID,
          dispatchNamespace,
          oldWorkerName,
        ).catch((e: unknown) => {
          input.logger.warn('retention_cleanup', 'evicted_dispatch_script_delete_failed', {
            evictedDeploymentId: old.id,
            err: e instanceof Error ? e.message : String(e),
          });
        });
        if (assetCleanupSafe && old.asset_hashes) {
          try {
            const evictedManifest = JSON.parse(old.asset_hashes) as Record<
              string,
              { hash: string }
            >;
            const evictedHashes = Object.values(evictedManifest).map((e) => e.hash);
            await deleteAssetHashesWithProjectFence(retainedHashes, evictedHashes).catch(
              (e: unknown) => {
                input.logger.warn(
                  'retention_cleanup',
                  'evicted_unreferenced_assets_delete_failed',
                  {
                    evictedDeploymentId: old.id,
                    err: e instanceof Error ? e.message : String(e),
                  },
                );
              },
            );
            await context.env.ROUTING.delete(`manifest:${old.id}`).catch((e: unknown) => {
              input.logger.warn('retention_cleanup', 'evicted_routing_manifest_delete_failed', {
                evictedDeploymentId: old.id,
                err: e instanceof Error ? e.message : String(e),
              });
            });
          } catch (e) {
            input.logger.warn('retention_cleanup', 'evicted_asset_hashes_parse_failed', {
              evictedDeploymentId: old.id,
              err: e instanceof Error ? e.message : String(e),
            });
          }
        }
        if (old.manifest) {
          try {
            const oldManifest = JSON.parse(old.manifest) as DeployManifest;
            if (oldManifest.sandbox) {
              if (isManagedSandbox(oldManifest)) {
                await deleteSandboxController(
                  context.env.CF_ACCOUNT_ID,
                  context.env.CF_API_TOKEN,
                  projectId,
                  old.id,
                  oldManifest.sandbox,
                  context.env.SANDBOX_CONCURRENCY_COUNTER,
                  context.get('db'),
                );
              } else {
                const oldContainerAppName = perDeployContainerApplicationName(
                  projectId,
                  old.id,
                  oldManifest.sandbox.containerName,
                );
                const existing = await findContainerApplication(
                  context.env.CF_ACCOUNT_ID,
                  context.env.CF_API_TOKEN,
                  oldContainerAppName,
                );
                if (existing) {
                  await deleteContainerApplicationIdempotent(
                    context.env.CF_ACCOUNT_ID,
                    context.env.CF_API_TOKEN,
                    existing.id,
                  );
                }
              }
            }
          } catch (e) {
            input.logger.error('retention_cleanup', 'evicted_sandbox_container_delete_failed', e, {
              evictedDeploymentId: old.id,
            });
          }
        }
        // Every Worker deployment may hold a module index (design doc 0097), so
        // remove the bundle prefix even when no release snapshot was stored.
        try {
          await evictStoredWorkerBundle(old.id);
        } catch (e) {
          input.logger.error('retention_cleanup', 'evicted_worker_bundle_delete_failed', e, {
            evictedDeploymentId: old.id,
          });
        }
        isrEvictions.push(old.id);
      } catch (e) {
        input.logger.warn('retention_cleanup', 'eviction_partial_failure', {
          evictedDeploymentId: old.id,
          err: e instanceof Error ? e.message : String(e),
        });
        continue;
      }
    }

    // Routing no longer reaches an evicted deployment, and presigned uploads
    // without a finalized manifest become orphans. Clean both after the
    // terminal event so neither delays a successful deploy. The project fence
    // still protects live hashes. Shared Worker modules that no deployment
    // references any more go too.
    input.orphanSweepAfterResponse = async () => {
      // Modules first: the cleanup below grows with the project's history, and a
      // run that ends during it would otherwise never collect them.
      try {
        const collected = await collectWorkerModules(
          context.get('db'),
          context.env.STATIC_ASSETS_R2,
          projectId,
        );
        if (collected > 0) {
          input.logger.info('retention_cleanup', 'worker_modules_collected', { count: collected });
        }
      } catch (e) {
        input.logger.warn('retention_cleanup', 'worker_module_collection_failed', {
          err: e instanceof Error ? e.message : String(e),
        });
      }
      const isrStore = createIsrStore(context.env.STATIC_ASSETS_R2, context.env.ISR_CACHE);
      for (const evictedDeploymentId of isrEvictions) {
        await clearIsrCache(isrStore, projectId, evictedDeploymentId).catch((e: unknown) =>
          input.logger.error('retention_cleanup', 'evicted_isr_cache_clear_failed', e, {
            evictedDeploymentId,
          }),
        );
      }
      if (assetCleanupSafe) {
        try {
          const orphans = await sweepAssetOrphansWithProjectFence(retainedHashes);
          if (orphans > 0) {
            input.logger.info('retention_cleanup', 'r2_orphans_swept', { count: orphans });
          }
        } catch (e) {
          input.logger.warn('retention_cleanup', 'r2_orphan_sweep_failed', {
            err: e instanceof Error ? e.message : String(e),
          });
        }
      }
    };
  }

  const urls = projectPublicUrls(context.env, project, projectDomains);
  emit({
    event: 'done',
    deployment: deployment.id,
    url: urls[0],
    urls,
    assets: deployedAssetCount,
    workers: workerFiles.length,
    ...(migrationsApplied > 0 && { migrations: migrationsApplied }),
  });
  // After `done`, so the copy of inline modules (≤ 30 s) never delays the deploy
  // result. Before the pipeline releases a CLI upload, which these modules read.
  await finishSecurityScanEnqueue(
    context.env,
    context.get('db'),
    securityScan,
    workerFiles,
    originalSources,
  );
  await recheckPublicRequestBestEffort(context.env, context.get('db'), project.id, 'a deploy');
  // Insights: refresh this project's error and slow paths every 15 min for 2 h.
  await requestInsightsDeployBoost(context.env, context.get('db'), project.id);
  await finishOrphanSweep();
}
