import { and, asc, eq, gt, gte } from 'drizzle-orm';
import { R2CallBudget, R2CallBudgetExhausted, WORKER_SUBREQUEST_LIMIT } from '../concurrency.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { materializeDurableObjectSnapshot } from '../provisioning/durable-objects.ts';
import { deployments } from '../schema.ts';
import { preview } from './common.ts';

/**
 * How long one call keeps starting work. It must answer before the CLI stops
 * waiting: 300 seconds for an operator POST (`OPERATOR_MUTATION_TIMEOUT_MS` in
 * `packages/void/src/cli/operator-client.ts`). Once the budget is spent, a call
 * starts nothing new but finishes the copies already running, at most
 * `DURABLE_SNAPSHOT_COPY_CONCURRENCY` modules, then responds.
 *
 * On a test platform copying 2,611-module releases, that tail took under 6
 * seconds: four calls returned 242 to 245 seconds after they started. The 60
 * seconds left over is ten times that, for R2 slower than the test saw. If a
 * call overruns anyway, nothing is lost: the CLI reports a timeout, and running
 * again from the same cursor skips every module already copied.
 *
 * The subrequest limit bounds a call too. See `R2CallBudget`.
 */
export const MATERIALIZE_BUDGET_MS = 240_000;

/**
 * Copy the modules of every stored Durable Object release back under its own
 * prefix, so a platform rolled back to a release without the module store can
 * still restore it (design doc 0097). Each call stops starting work after
 * `budgetMs`: pass `nextCursor` back until `complete`. The cursor names the
 * first release the next call reads, which may be one this call only partly
 * copied. A dry run reports what each release lacks.
 */
export async function materializeDurableSnapshots(
  db: Db,
  env: ApiEnv['Bindings'],
  {
    dryRun = false,
    cursor,
    budgetMs = MATERIALIZE_BUDGET_MS,
    subrequestLimit = WORKER_SUBREQUEST_LIMIT,
  }: { dryRun?: boolean; cursor?: string; budgetMs?: number; subrequestLimit?: number } = {},
) {
  const deadline = Date.now() + budgetMs;
  // Count R2 calls so a call stops before Cloudflare refuses a subrequest.
  const budget = new R2CallBudget(subrequestLimit);
  const counted = { ...env, STATIC_ASSETS_R2: budget.bucket(env.STATIC_ASSETS_R2) };
  // One release per query: each costs an R2 listing and snapshot read, far
  // more than the indexed lookup, and the budget alone decides when to stop.
  const nextRelease = async (from: string | undefined, inclusive: boolean) => {
    const [row] = await db
      .select({ id: deployments.id, projectId: deployments.project_id })
      .from(deployments)
      .where(
        and(
          eq(deployments.bundle_stored, true),
          from === undefined
            ? undefined
            : inclusive
              ? gte(deployments.id, from)
              : gt(deployments.id, from),
        ),
      )
      .orderBy(asc(deployments.id))
      .limit(1);
    return row;
  };
  const releases: Array<{
    deployment: string;
    project: string;
    modules?: number;
    missing?: number;
    copied?: number;
    error?: string;
  }> = [];
  // The first release this call did not finish, if any.
  let resumeAt: string | undefined;
  for (
    let deployment = await nextRelease(cursor, true);
    deployment;
    deployment = await nextRelease(deployment.id, false)
  ) {
    if (releases.length > 0 && Date.now() >= deadline) {
      resumeAt = deployment.id;
      break;
    }
    try {
      const { complete, ...result } = await materializeDurableObjectSnapshot(
        counted,
        deployment.projectId,
        deployment.id,
        { dryRun, deadline, budget },
      );
      releases.push({ deployment: deployment.id, project: deployment.projectId, ...result });
      if (!complete) {
        resumeAt = deployment.id;
        break;
      }
    } catch (error) {
      // A release that cannot even be read within a whole call is reported.
      if (error instanceof R2CallBudgetExhausted && releases.length > 0) {
        resumeAt = deployment.id;
        break;
      }
      releases.push({
        deployment: deployment.id,
        project: deployment.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const complete = resumeAt === undefined;
  const result = {
    releases,
    missing: releases.reduce((total, release) => total + (release.missing ?? 0), 0),
    copied: releases.reduce((total, release) => total + (release.copied ?? 0), 0),
    failed: releases.filter((release) => release.error !== undefined).length,
    complete,
    nextCursor: resumeAt ?? null,
  };
  return dryRun
    ? preview('system.materialize-durable-snapshots', 'durable-object-releases', {
        ...result,
        effect:
          'Copy each stored Durable Object release module from the shared module store back under its release, where platform releases before the store read it.',
      })
    : result;
}
