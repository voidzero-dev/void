import { errorMessage } from '@void/deploy-core';
import { sql as drizzleSql } from 'drizzle-orm';
import type { Context } from 'hono';
import {
  buildDeploymentAssetIndex,
  deleteDeploymentAssetIndex,
  publishDeploymentAssetIndex,
} from '../asset-segments/deployment-index.ts';
import { collectProjectAssetSegments } from '../asset-segments/lifecycle.ts';
import type { AssetLocation } from '../asset-segments/reader.ts';
import type { AssetManifestEntry } from '../assets.ts';
import { deleteDispatchScript } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { clearCronScheduler } from '../cron-scheduler-client.ts';
import {
  getProject,
  beginDeploymentCutover,
  getDomainsByProjectId,
  getProjectDomain,
  markDeploymentRetained,
  getRetainedDeploymentsExcluding,
  getProjectResources,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import type { InvocationBudget } from '../invocation-budget.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { removeQueueConsumer } from '../provisioning/cloudflare-api.ts';
import { reconcileManagedResources } from '../provisioning/reconcile.ts';
import { queueRouteKey } from '../routing-records.ts';
import { domainRouteKey, projectRouteKey } from '../routing.ts';
import { buildStaticRoutingJson, subdomainRouteFields } from '../routing.ts';
import { finishSecurityScanEnqueue } from '../security/enqueue.ts';
import { recheckPublicRequestBestEffort } from '../security/public-gate-flow.ts';
import { REASON_REQUESTS_EXCEEDED } from '../suspension.ts';
import { STATIC_RETENTION_LIMIT } from '../tiers.ts';
import type {
  DeployManifest,
  DeployEvent,
  Deployment,
  Project,
  DeploymentStatus,
} from '../types.ts';
import { collectWorkerModules } from '../worker-modules.ts';
import { pinnedWorkflowDeployments } from '../workflow-retention.ts';
import {
  checkpointProjectSubdomains,
  repairProjectSubdomains,
  switchProjectProtection,
} from '../zero-trust/project.ts';
import { assertDeploymentCanProceed } from './guards.ts';
import type { PreviousDeployManifest } from './persisted-manifest.ts';
import { commitCutoverLive, cutoverIntentKey, cutoverReadyKey } from './recovery.ts';
import type { CutoverMarker, requireActiveDeployAccess } from './recovery.ts';
import { projectPublicUrls } from './shared.ts';

export async function publishStaticDeployment(input: {
  readonly budget?: InvocationBudget | undefined;
  currentStep: string;
  readonly manifest: DeployManifest;
  readonly emit: (event: DeployEvent) => void;
  readonly assetCount: number;
  readonly context: Context<ApiEnv>;
  readonly deployment: Deployment;
  readonly projectId: string;
  readonly assetManifest: Record<string, AssetManifestEntry>;
  readonly cutoverOwnerId: string;
  readonly deployBuild: string | undefined;
  cutoverProtected: boolean;
  currentStatus: DeploymentStatus;
  readonly withProjectCutoverFence: <T>(
    deploymentId: string,
    mutate: (
      txDb: Db,
      currentOwner: Awaited<ReturnType<typeof requireActiveDeployAccess>>['owner'],
    ) => Promise<T>,
  ) => Promise<T>;
  readonly previousManifest: PreviousDeployManifest | null;
  readonly snapshotTrackedQueueConsumer: (queueId: string, scriptName: string) => Promise<void>;
  readonly deleteTrackedRouting: (key: string) => Promise<void>;
  readonly snapshotCronState: () => Promise<void>;
  readonly markPhase: (next: string) => void;
  readonly project: Project;
  readonly putTrackedRouting: (key: string, value: string) => Promise<void>;
  routingSwitched: boolean;
  logger: DeployLogger;
  cronSchedulerWriteAttempted: boolean;
  readonly actor: ApiEnv['Variables']['user'];
  cutoverCommitted: boolean;
  readonly dispatchNamespace: string;
  /** Where admission found each declared asset. */
  readonly assetLocations: ReadonlyMap<string, AssetLocation>;
  /** The deployment whose asset index compensation deletes on a failure before routing. */
  wfpMirroredManifestDeploymentId: string | null;
  readonly evictStoredWorkerBundle: (deploymentId: string) => Promise<void>;
  orphanSweepAfterResponse: (() => Promise<void>) | null;
  readonly projectDomains: Awaited<ReturnType<typeof getDomainsByProjectId>>;
  readonly finishOrphanSweep: () => Promise<void>;
}): Promise<void> {
  const {
    manifest,
    emit,
    assetCount,
    context,
    deployment,
    projectId,
    assetManifest,
    cutoverOwnerId,
    deployBuild,
    withProjectCutoverFence,
    previousManifest,
    snapshotTrackedQueueConsumer,
    deleteTrackedRouting,
    snapshotCronState,
    markPhase,
    project,
    putTrackedRouting,
    actor,
    dispatchNamespace,
    assetLocations,
    evictStoredWorkerBundle,
    projectDomains,
    finishOrphanSweep,
  } = input;

  input.currentStep = 'asset_upload';
  const assetConfig = manifest.assetConfig ?? {
    not_found_handling: 'single-page-application',
  };

  // Every asset was pre-uploaded direct-to-R2 by the CLI, so none are new
  // to this request; `cached` counts assets verified in R2.
  emit({
    event: 'asset_upload',
    total: assetCount,
    new: 0,
    cached: assetCount,
  });
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
  emit({ event: 'asset_upload_done' });

  // Recorded first, so compensation also cleans up a publish that fails partway.
  input.wfpMirroredManifestDeploymentId = deployment.id;
  await publishDeploymentAssetIndex(
    context.env,
    context.get('db'),
    projectId,
    deployment.id,
    buildDeploymentAssetIndex(assetManifest, assetLocations),
  );

  const type =
    manifest.type ??
    (assetConfig.not_found_handling === 'single-page-application' ? 'spa' : 'static');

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
  await checkpointProjectSubdomains(context.env, context.get('db'), projectId, manifest);
  const dispatchWorkerName = context.env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
  const projectResources = await getProjectResources(context.get('db'), projectId);
  await withProjectCutoverFence(deployment.id, async () => {
    for (const previousQueue of previousManifest?.queues ?? []) {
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
  });
  await snapshotCronState();
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
  markPhase('routing_switch');
  await withProjectCutoverFence(deployment.id, async (txDb, currentOwner) => {
    const existingRouting = await context.env.ROUTING.get(projectRouteKey(project));
    const existingEntry = existingRouting
      ? (JSON.parse(existingRouting) as { suspended?: string })
      : null;
    const { zeroTrust, afterRouting } = await switchProjectProtection(
      context.env,
      txDb,
      projectId,
      manifest,
    );
    const routingJson = buildStaticRoutingJson({
      privatePreview: Boolean(project.preview_client_id),
      projectId,
      userId: project.user_id,
      deploymentId: deployment.id,
      assetConfig,
      manifest,
      subdomainRoute: subdomainRouteFields(
        {
          enabled: manifest.subdomains === true,
          onPlatformDomain: manifest.subdomains === true && deployment.platform_subdomains,
        },
        await getProjectDomain(txDb, projectId),
      ),
      suspended:
        existingEntry?.suspended ??
        (currentOwner.suspended_reason === REASON_REQUESTS_EXCEEDED
          ? REASON_REQUESTS_EXCEEDED
          : undefined),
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
      input.budget?.endsAt,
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
    await afterRouting();

    input.currentStep = 'cron_setup';
    markPhase('cron_sync');
    input.cronSchedulerWriteAttempted = true;
    await clearCronScheduler(context.env, projectId);
  });

  input.currentStep = 'db_finalize';
  markPhase('db_finalize');
  await context.env.ROUTING.put(cutoverReadyKey(deployment.id), JSON.stringify(cutoverMarker));
  input.logger.info('status_transition', 'status_change', {
    from: input.currentStatus,
    to: 'live',
    reason: 'static_deploy',
  });
  const securityScan = await commitCutoverLive(context.get('db'), context.env.ROUTING, {
    projectId,
    actorId: actor.id,
    deploymentId: deployment.id,
    cutoverOwnerId,
    deployBuild,
    projectType: type,
    manifest,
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

  const retained = await getRetainedDeploymentsExcluding(
    context.get('db'),
    projectId,
    deployment.id,
  );

  markPhase('retention_cleanup');
  if (STATIC_RETENTION_LIMIT > 0) {
    const toEvict = retained.slice(STATIC_RETENTION_LIMIT - 1);
    const evictable = await context.get('db').transaction(async (tx) => {
      await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const lockedProject = await getProject(tx, projectId);
      const evicted: typeof toEvict = [];
      const pinned = await pinnedWorkflowDeployments(tx, projectId, toEvict);
      for (const old of toEvict) {
        // A rollback can make a row selected for eviction active before this lock.
        if (lockedProject?.active_deployment_id === old.id || pinned.has(old.id)) {
          continue;
        }
        await markDeploymentRetained(tx, old.id, false);
        evicted.push(old);
      }
      return evicted;
    });

    // The cutover is committed and these rows are already unretained, so a
    // failed step is logged and must not fail the deploy or skip other rows.
    const warnStep = (msg: string, evictedDeploymentId: string) => (e: unknown) => {
      input.logger.warn('retention_cleanup', msg, {
        evictedDeploymentId,
        err: e instanceof Error ? e.message : String(e),
      });
    };
    for (const old of evictable) {
      try {
        await deleteDispatchScript(
          platformCloudflareApi(context.env.CF_API_TOKEN),
          context.env.CF_ACCOUNT_ID,
          dispatchNamespace,
          `user-${project.slug}-${old.id}`,
        ).catch(warnStep('evicted_dispatch_script_delete_failed', old.id));
        await deleteDeploymentAssetIndex(context.env, context.get('db'), projectId, old.id).catch(
          warnStep('evicted_asset_index_delete_failed', old.id),
        );
        // Every Worker deployment may hold a module index (design doc 0097), so
        // remove the bundle prefix even when no release snapshot was stored.
        try {
          await evictStoredWorkerBundle(old.id);
        } catch (e) {
          input.logger.error('retention_cleanup', 'evicted_worker_bundle_delete_failed', e, {
            evictedDeploymentId: old.id,
          });
        }
      } catch (e) {
        warnStep('eviction_partial_failure', old.id)(e);
      }
    }
  }

  // After the terminal event, so neither delays a successful deploy: shared
  // Worker modules and asset segments that no protected deployment reads,
  // including uploads that never became a deployment.
  input.orphanSweepAfterResponse = async () => {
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
        err: errorMessage(e),
      });
    }
    await collectProjectAssetSegments(context.env, context.get('db'), projectId, input.logger);
  };

  const urls = projectPublicUrls(context.env, project, projectDomains);
  emit({
    event: 'done',
    deployment: deployment.id,
    url: urls[0],
    urls,
    assets: assetCount,
    workers: 0,
  });
  await finishSecurityScanEnqueue(context.env, context.get('db'), securityScan);
  await repairProjectSubdomains(context.env, context.get('db'), projectId);
  await recheckPublicRequestBestEffort(context.env, context.get('db'), project.id, 'a deploy');
  await finishOrphanSweep();
}
