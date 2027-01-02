import { sleep } from '@void/deploy-core/async';
import { platformProjectHostname, readPlatformApplication } from '@void/platform';
import { sql as drizzleSql } from 'drizzle-orm';
import type { Context } from 'hono';
import { deleteDeploymentAssetIndex } from '../asset-segments/deployment-index.ts';
import { deleteDispatchScript, dispatchScriptCleanupJob, retryWithBackoff } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import {
  enqueueProjectCleanupJobs,
  getProject,
  deploymentSubdomains,
  getDeployment,
  updateDeploymentStatus,
  beginDeploymentCompensation,
  holdsDeploymentCompensation,
  releaseDeploymentCompensation,
  updateProjectType,
  getDomainsByProjectId,
  setActiveDeployment,
  markDeploymentRetained,
  CANCELLATION_REQUESTED_DEPLOYMENT_STATUSES,
  TERMINAL_DEPLOYMENT_STATUSES,
} from '../db.ts';
import type { Tx } from '../db.ts';
import { sendDeployFailedEmail } from '../email.ts';
import type { ApiEnv } from '../env.ts';
import type { InvocationBudget } from '../invocation-budget.ts';
import { createIsrStore } from '../isr-store.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { ProjectAccessDeniedError } from '../project-access.ts';
import { finishAfterHostMoves, moveDurableObjectHosts } from '../provisioning/durable-objects.ts';
import { reconcileManagedResources } from '../provisioning/reconcile.ts';
import { deleteSandboxController } from '../provisioning/sandbox-controller.ts';
import { projectRouteKey } from '../routing.ts';
import {
  enqueueSecurityScanForLiveDeployment,
  finishSecurityScanEnqueue,
} from '../security/enqueue.ts';
import { recheckPublicRequestBestEffort } from '../security/public-gate-flow.ts';
import type {
  DeployManifest,
  DeployEvent,
  Deployment,
  Project,
  DeploymentStatus,
} from '../types.ts';
import type { WorkerModule } from '../worker-upload.ts';
import {
  markUnusedProjectSubdomains,
  openProjectSubdomains,
  repairProjectSubdomains,
} from '../zero-trust/project.ts';
import {
  resolveProjectZeroTrustRoutingForPublication,
  withProjectZeroTrustRouting,
} from '../zero-trust/routing.ts';
import { clearIsrCache } from './cache.ts';
import { PROJECT_DELETING_ERROR_MESSAGE, SUPERSEDED_BUILD_ERROR_MESSAGE } from './guards.ts';
import {
  cutoverIntentKey,
  publishRecentAssetDeployments,
  cutoverReadyKey,
  cutoverCompensatedKey,
  hostRestoreBudget,
  parseCutoverMarker,
  replayDeploymentCutover,
  clearProjectExternalState,
  reconcileProjectDomainRoutes,
} from './recovery.ts';
import { StaticAssetDisappearedError } from './serving-assets.ts';
import { deployErrorCauses, sanitizeDeployErrorMessage } from './shared.ts';

export async function recoverFailedDeployment(input: {
  readonly err: unknown;
  readonly logger: DeployLogger;
  readonly workerName: string;
  readonly currentStep: string;
  readonly routingSwitched: boolean;
  readonly workerUploaded: boolean;
  wfpMirroredManifestDeploymentId: string | null;
  readonly context: Context<ApiEnv>;
  readonly deployment: Deployment;
  readonly manifest: DeployManifest;
  readonly dispatchNamespace: string;
  readonly cutoverCommitted: boolean;
  readonly projectId: string;
  readonly cutoverOwnerId: string;
  readonly cutoverProtected: boolean;
  readonly writtenRoutingKeys: Array<string>;
  currentStatus: DeploymentStatus;
  readonly emit: (event: DeployEvent) => void;
  readonly restoreTrackedQueueConsumers: () => Promise<void>;
  readonly restoreTrackedRouting: () => Promise<void>;
  readonly restoreTrackedCronState: () => Promise<void>;
  readonly workerUploadUrl: string | undefined;
  readonly sandboxControllerAttempted: boolean;
  readonly project: Project;
  readonly owner: ApiEnv['Variables']['user'];
  /**
   * The deployment's Worker modules, for the security scan copy when a go-live
   * committed but a later step threw (an inline deploy has no other copy).
   */
  readonly securityScanModules: ReadonlyArray<WorkerModule>;
  readonly securityScanOriginalSources?: WorkerModule;
  /** The queued run's host move budget; undefined for a request deploy. */
  readonly cutover?: InvocationBudget | undefined;
}): Promise<void> {
  const {
    err,
    logger,
    workerName,
    currentStep,
    routingSwitched,
    workerUploaded,
    context,
    deployment,
    manifest,
    dispatchNamespace,
    cutoverCommitted,
    projectId,
    cutoverOwnerId,
    cutoverProtected,
    writtenRoutingKeys,
    emit,
    restoreTrackedQueueConsumers,
    restoreTrackedRouting,
    restoreTrackedCronState,
    workerUploadUrl,
    sandboxControllerAttempted,
    project,
    owner,
    securityScanModules,
    securityScanOriginalSources,
  } = input;

  const raw =
    err instanceof ProjectAccessDeniedError
      ? err.userMessage
      : err instanceof Error
        ? err.message
        : String(err);
  const msg = sanitizeDeployErrorMessage(raw);
  // An access denial already carries the message meant for the user.
  const causes = err instanceof ProjectAccessDeniedError ? [] : deployErrorCauses(err, msg);
  const emitError = (): void =>
    emit({ event: 'error', message: msg, step: currentStep, ...(causes.length > 0 && { causes }) });
  if (msg !== raw) {
    logger.error('catch', 'raw_error_before_sanitization', err, {
      workerName,
      currentPhase: currentStep,
    });
  }
  logger.error('catch', 'pipeline_error', err, {
    currentPhase: currentStep,
    routingSwitched,
    workerUploaded,
  });

  // Evict the WfP mirror manifest on pre-routing failure.
  if (!routingSwitched && input.wfpMirroredManifestDeploymentId) {
    const id = input.wfpMirroredManifestDeploymentId;
    input.wfpMirroredManifestDeploymentId = null;
    await deleteDeploymentAssetIndex(context.env, context.get('db'), projectId, id).catch(
      (e: unknown) =>
        logger.warn('catch', 'mirrored_manifest_evict_failed', {
          deploymentId: id,
          err: e instanceof Error ? e.message : String(e),
        }),
    );
  }

  // Deletes this attempt's Worker. A failed delete, a rate limit included, goes on the
  // scheduled cleanup ledger, which retries it until it lands, so the failed candidate is
  // never left behind because one call did not get through.
  const deleteCandidateWorker = async (failureEvent: string): Promise<void> => {
    try {
      await deleteDispatchScript(
        platformCloudflareApi(context.env.CF_API_TOKEN),
        context.env.CF_ACCOUNT_ID,
        dispatchNamespace,
        workerName,
      );
    } catch (error) {
      logger.error('catch', failureEvent, error, { workerName });
      await enqueueProjectCleanupJobs(context.get('db'), [
        dispatchScriptCleanupJob(projectId, dispatchNamespace, workerName),
      ]).catch((queueError: unknown) =>
        logger.error('catch', 'worker_cleanup_enqueue_failed', queueError, { workerName }),
      );
    }
  };

  const cleanupSandboxController = async (): Promise<void> => {
    if (sandboxControllerAttempted && manifest.sandbox) {
      const db = context.get('db');
      await deleteSandboxController(
        context.env.CF_ACCOUNT_ID,
        context.env.CF_API_TOKEN,
        projectId,
        deployment.id,
        manifest.sandbox,
        context.env.SANDBOX_CONCURRENCY_COUNTER,
        db,
      ).catch((error: unknown) =>
        logger.error('catch', 'sandbox_controller_cleanup_failed', error, {
          deploymentId: deployment.id,
        }),
      );
    }
  };
  // The deployment is live although the publish step threw: write or fetch its
  // scan row, then finish it with the modules (copy, `queued`, poke). Runs after
  // `done`, like the publish paths, so the copy never delays the result. When the
  // go-live transaction committed, it already wrote the row and this gets it back
  // still `pending_input`; otherwise this short transaction is risk R8.
  const finishRecoveredDeployment = async (): Promise<void> => {
    await publishRecentAssetDeployments(
      context.get('db'),
      context.env,
      projectId,
      deployment.id,
      project.active_deployment_id,
    );
    const securityScan = await enqueueSecurityScanForLiveDeployment(
      context.get('db'),
      context.env,
      { projectId, deploymentId: deployment.id },
    ).catch((error: unknown) => {
      logger.warn('catch', 'security_scan_enqueue_failed', {
        err: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    await finishSecurityScanEnqueue(
      context.env,
      context.get('db'),
      securityScan,
      securityScanModules,
      securityScanOriginalSources,
    );
    await recheckPublicRequestBestEffort(context.env, context.get('db'), projectId, 'a deploy');
  };

  const emitSlugDone = (): void => {
    const slugUrl = `https://${platformProjectHostname(project, readPlatformApplication(context.env))}`;
    emit({
      event: 'done',
      deployment: deployment.id,
      url: slugUrl,
      urls: [slugUrl],
      assets: 0,
      workers: 0,
    });
  };

  // A connection can fail after PostgreSQL has committed the go-live
  // transaction but before the client receives COMMIT's acknowledgement.
  // Before undoing any external state, reconcile that ambiguous outcome
  // from the durable deployment row. A readable non-live row after three
  // checks proves the callback did not commit. A live row proves it did,
  // even when a newer deploy/rollback has since changed project.active.
  // If PostgreSQL remains unreadable, preserve external state: leaking a
  // version temporarily is recoverable, deleting a possibly-live Worker
  // and restoring stale tenant routing is not.
  const supersededBuild = raw === SUPERSEDED_BUILD_ERROR_MESSAGE;
  const teardownRaceLost = routingSwitched && raw === PROJECT_DELETING_ERROR_MESSAGE;
  const deploymentCanceled = raw === 'deployment canceled';
  const staticAssetsMissing = err instanceof StaticAssetDisappearedError;
  let ambiguousCutoverOutcome:
    | 'committed'
    | 'pending_reconcile'
    | 'not_committed'
    | 'unknown'
    | undefined;
  if (
    routingSwitched &&
    !cutoverCommitted &&
    currentStep === 'db_finalize' &&
    !supersededBuild &&
    !teardownRaceLost &&
    !deploymentCanceled &&
    !staticAssetsMissing
  ) {
    let durableReadSucceeded = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const latest = await getDeployment(context.get('db'), deployment.id);
        durableReadSucceeded = true;
        if (latest?.status === 'live') {
          ambiguousCutoverOutcome = 'committed';
          break;
        }
        if (latest?.status === 'cutover') {
          ambiguousCutoverOutcome = 'pending_reconcile';
          break;
        }
      } catch (readError) {
        logger.warn('catch', 'cutover_outcome_read_failed', {
          deploymentId: deployment.id,
          attempt: attempt + 1,
          err: readError instanceof Error ? readError.message : String(readError),
        });
      }
      if (attempt < 2) {
        await sleep(25 * 2 ** attempt);
      }
    }
    ambiguousCutoverOutcome ??= durableReadSucceeded ? 'not_committed' : 'unknown';
    logger.warn('catch', 'cutover_outcome_reconciled', {
      deploymentId: deployment.id,
      outcome: ambiguousCutoverOutcome,
    });
  }
  let readyMarkerConfirmed: boolean | undefined;
  if (ambiguousCutoverOutcome === 'pending_reconcile') {
    try {
      const ready = parseCutoverMarker(
        await context.env.ROUTING.get(cutoverReadyKey(deployment.id)),
      );
      readyMarkerConfirmed = ready?.projectId === projectId && ready.ownerId === cutoverOwnerId;
    } catch {
      // An unreadable marker leaves the protected intent fenced. A
      // later deploy can retry this proof under the project lock.
    }
  }
  const preserveAmbiguousCutover =
    ambiguousCutoverOutcome === 'committed' ||
    (ambiguousCutoverOutcome === 'pending_reconcile' && readyMarkerConfirmed !== false) ||
    ambiguousCutoverOutcome === 'unknown';

  // SUPERSEDED is thrown only inside the go-live tx (by
  // `assertBoundBuildStillActive`), so the message alone identifies it.
  // A teardown race is PROJECT_DELETING thrown AFTER routing was switched
  // (the in-tx delete re-check). Both abort the go-live: roll back the
  // routing keys this attempt wrote and tear down the worker/bundle/
  // container state, then mark the deployment failed (never live).
  const cutoverFailed = cutoverProtected && !cutoverCommitted && !preserveAmbiguousCutover;
  if (teardownRaceLost || supersededBuild || cutoverFailed) {
    const failureEvent = supersededBuild
      ? 'superseded_build'
      : teardownRaceLost
        ? 'teardown_race_lost'
        : 'cutover_failed';
    logger.error('catch', failureEvent, err, {
      workerName,
      writtenRoutingKeyCount: writtenRoutingKeys.length,
    });

    // Once a protected cutover intent exists, claim an explicit
    // compensation state under the project lock before undoing or
    // deleting anything. A concurrent recovery that already published
    // this deployment makes the conditional claim fail, in which case
    // this stale request must not touch its external state or artifacts.
    const needsProtectedClaim = !teardownRaceLost && input.currentStatus === 'cutover';
    // Admission and the Sandbox drain wait for a compensation claimed less
    // than CUTOVER_RECOVERY_STALE_MS ago, and a queued run ends with its
    // invocation, so host moves outside the lock end before either.
    // The compensation claim, and the time host moves under it may take.
    let claim: { id: string; hostMoves: InvocationBudget } | null = null;
    if (needsProtectedClaim) {
      const claimed = await context.get('db').transaction(async (tx) => {
        await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const intent = parseCutoverMarker(
          await context.env.ROUTING.get(cutoverIntentKey(deployment.id)),
        );
        if (intent?.projectId !== projectId || intent.ownerId !== cutoverOwnerId) {
          return null;
        }
        return await beginDeploymentCompensation(tx, deployment.id);
      });
      if (claimed === null) {
        logger.warn('catch', 'cutover_compensation_claim_lost', {
          deploymentId: deployment.id,
        });
        emitError();
        return;
      }
      claim = { id: claimed, hostMoves: hostRestoreBudget(input.cutover) };
      input.currentStatus = 'compensating';
    }

    const compensationErrors: Array<unknown> = [];
    if (!cutoverCommitted) {
      await restoreTrackedQueueConsumers().catch((e: unknown) => {
        compensationErrors.push(e);
        logger.error('catch', 'queue_consumer_rollback_failed', e);
      });
    }
    await restoreTrackedRouting().catch((e: unknown) => {
      compensationErrors.push(e);
      logger.error('catch', 'routing_rollback_failed', e);
    });
    await restoreTrackedCronState().catch((e: unknown) => {
      compensationErrors.push(e);
      logger.error('catch', 'cron_rollback_failed', e);
    });

    // Snapshot compensation is best-effort per surface. Retry once when
    // one of those exact undos failed, then normalize the whole project
    // back to PostgreSQL's committed active deployment if exact restore
    // is still incomplete.
    if (needsProtectedClaim && compensationErrors.length > 0) {
      compensationErrors.length = 0;
      await restoreTrackedQueueConsumers().catch((error: unknown) =>
        compensationErrors.push(error),
      );
      await restoreTrackedRouting().catch((error: unknown) => compensationErrors.push(error));
      await restoreTrackedCronState().catch((error: unknown) => compensationErrors.push(error));
    }
    const deleteCutoverMarkers = () =>
      Promise.all(
        [
          cutoverIntentKey(deployment.id),
          cutoverReadyKey(deployment.id),
          cutoverCompensatedKey(deployment.id),
        ].map((key) =>
          retryWithBackoff(
            () =>
              context.env.ROUTING.delete(key).then(
                () => true,
                () => undefined,
              ),
            { maxRetries: 1, delayMs: 1000, errorMessage: `Failed to remove ${key}` },
          ).catch((error: unknown) =>
            logger.error('catch', 'cutover_marker_cleanup_failed', error),
          ),
        ),
      );
    let failedInRestore = false;
    // Another recovery took over this deployment while its hosts moved, and
    // owns its status and markers from then on.
    let lostClaim = false;
    if (claim !== null) {
      const compensationClaim = claim.id;
      const { hostMoves } = claim;
      // Moving a Durable Object host back replays every module of the
      // committed release onto it, which takes minutes for a large app: longer
      // than a transaction holding the project lock keeps its connection. Move
      // the hosts first, under this deployment's compensation claim, which
      // keeps other deploys out until `hostMoves` ends. The replay under
      // the lock only verifies them, and sends any not in place back here.
      const db = context.get('db');
      const moveHosts = async () => {
        try {
          const unlockedProject = await getProject(db, projectId);
          await moveDurableObjectHosts(
            context.env,
            db,
            projectId,
            unlockedProject?.active_deployment_id
              ? await getDeployment(db, unlockedProject.active_deployment_id)
              : null,
            {
              budget: hostMoves,
              owns: async () => {
                if (!(await holdsDeploymentCompensation(db, deployment.id, compensationClaim))) {
                  throw new Error('The compensation lost its claim.');
                }
              },
            },
          );
        } catch (error) {
          // A move that failed or lost its acknowledgement may still have
          // landed. The replay under the lock re-reads every host.
          logger.warn('catch', 'durable_object_restore_failed', {
            err: error instanceof Error ? error.message : String(error),
          });
        }
      };
      try {
        const finishRestore = async (tx: Tx): Promise<'failed' | 'lost'> => {
          await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
          // A recovery that took over this deployment once the claim looked
          // abandoned restores the project itself: write nothing after it.
          if (!(await holdsDeploymentCompensation(tx, deployment.id, compensationClaim))) {
            return 'lost';
          }
          // Fail the deployment in the transaction that finishes its restore.
          // What follows touches only this deployment's own Worker and Sandbox
          // controller, so an isolate evicted after this commits leaves no
          // `compensating` row to hold deploys or Workflow admission until it
          // is stale.
          await updateDeploymentStatus(tx, deployment.id, 'failed', msg);
          if (context.get('deploymentExecution')) {
            // Keep the lease and retry private cleanup after eviction. A new
            // deploy may enter once this transaction restores the project.
            await tx.execute(drizzleSql`UPDATE deployment_operations SET status = 'cleaning'
              WHERE id = ${deployment.id} AND owner_id = ${cutoverOwnerId} AND status = 'running'`);
          }
          const lockedProject = await getProject(tx, projectId);
          if (!lockedProject || lockedProject.status === 'deleting') {
            return 'failed';
          }
          if (
            compensationErrors.length > 0 ||
            manifest.durableObjects ||
            currentStep === 'durable_objects'
          ) {
            const committedActive = lockedProject.active_deployment_id
              ? await getDeployment(tx, lockedProject.active_deployment_id)
              : null;
            if (committedActive) {
              await replayDeploymentCutover(
                context.env,
                tx,
                lockedProject,
                committedActive,
                lockedProject.type,
                { restoreCommitted: true, verifyHosts: true },
              );
            } else {
              await clearProjectExternalState(context.env, tx, lockedProject, {
                verifyHosts: true,
              });
            }
          } else {
            const committedActive = lockedProject.active_deployment_id
              ? await getDeployment(tx, lockedProject.active_deployment_id)
              : null;
            const committedManifest = committedActive?.manifest
              ? (JSON.parse(committedActive.manifest) as DeployManifest)
              : null;
            await reconcileManagedResources(
              context.env,
              tx,
              projectId,
              committedActive?.id ?? null,
              committedManifest,
              undefined,
              undefined,
              { verifyHosts: true },
            );
            // The routes are back on the committed deployment already, or never left it.
            const committedSubdomains = deploymentSubdomains(committedActive);
            await markUnusedProjectSubdomains(tx, projectId, committedSubdomains.enabled);
            const closeSubdomains = await openProjectSubdomains(
              context.env,
              tx,
              projectId,
              committedSubdomains,
            );
            await closeSubdomains();
            if (!routingSwitched) {
              return 'failed';
            }
            // Exact undo succeeded, but a domain activation may have
            // committed after the earlier snapshot and copied this failed
            // deployment's slug route. Reconcile only domain keys to the
            // restored route; touching cron/queues here would regress
            // pre-routing failures that never changed those surfaces.
            const currentDomains = await getDomainsByProjectId(tx, projectId);
            const rawRouting = await context.env.ROUTING.get(projectRouteKey(lockedProject));
            const restoredRouting =
              rawRouting === null
                ? null
                : withProjectZeroTrustRouting(
                    rawRouting,
                    await resolveProjectZeroTrustRoutingForPublication(tx, projectId),
                    projectId,
                  );
            await reconcileProjectDomainRoutes(context.env, currentDomains, restoredRouting);
          }
          return 'failed';
        };
        const outcome = await finishAfterHostMoves(moveHosts, () => db.transaction(finishRestore), {
          deploymentId: deployment.id,
          budget: hostMoves,
        });
        failedInRestore = outcome === 'failed';
        lostClaim = outcome === 'lost';
      } finally {
        // No host write of this compensation is in flight any more. However it
        // ended, let the next deploy recover the deployment now rather than once
        // it is stale. A finished restore or another owner keeps the row.
        await releaseDeploymentCompensation(db, deployment.id, compensationClaim).catch(
          (error: unknown) => {
            logger.warn('catch', 'compensation_release_failed', {
              deploymentId: deployment.id,
              err: error instanceof Error ? error.message : String(error),
            });
          },
        );
      }
      if (failedInRestore) {
        await repairProjectSubdomains(context.env, context.get('db'), projectId);
        // The restore has committed. A stale marker is private to this terminal
        // deployment, so a KV failure must not block the next deployment.
        await deleteCutoverMarkers();
        logger.info('status_transition', 'status_change', {
          deploymentId: deployment.id,
          from: input.currentStatus,
          to: 'failed',
          reason: failureEvent,
        });
        input.currentStatus = 'failed';
      }
    }
    if (workerUploaded && workerUploadUrl) {
      await deleteCandidateWorker('orphan_worker_delete_failed');
    }
    await cleanupSandboxController();

    if (lostClaim) {
      logger.warn('catch', 'compensation_taken_over', { deploymentId: deployment.id });
    } else {
      const latestAfterFailure = await getDeployment(context.get('db'), deployment.id);
      const wasCanceled =
        latestAfterFailure !== null &&
        CANCELLATION_REQUESTED_DEPLOYMENT_STATUSES.includes(latestAfterFailure.status);
      if (input.currentStatus !== (wasCanceled ? 'canceled' : 'failed')) {
        logger.info('status_transition', 'status_change', {
          deploymentId: deployment.id,
          from: input.currentStatus,
          to: wasCanceled ? 'canceled' : 'failed',
          reason: failureEvent,
        });
      }
      await updateDeploymentStatus(
        context.get('db'),
        deployment.id,
        wasCanceled ? 'canceled' : 'failed',
        msg,
        wasCanceled ? { force: true } : undefined,
      ).catch(() => {});
      input.currentStatus = wasCanceled ? 'canceled' : 'failed';
    }
    // The deployment never went live, so no route reads the pages it
    // prerendered, and nothing else ever names its cache again.
    await clearIsrCache(
      createIsrStore(context.env.STATIC_ASSETS_R2, context.env.ISR_CACHE),
      projectId,
      deployment.id,
    ).catch((e: unknown) =>
      logger.error('catch', 'isr_cache_clear_failed', e, {
        deploymentId: deployment.id,
      }),
    );
    if (!failedInRestore && !lostClaim) {
      const terminal = await getDeployment(context.get('db'), deployment.id).catch(() => null);
      if (terminal && TERMINAL_DEPLOYMENT_STATUSES.includes(terminal.status)) {
        await deleteCutoverMarkers();
      }
    }
    emitError();
  } else if (preserveAmbiguousCutover) {
    logger.warn('catch', 'ambiguous_cutover_preserved', {
      deploymentId: deployment.id,
      outcome: ambiguousCutoverOutcome,
    });
    if (ambiguousCutoverOutcome === 'committed') {
      input.currentStatus = 'live';
      await Promise.all([
        context.env.ROUTING.delete(cutoverIntentKey(deployment.id)),
        context.env.ROUTING.delete(cutoverReadyKey(deployment.id)),
      ]).catch(() => {
        // Stale markers are harmless once PostgreSQL is live.
      });
      emitSlugDone();
      await finishRecoveredDeployment();
    } else {
      emitError();
    }
  } else if (routingSwitched) {
    logger.error('catch', 'post_routing_step_failed', err, {
      workerName,
      currentPhase: currentStep,
    });
    logger.info('status_transition', 'status_change', {
      deploymentId: deployment.id,
      from: input.currentStatus,
      to: 'live',
      reason: 'post_routing_recovery',
    });
    await updateDeploymentStatus(context.get('db'), deployment.id, 'live', undefined, {
      force: true,
    }).catch(() => {});
    input.currentStatus = 'live';
    await updateProjectType(
      context.get('db'),
      projectId,
      manifest.type ?? (manifest.framework ? 'framework' : 'void'),
    ).catch(() => {});
    await setActiveDeployment(context.get('db'), projectId, deployment.id).catch(() => {});
    await markDeploymentRetained(context.get('db'), deployment.id, true).catch(() => {});
    emitSlugDone();
    await finishRecoveredDeployment();
  } else {
    const latest = await getDeployment(context.get('db'), deployment.id);
    const wasCanceled =
      latest && CANCELLATION_REQUESTED_DEPLOYMENT_STATUSES.includes(latest.status);
    await restoreTrackedRouting().catch((e: unknown) =>
      logger.error('catch', 'routing_rollback_failed', e),
    );
    await deleteCandidateWorker('worker_script_cleanup_failed');
    await cleanupSandboxController();
    await clearIsrCache(
      createIsrStore(context.env.STATIC_ASSETS_R2, context.env.ISR_CACHE),
      projectId,
      deployment.id,
    ).catch((e: unknown) =>
      logger.error('catch', 'isr_cache_clear_failed', e, {
        deploymentId: deployment.id,
      }),
    );
    logger.info('status_transition', 'status_change', {
      deploymentId: deployment.id,
      from: input.currentStatus,
      to: wasCanceled ? 'canceled' : 'failed',
      reason: 'pre_routing_failure',
      wasCanceled,
    });
    if (!wasCanceled) {
      await updateDeploymentStatus(context.get('db'), deployment.id, 'failed', msg);
      input.currentStatus = 'failed';
    } else {
      await updateDeploymentStatus(context.get('db'), deployment.id, 'canceled', msg, {
        force: true,
      });
      input.currentStatus = 'canceled';
    }
    emitError();
    if (!wasCanceled && context.env.EMAIL && owner.email) {
      const notification = sendDeployFailedEmail(context.env, owner.email, project.slug, msg).catch(
        (err: unknown) =>
          logger.error('catch', 'failed_email_send_failed', err, {
            projectSlug: project.slug,
          }),
      );
      try {
        context.executionCtx.waitUntil(notification);
      } catch {
        await notification;
      }
    }
  }
}
