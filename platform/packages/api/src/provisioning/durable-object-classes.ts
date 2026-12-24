import { sha256Hex } from '@void/deploy-core';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { getDeployment, getProjectResources } from '../db.ts';
import type { Db } from '../db.ts';
import { retireDeployments } from '../deploy/retired-deployment.ts';
import type { ApiEnv } from '../env.ts';
import { recordProjectAuditEvent } from '../project-audit.ts';
import type { ProjectAuditActor } from '../project-audit.ts';
import { requireNormalizedProject } from '../project-state.ts';
import { deployments, resources, workflowRuns } from '../schema.ts';
import type { DeployManifest, Project, Resource } from '../types.ts';
import {
  finishDurableObjectDeletion,
  isCreatedDurableObjectClass,
  MAX_PROJECT_CLASSES,
  manifestDurableObjectClasses,
  queueDurableObjectDeletion,
} from './durable-objects.ts';

type DurableObjectClassStatus = Readonly<{
  className: string;
  /** Whether the live deployment names the class. */
  inUse: boolean;
  /** When a deployment with the class last went live; null when every deploy with it failed. */
  lastDeployedAt: string | null;
  /** How many older deployments need its storage. Deleting it gives up rollback to them. */
  rollbackTargets: number;
}>;

/** The classes the live deployment names. Throws when the project doesn't record which one is live. */
async function liveClasses(db: Db, project: Project): Promise<Set<string>> {
  await requireNormalizedProject(db, project);
  const live = project.active_deployment_id
    ? await getDeployment(db, project.active_deployment_id)
    : null;
  return manifestDurableObjectClasses(
    live?.manifest ? (JSON.parse(live.manifest) as DeployManifest) : null,
  );
}

async function classResources(db: Db, projectId: string): Promise<Array<Resource>> {
  return (await getProjectResources(db, projectId)).filter(({ type }) => type === 'durable-object');
}

/** The Durable Object classes a project stores, those the live deployment uses first. */
export async function listDurableObjectClasses(
  db: Db,
  project: Project,
): Promise<{ limit: number; classes: Array<DurableObjectClassStatus> }> {
  const className = sql<string>`binding->>'className'`;
  const [hosts, live, deployed] = await Promise.all([
    classResources(db, project.id),
    liveClasses(db, project),
    // Group in the database: a project can have thousands of deployments.
    db
      .select({
        className,
        lastDeployedAt: sql<string>`max(${deployments.deployed_at})`,
        rollbackTargets: sql<number>`(count(*) FILTER (WHERE ${deployments.retained}
          AND ${deployments.id} IS DISTINCT FROM ${project.active_deployment_id}::text))::integer`,
      })
      .from(deployments)
      .innerJoin(
        sql`jsonb_array_elements(${deployments.manifest}::jsonb->'durableObjects'->'bindings') AS binding`,
        sql`true`,
      )
      .where(
        and(eq(deployments.project_id, project.id), sql`${deployments.deployed_at} IS NOT NULL`),
      )
      .groupBy(className),
  ]);
  const history = new Map(deployed.map((row) => [row.className, row]));
  const classes = hosts
    .filter(isCreatedDurableObjectClass)
    .map(({ binding_name: name }): DurableObjectClassStatus => ({
      className: name,
      inUse: live.has(name),
      lastDeployedAt: history.get(name)?.lastDeployedAt ?? null,
      rollbackTargets: history.get(name)?.rollbackTargets ?? 0,
    }));
  classes.sort(
    (a, b) => Number(b.inUse) - Number(a.inUse) || a.className.localeCompare(b.className),
  );
  return { limit: MAX_PROJECT_CLASSES, classes };
}

/** Exactly what deleting a class removes, as true under the project lock it was read with. */
export type AuthorizedClassDeletion = Readonly<{
  resource: Resource;
  /** The storage to delete; null for a class that was never created, which holds no data. */
  storageId: string | null;
  /** Older deployments bound to the storage, newest first. They can't be rolled back to after it. */
  rollbackDeployments: ReadonlyArray<Readonly<{ id: string; deployedAt: string | null }>>;
  /** Identifies all of the above. A delete must send the one its caller reviewed. */
  confirmation: string;
}>;

export type ClassDeletionRefusal =
  | Readonly<{ refused: 'missing' | 'in-use' }>
  | Readonly<{ refused: 'workflow-running'; deploymentId: string }>;

/** The deployments a project could roll back to that are bound to a class's lasting storage. */
function boundRollbackDeployments(project: Project, className: string): SQL {
  const bindings = JSON.stringify([{ className }]);
  return sql`${deployments.project_id} = ${project.id}
    AND ${deployments.retained}
    AND ${deployments.id} IS DISTINCT FROM ${project.active_deployment_id}::text
    AND ${deployments.manifest}::jsonb->'durableObjects'->'bindings' @> ${bindings}::jsonb`;
}

/**
 * Decide whether a class may be deleted, and what that removes. Reviewing and deleting both call
 * this under the project lock with no deployment running, so a delete never acts on what was only
 * true when someone looked.
 */
export async function authorizeClassDeletion(
  tx: Db,
  project: Project,
  className: string,
): Promise<AuthorizedClassDeletion | ClassDeletionRefusal> {
  const live = await liveClasses(tx, project);
  const resource = (await classResources(tx, project.id)).find(
    ({ binding_name }) => binding_name === className,
  );
  if (!resource) {
    return { refused: 'missing' };
  }
  if (live.has(className)) {
    return { refused: 'in-use' };
  }
  const bound = boundRollbackDeployments(project, className);
  // An unfinished Workflow run needs its deployment's Worker, so that one cannot be retired.
  const [pinned] = await tx
    .select({ id: workflowRuns.deployment_id })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.project_id, project.id),
        inArray(
          workflowRuns.deployment_id,
          tx.select({ id: deployments.id }).from(deployments).where(bound),
        ),
      ),
    )
    .limit(1);
  if (pinned) {
    return { refused: 'workflow-running', deploymentId: pinned.id };
  }
  const rollbackDeployments = await tx
    .select({ id: deployments.id, deployedAt: deployments.deployed_at })
    .from(deployments)
    .where(bound)
    .orderBy(desc(deployments.created_at), desc(deployments.id));
  const storageId = isCreatedDurableObjectClass(resource)
    ? (resource.metadata.namespaceId as string)
    : null;
  const ids = rollbackDeployments.map(({ id }) => id);
  return {
    resource,
    storageId,
    rollbackDeployments,
    confirmation: await sha256Hex(JSON.stringify([resource.id, storageId, ...ids.sort()])),
  };
}

/**
 * Commit an authorized deletion in the transaction that authorized it: free the class's slot,
 * retire the deployments bound to its storage and queue the storage's deletion. Then run
 * `settleClassDeletion` once this has committed.
 *
 * The database goes first. Deleting the storage first and then failing to commit would leave a
 * class without a Worker, which stops every later deploy and rollback.
 */
export async function recordClassDeletion(
  tx: Db,
  project: Project,
  { resource, rollbackDeployments }: AuthorizedClassDeletion,
  actor: ProjectAuditActor,
): Promise<void> {
  const className = resource.binding_name;
  await tx.delete(resources).where(eq(resources.id, resource.id));
  await queueDurableObjectDeletion(tx, project.id, resource);
  await retireDeployments(tx, boundRollbackDeployments(project, className));
  await recordProjectAuditEvent(tx, {
    projectId: project.id,
    actor,
    action: 'durable_object_deleted',
    details: { className, retiredDeployments: rollbackDeployments.map(({ id }) => id) },
  });
}

/**
 * How a recorded deletion stands: `deleted` once Cloudflare no longer has the Worker, `pending`
 * while the scheduled runner still has to retry it, and `canceled` when an earlier platform
 * release deployed the class again first and so kept its storage.
 */
type ClassDeletionOutcome = 'deleted' | 'pending' | 'canceled';

export async function settleClassDeletion(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  { resource, storageId }: AuthorizedClassDeletion,
): Promise<{ outcome: ClassDeletionOutcome; remaining: number }> {
  let outcome: ClassDeletionOutcome = 'deleted';
  try {
    await finishDurableObjectDeletion(env, db, projectId, resource.cf_id);
  } catch (error) {
    outcome = 'pending';
    console.warn('[durable-objects] storage deletion will be retried', {
      worker: resource.cf_id,
      err: error instanceof Error ? error.message : String(error),
    });
  }
  const stored = (await classResources(db, projectId)).filter(isCreatedDurableObjectClass);
  const kept = stored.some(
    ({ cf_id, metadata }) =>
      cf_id === resource.cf_id && (storageId === null || metadata.namespaceId === storageId),
  );
  return { outcome: kept ? 'canceled' : outcome, remaining: stored.length };
}
