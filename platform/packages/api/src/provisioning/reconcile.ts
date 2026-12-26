import { eq, sql } from 'drizzle-orm';
import { getDeployment, getProject, getProjectResources } from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { InvocationBudget } from '../invocation-budget.ts';
import { resources as resourceTable } from '../schema.ts';
import type { DeployManifest } from '../types.ts';
import { openProjectSubdomains } from '../zero-trust/project.ts';
import { reconcileManagedDurableObjects, verifyManagedDurableObjects } from './durable-objects.ts';
import { reconcileProjectSandboxController } from './sandbox-controller.ts';
import { applyWorkflowSettings, prepareWorkflowSettingsChange } from './workflows.ts';

/**
 * Caller holds the project's cutover lock for the provider writes and tracks their undo on rollback.
 * With `verifyHosts`, Durable Object hosts are only checked: a restore
 * moved them outside the lock beforehand. `outgoing` is the deployment a rollback replaces.
 *
 * Returns the step to run once the project's routes are switched.
 */
export async function reconcileManagedResources(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  deploymentId: string | null,
  manifest: DeployManifest | null,
  recordUndo?: (undo: () => Promise<void>) => void,
  deadline?: number,
  {
    verifyHosts = false,
    outgoing = null,
  }: { verifyHosts?: boolean; outgoing?: DeployManifest | null } = {},
): Promise<() => Promise<void>> {
  // Reserve as much time for restoring earlier provider writes as they took.
  const workflowDeadline =
    deadline === undefined ? undefined : Math.floor((Date.now() + deadline) / 2);
  const resources = await getProjectResources(db, projectId);
  if (verifyHosts) {
    await verifyManagedDurableObjects(env, db, projectId, deploymentId, manifest, resources);
  } else {
    await reconcileManagedDurableObjects(env, db, projectId, deploymentId, manifest, {
      recordUndo,
      budget: deadline === undefined ? undefined : new InvocationBudget(deadline - Date.now()),
      resources,
    });
  }
  await reconcileProjectSandboxController(env, db, projectId, deploymentId, manifest);
  const closeSubdomains = await openProjectSubdomains(
    env,
    db,
    projectId,
    manifest,
    recordUndo && { outgoing, record: recordUndo },
  );
  const workflows = resources.filter((resource) => resource.type === 'workflow');
  if (!workflows.length) {
    return closeSubdomains;
  }
  const project = recordUndo ? await getProject(db, projectId) : null;
  const active = project?.active_deployment_id
    ? await getDeployment(db, project.active_deployment_id)
    : null;
  const previous = active?.manifest ? (JSON.parse(active.manifest) as DeployManifest) : null;
  const changes = [];
  for (const resource of workflows) {
    const desired = manifest?.workflows?.find(
      (definition) => definition.className === resource.binding_name,
    );
    if (desired && resource.metadata.pendingDeployment) {
      // From the first committed cutover on, keep its instances and history
      // even when a later deployment removes the definition.
      await db
        .update(resourceTable)
        .set({ metadata: sql`${resourceTable.metadata} - 'pendingDeployment'` })
        .where(eq(resourceTable.id, resource.id));
    }
    if (!resource.metadata.configurable) {
      continue;
    }
    const change = await prepareWorkflowSettingsChange(
      env,
      projectId,
      resource,
      desired?.settings,
      workflowDeadline,
      !desired,
    );
    if (change) {
      const before = previous?.workflows?.find(
        (entry) => entry.className === resource.binding_name,
      )?.settings;
      changes.push({ ...change, resource, before });
    }
  }
  // A failed cutover can leave provider schedules ahead of the committed deployment.
  // Free the slots Cloudflare is actually using before activating replacement schedules.
  changes.sort((a, b) => a.scheduleDelta - b.scheduleDelta);
  for (const { apply, resource, before } of changes) {
    recordUndo?.(() => applyWorkflowSettings(env, projectId, resource, before, undefined, !before));
    await apply();
  }
  return closeSubdomains;
}
