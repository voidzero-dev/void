import { and, eq, sql } from 'drizzle-orm';
import {
  enqueueProjectCleanupJobs,
  getDeployment,
  getProjectResources,
  getRetainedDeploymentsExcluding,
  markDeploymentRetained,
} from '../db.ts';
import type { Db } from '../db.ts';
import { retiredDeploymentCleanupJob } from '../deploy/retired-deployment.ts';
import { recordProjectAuditEvent } from '../project-audit.ts';
import type { ProjectAuditActor } from '../project-audit.ts';
import { deployments, resources } from '../schema.ts';
import type { DeployManifest, Deployment, Project, Resource } from '../types.ts';
import { pinnedWorkflowDeployments } from '../workflow-retention.ts';
import {
  durableObjectDeletionJob,
  isCreatedDurableObjectClass,
  MAX_PROJECT_CLASSES,
  manifestDurableObjectClasses,
} from './durable-objects.ts';

type DurableObjectClassStatus = Readonly<{
  className: string;
  /** Whether the live deployment names the class. */
  inUse: boolean;
  /** When a deployment with the class last went live; null when every deploy with it failed. */
  lastDeployedAt: string | null;
  /** Older deployments that need its storage, newest first. Deleting it gives up rollback to them. */
  rollbackDeployments: ReadonlyArray<Readonly<{ id: string; deployedAt: string | null }>>;
}>;

function parseManifest(deployment: Pick<Deployment, 'manifest'> | null): DeployManifest | null {
  return deployment?.manifest ? (JSON.parse(deployment.manifest) as DeployManifest) : null;
}

/** The deployments bound to a class's lasting storage. */
function boundTo<T extends Pick<Deployment, 'manifest'>>(
  className: string,
  candidates: ReadonlyArray<T>,
): Array<T> {
  return candidates.filter((candidate) =>
    parseManifest(candidate)?.durableObjects?.bindings.some(
      (binding) => binding.className === className,
    ),
  );
}

async function liveClasses(db: Db, project: Project): Promise<Set<string>> {
  return manifestDurableObjectClasses(
    parseManifest(
      project.active_deployment_id ? await getDeployment(db, project.active_deployment_id) : null,
    ),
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
  const [hosts, live, retained, deployed] = await Promise.all([
    classResources(db, project.id),
    liveClasses(db, project),
    getRetainedDeploymentsExcluding(db, project.id, project.active_deployment_id ?? ''),
    // Group in the database: a project can have thousands of deployments.
    db
      .select({ className, at: sql<string>`max(${deployments.deployed_at})` })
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
  const deployedAt = new Map(deployed.map((row) => [row.className, row.at]));
  const classes = hosts
    .filter(isCreatedDurableObjectClass)
    .map(({ binding_name: name }): DurableObjectClassStatus => ({
      className: name,
      inUse: live.has(name),
      lastDeployedAt: deployedAt.get(name) ?? null,
      rollbackDeployments: boundTo(name, retained).map(({ id, deployed_at }) => ({
        id,
        deployedAt: deployed_at,
      })),
    }));
  classes.sort(
    (a, b) => Number(b.inUse) - Number(a.inUse) || a.className.localeCompare(b.className),
  );
  return { limit: MAX_PROJECT_CLASSES, classes };
}

type RecordedClassDeletion =
  | { status: 'missing' | 'in-use' }
  | { status: 'workflow-running'; deploymentId: string }
  | {
      status: 'recorded';
      worker: string;
      retiredDeployments: Array<string>;
      /** Classes that still count toward the limit. */
      remaining: number;
    };

/**
 * Commit the deletion of a class the live deployment does not use: free its slot, retire the
 * deployments bound to its storage and queue the storage's deletion. A class that was never
 * created is not listed, but can be deleted too: its upload may have reached Cloudflare before it
 * failed, and the queued deletion removes a Worker it left. Call it under the project
 * lock with no deployment running, then run `finishDurableObjectDeletion` once this has committed.
 *
 * The database goes first. Deleting the storage first and then failing to commit would leave a
 * class without a Worker, which stops every later deploy and rollback.
 */
export async function recordDurableObjectClassDeletion(
  tx: Db,
  project: Project,
  className: string,
  actor: ProjectAuditActor,
): Promise<RecordedClassDeletion> {
  const hosts = await classResources(tx, project.id);
  const resource = hosts.find(({ binding_name }) => binding_name === className);
  if (!resource) {
    return { status: 'missing' };
  }
  if ((await liveClasses(tx, project)).has(className)) {
    return { status: 'in-use' };
  }
  const retiring = boundTo(
    className,
    await getRetainedDeploymentsExcluding(tx, project.id, project.active_deployment_id ?? ''),
  );
  // An unfinished Workflow run needs its deployment's Worker, so that one cannot be retired.
  const [pinned] = await pinnedWorkflowDeployments(tx, project.id, retiring);
  if (pinned) {
    return { status: 'workflow-running', deploymentId: pinned };
  }
  const retiredDeployments = retiring.map(({ id }) => id);
  await tx.delete(resources).where(eq(resources.id, resource.id));
  for (const id of retiredDeployments) {
    await markDeploymentRetained(tx, id, false);
  }
  await enqueueProjectCleanupJobs(tx, [
    durableObjectDeletionJob(project.id, resource),
    ...retiredDeployments.map((id) => retiredDeploymentCleanupJob(project.id, id)),
  ]);
  await recordProjectAuditEvent(tx, {
    projectId: project.id,
    actor,
    action: 'durable_object_deleted',
    details: { className, retiredDeployments },
  });
  return {
    status: 'recorded',
    worker: resource.cf_id,
    retiredDeployments,
    remaining: hosts.filter((host) => host !== resource && isCreatedDurableObjectClass(host))
      .length,
  };
}
