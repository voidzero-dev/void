import { and, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { deleteDeploymentAssetIndex } from '../asset-segments/deployment-index.ts';
import { deleteWorkerBundle } from '../assets.ts';
import { deleteDispatchScript } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { DEFAULT_DISPATCH_NAMESPACE } from '../constants.ts';
import { getDeployment, getProject } from '../db.ts';
import type { Db, DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { createIsrStore } from '../isr-store.ts';
import { getProjectDeploymentWorkerName } from '../naming.ts';
import {
  deleteContainerApplicationIdempotent,
  findContainerApplication,
  perDeployContainerApplicationName,
} from '../provisioning/containers.ts';
import { deleteSandboxController, isManagedSandbox } from '../provisioning/sandbox-controller.ts';
import { deployments, projectCleanupJobs } from '../schema.ts';
import type { DeployManifest, Deployment, Project } from '../types.ts';
import { clearIsrCache } from './cache.ts';

type RetiredDeploymentStep =
  | 'dispatch_script'
  | 'asset_index'
  | 'sandbox_container'
  | 'worker_bundle';

/**
 * Remove what a deployment that can no longer be rolled back to leaves behind, except its page
 * cache and what other deployments may share: asset segments and Worker modules. Each step runs even when another failed; `failed` hears about each failure.
 */
export async function removeRetiredDeployment(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Pick<Project, 'id' | 'slug'>,
  retired: Pick<Deployment, 'id' | 'manifest'>,
  failed: (step: RetiredDeploymentStep, error: unknown) => void,
): Promise<void> {
  const attempt = async (step: RetiredDeploymentStep, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      failed(step, error);
    }
  };
  await attempt('dispatch_script', () =>
    deleteDispatchScript(
      platformCloudflareApi(env.CF_API_TOKEN),
      env.CF_ACCOUNT_ID,
      env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
      getProjectDeploymentWorkerName(project.slug, retired.id),
    ),
  );
  await attempt('asset_index', () => deleteDeploymentAssetIndex(env, db, project.id, retired.id));
  await attempt('sandbox_container', async () => {
    const manifest = retired.manifest ? (JSON.parse(retired.manifest) as DeployManifest) : null;
    const sandbox = manifest?.sandbox;
    if (!sandbox) {
      return;
    }
    if (isManagedSandbox(manifest)) {
      await deleteSandboxController(
        env.CF_ACCOUNT_ID,
        env.CF_API_TOKEN,
        project.id,
        retired.id,
        sandbox,
        env.SANDBOX_CONCURRENCY_COUNTER,
        db,
      );
      return;
    }
    const application = await findContainerApplication(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      perDeployContainerApplicationName(project.id, retired.id, sandbox.containerName),
    );
    if (application) {
      await deleteContainerApplicationIdempotent(
        env.CF_ACCOUNT_ID,
        env.CF_API_TOKEN,
        application.id,
      );
    }
  });
  // Every Worker deployment may hold a module index (design doc 0097), so
  // remove the bundle prefix even when no release snapshot was stored.
  await attempt('worker_bundle', async () => {
    await deleteWorkerBundle(env.STATIC_ASSETS_R2, project.id, retired.id);
    // A stored bundle protects its asset segments and Worker modules, so say it is gone only once it is.
    await db
      .update(deployments)
      .set({ bundle_stored: false })
      .where(and(eq(deployments.id, retired.id), eq(deployments.project_id, project.id)));
  });
}

/**
 * Stop retaining the deployments `condition` selects, and queue the removal of each. One
 * statement does each step, because a project can retain every deployment it ever made. The
 * removal waits: dispatch caches routing for 60 s, so requests can still reach a deployment that
 * was just replaced. Until its job has run, no other cleanup removes the deployment's Worker.
 */
export async function retireDeployments(tx: DbOrTx, condition: SQL): Promise<void> {
  await tx.execute(sql`
    INSERT INTO ${projectCleanupJobs} (target, project_id, kind, payload, next_attempt_at)
    SELECT 'retired-deployment:' || ${deployments.project_id} || ':' || ${deployments.id},
      ${deployments.project_id}, 'retired-deployment',
      jsonb_build_object('deploymentId', ${deployments.id}), now() + interval '5 minutes'
    FROM ${deployments} WHERE ${condition}`);
  await tx.update(deployments).set({ retained: false }).where(condition);
}

/**
 * Run a `retired-deployment` job. The asset segments and Worker modules only it used go when the
 * next deploy collects them, or with the project on a plan without a retention limit, where
 * Worker deploys collect nothing.
 */
export async function runRetiredDeploymentCleanup(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  const [project, retired] = await Promise.all([
    getProject(db, projectId),
    getDeployment(db, deploymentId),
  ]);
  // Deleting the project removes all of this itself.
  if (!project || !retired) {
    return;
  }
  const errors: Array<unknown> = [];
  await removeRetiredDeployment(env, db, project, retired, (_step, error) => errors.push(error));
  await clearIsrCache(createIsrStore(env.STATIC_ASSETS_R2, env.ISR_CACHE), projectId, deploymentId);
  if (errors.length > 0) {
    throw errors[0];
  }
}
