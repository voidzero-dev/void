import { and, asc, eq, gt, gte } from 'drizzle-orm';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { materializeDurableObjectSnapshot } from '../provisioning/durable-objects.ts';
import { deployments } from '../schema.ts';
import { preview } from './common.ts';

/**
 * Time one call spends starting work. The CLI gives an operator POST 300
 * seconds (`OPERATOR_MUTATION_TIMEOUT_MS` in `packages/void/src/cli/operator-client.ts`).
 * Measured on a test platform copying 2,611-module releases: calls with this
 * budget returned after 242 to 245 seconds, so the copies still in flight and
 * the response took under 6 seconds past it. The rest of the 60 seconds is for
 * slower R2 reads than that test saw.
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
  dryRun = false,
  cursor?: string,
  budgetMs = MATERIALIZE_BUDGET_MS,
) {
  const deadline = Date.now() + budgetMs;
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
        env,
        deployment.projectId,
        deployment.id,
        { dryRun, deadline },
      );
      releases.push({ deployment: deployment.id, project: deployment.projectId, ...result });
      if (!complete) {
        resumeAt = deployment.id;
        break;
      }
    } catch (error) {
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
