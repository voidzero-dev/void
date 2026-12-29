import { WorkerEntrypoint } from 'cloudflare:workers';
import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { DEFAULT_DISPATCH_NAMESPACE } from './constants.ts';
import { createDb, getDeployment, getProject, getUser } from './db.ts';
import type { Db } from './db.ts';
import { CUTOVER_RECOVERY_STALE_MS } from './deploy/recovery.ts';
import type { ApiEnv } from './env.ts';
import { resolvePlanLimits } from './plans.ts';
import { platformDisabled } from './platform-gate.ts';
import { CF_API_BASE, cfFetch, CloudflareApiError } from './provisioning/cloudflare-api.ts';
import { managedWorkflowName } from './provisioning/workflows.ts';
import { computeDispatchLimits } from './routing-limits.ts';
import { deployments, workflowRuns } from './schema.ts';
import type { DeployManifest } from './types.ts';

type Identity = { projectId: string; className: string };

class WorkflowUnavailable extends Error {}

// checked_at also fences stale provider responses. Two updates in the same
// clock tick must still produce distinct claims.
const nextCheck = sql`greatest(clock_timestamp(), ${workflowRuns.checked_at} + interval '1 microsecond')`;

function runKey({ projectId, className }: Identity, id: string) {
  return and(
    eq(workflowRuns.project_id, projectId),
    eq(workflowRuns.workflow, className),
    eq(workflowRuns.instance_id, id),
  );
}

/** Resolve and pin under the same project lock used by cutover and retention. */
export async function resolveWorkflowTarget(
  db: Db,
  identity: Identity,
  instanceId: string,
  startedAt?: number,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${identity.projectId} FOR UPDATE`);
    const project = await getProject(tx, identity.projectId);
    if (project?.status !== 'active' || project.preview_client_id) {
      throw new WorkflowUnavailable('Workflow project is unavailable.');
    }
    const owner = await getUser(tx, project.user_id);
    if (!owner || owner.suspended_reason) {
      throw new WorkflowUnavailable('Workflow project is suspended.');
    }
    const [pin] = await tx.select().from(workflowRuns).where(runKey(identity, instanceId));
    const generation = pin?.instance_started_at?.getTime();
    if (startedAt !== undefined && generation !== undefined && startedAt < generation) {
      throw new WorkflowUnavailable('Workflow instance was replaced.');
    }
    const sameRun =
      pin && (startedAt === undefined || generation === undefined || startedAt === generation);
    if (!sameRun) {
      // A schedule or route may already serve the candidate while the database
      // still points at the previous deployment. Wait for the cutover to settle.
      const [cutover] = await tx
        .select({
          stale: sql<boolean>`${deployments.updated_at} <= now() - ${CUTOVER_RECOVERY_STALE_MS} * interval '1 millisecond'`,
        })
        .from(deployments)
        .where(
          and(
            eq(deployments.project_id, project.id),
            or(
              inArray(deployments.status, ['cutover', 'compensating']),
              and(
                eq(deployments.source, 'rollback-lease'),
                eq(deployments.status, 'pending'),
                sql`${deployments.manifest}::jsonb ->> 'state' IS DISTINCT FROM 'applied'`,
                // The lease of a database restore, which switches no code.
                sql`${deployments.manifest}::jsonb ->> 'databaseId' IS NULL`,
              ),
            ),
          ),
        )
        .limit(1);
      if (cutover?.stale) {
        throw new WorkflowUnavailable(
          'Workflow deployment cutover stalled. Retry the instance after the project deployment recovers.',
        );
      }
      if (cutover) {
        return null;
      }
    }
    const deploymentId = sameRun ? pin.deployment_id : project.active_deployment_id;
    if (!deploymentId) {
      throw new WorkflowUnavailable('Workflow project is unavailable.');
    }
    const limits = await resolvePlanLimits(tx, owner.plan);
    if ((!sameRun || !pin.holds_slot) && limits.workflowMaxConcurrentInstances > 0) {
      const occupied = await tx.$count(
        workflowRuns,
        and(eq(workflowRuns.project_id, project.id), eq(workflowRuns.holds_slot, true)),
      );
      if (occupied - Number(Boolean(pin?.holds_slot)) >= limits.workflowMaxConcurrentInstances) {
        return null;
      }
    }
    const deployment = await getDeployment(tx, deploymentId);
    const manifest: DeployManifest | null = deployment?.manifest
      ? (JSON.parse(deployment.manifest) as DeployManifest)
      : null;
    if (
      deployment?.project_id !== project.id ||
      !deployment.retained ||
      !manifest?.workflows?.some(({ className }) => className === identity.className)
    ) {
      throw new WorkflowUnavailable('Workflow is unavailable on this deployment.');
    }
    const admission = {
      deployment_id: deployment.id,
      holds_slot: true,
      instance_started_at:
        startedAt === undefined ? (pin?.instance_started_at ?? null) : new Date(startedAt),
    };
    if (pin) {
      await tx
        .update(workflowRuns)
        .set({ ...admission, checked_at: nextCheck })
        .where(runKey(identity, instanceId));
    } else {
      await tx.insert(workflowRuns).values({
        project_id: project.id,
        workflow: identity.className,
        instance_id: instanceId,
        ...admission,
      });
    }
    return {
      workerName: `user-${project.slug}-${deployment.id}`,
      className: identity.className,
      limits: computeDispatchLimits(limits, manifest.limits) ?? {},
    };
  });
}

// Only the platform-owned Workflow bridge receives this named service binding.
// Its immutable props determine the tenant and class; the event carries only
// the application's own input.
export class ManagedWorkflowControl extends WorkerEntrypoint<ApiEnv['Bindings'], Identity> {
  async admit(instanceId: string, startedAt: number) {
    try {
      return await this.resolve(instanceId, startedAt);
    } catch (error) {
      if (error instanceof WorkflowUnavailable) {
        return { denied: error.message };
      }
      throw error;
    }
  }

  // Existing owner Workers call this method until their next deployment.
  async resolve(instanceId: string, startedAt?: number) {
    const identity = this.ctx.props;
    if (
      !identity?.projectId ||
      !identity.className ||
      typeof instanceId !== 'string' ||
      !instanceId.length ||
      instanceId.length > 100 ||
      (startedAt !== undefined && !Number.isFinite(new Date(startedAt).getTime()))
    ) {
      throw new WorkflowUnavailable('Invalid Workflow instance identity.');
    }
    if (
      this.env.PLATFORM_TRAFFIC_STATE === 'staging' ||
      this.env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
      (await platformDisabled(this.env))
    ) {
      return null;
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    const target = await resolveWorkflowTarget(db, identity, instanceId, startedAt);
    if (target) {
      return target;
    }
    // A terminated or failed run cannot release its slot itself. Check the
    // oldest outstanding instances of this project before deferring new work.
    if (await reapWorkflowRuns(this.env, db, identity.projectId)) {
      return resolveWorkflowTarget(db, identity, instanceId, startedAt);
    }
    return null;
  }

  async release(instanceId: string, startedAt: number) {
    if (!Number.isFinite(new Date(startedAt).getTime())) {
      throw new Error('Invalid Workflow generation.');
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    const identity = this.ctx.props;
    await releaseWorkflowSlot(db, identity, instanceId, startedAt);
    // Busy Workflows collect prior completions through their native binding.
    // This scales with completions and avoids one account REST call per run.
    return db.transaction(async (tx) => {
      const candidates = await tx
        .select({ id: workflowRuns.instance_id, at: workflowRuns.checked_at })
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.project_id, identity.projectId),
            eq(workflowRuns.workflow, identity.className),
            eq(workflowRuns.holds_slot, false),
            lt(workflowRuns.checked_at, sql`now() - interval '1 minute'`),
          ),
        )
        .orderBy(asc(workflowRuns.checked_at))
        .limit(4)
        .for('update', { skipLocked: true });
      if (!candidates.length) {
        return [];
      }
      return tx
        .update(workflowRuns)
        .set({ checked_at: nextCheck })
        .where(
          and(
            eq(workflowRuns.project_id, identity.projectId),
            eq(workflowRuns.workflow, identity.className),
            inArray(
              workflowRuns.instance_id,
              candidates.map((row) => row.id),
            ),
          ),
        )
        .returning({ id: workflowRuns.instance_id, at: workflowRuns.checked_at });
    });
  }

  async forget(id: string, at: string) {
    // A restart or a reused ID changes the claim before this callback arrives.
    await createDb(this.env.HYPERDRIVE.connectionString)
      .delete(workflowRuns)
      .where(
        and(
          runKey(this.ctx.props, id),
          eq(workflowRuns.checked_at, at),
          eq(workflowRuns.holds_slot, false),
        ),
      );
  }
}

export async function releaseWorkflowSlot(
  db: Db,
  identity: Identity,
  id: string,
  startedAt: number,
) {
  await db
    .update(workflowRuns)
    .set({ holds_slot: false, checked_at: nextCheck })
    .where(and(runKey(identity, id), eq(workflowRuns.instance_started_at, new Date(startedAt))));
}

/** Termination, cancellation and deletion may happen without re-entering user code. */
export async function reapWorkflowRuns(env: ApiEnv['Bindings'], db: Db, projectId?: string) {
  let released = false;
  // A slow provider must leave time for both admission and other scheduled maintenance.
  const signal = AbortSignal.timeout(projectId ? 3000 : 15_000);
  const rows = await db
    .select()
    .from(workflowRuns)
    .where(
      projectId
        ? and(
            eq(workflowRuns.project_id, projectId),
            eq(workflowRuns.holds_slot, true),
            lt(workflowRuns.checked_at, sql`now() - interval '30 seconds'`),
          )
        : lt(workflowRuns.checked_at, sql`now() - interval '1 hour'`),
    )
    .orderBy(asc(workflowRuns.checked_at))
    .limit(projectId ? 4 : 100);
  for (const row of rows) {
    if (signal.aborted) {
      break;
    }
    const key = and(
      runKey({ projectId: row.project_id, className: row.workflow }, row.instance_id),
      eq(workflowRuns.checked_at, row.checked_at),
    );
    // Elect a single checker across simultaneous admissions and the cron. A new
    // run or a replay changes checked_at and fences off a stale terminal read.
    const [claimed] = await db
      .update(workflowRuns)
      .set({ checked_at: nextCheck })
      .where(key)
      .returning({ at: workflowRuns.checked_at });
    if (!claimed) {
      continue;
    }
    const claim = and(
      runKey({ projectId: row.project_id, className: row.workflow }, row.instance_id),
      eq(workflowRuns.checked_at, claimed.at),
    );
    const workflow = await managedWorkflowName({
      projectId: row.project_id,
      className: row.workflow,
      namespace: env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
    });
    let finished = false;
    try {
      const state = await cfFetch<{ status: string }>(
        CF_API_BASE +
          '/' +
          env.CF_ACCOUNT_ID +
          '/workflows/' +
          workflow +
          '/instances/' +
          encodeURIComponent(row.instance_id) +
          '?simple=true',
        env.CF_API_TOKEN,
        { signal },
      );
      finished = ['complete', 'errored', 'terminated'].includes(state.status);
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) {
        finished = true;
      } else {
        console.warn('[workflows] Could not check instance retention', row.deployment_id);
      }
    }
    if (finished) {
      const cleared = await db
        .delete(workflowRuns)
        .where(claim)
        .returning({ id: workflowRuns.instance_id });
      released ||= cleared.length > 0;
    }
  }
  return released;
}
