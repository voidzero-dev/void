import { and, asc, eq, gte } from 'drizzle-orm';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { materializeDurableObjectSnapshot } from '../provisioning/durable-objects.ts';
import { deployments } from '../schema.ts';
import { preview } from './common.ts';

/** Deployments one call reads before it returns a cursor. */
const DEPLOYMENTS_PER_CALL = 25;
/**
 * Time one call spends starting copies: as long as it can while copies still
 * in flight and the response finish inside the CLI's 300-second operator
 * request timeout. A release with more modules continues on the next call.
 */
export const MATERIALIZE_BUDGET_MS = 240_000;

/**
 * Copy the modules of every stored Durable Object release back under its own
 * prefix, so a platform rolled back to a release without the module store can
 * still restore it (design doc 0097). Bounded per call: pass `nextCursor`
 * back until `complete`. The cursor names the first release the next call
 * reads, which may be one this call only partly copied. A dry run reports what
 * each release lacks.
 */
export async function materializeDurableSnapshots(
  db: Db,
  env: ApiEnv['Bindings'],
  dryRun = false,
  cursor?: string,
  budgetMs = MATERIALIZE_BUDGET_MS,
) {
  const deadline = Date.now() + budgetMs;
  const page = await db
    .select({ id: deployments.id, projectId: deployments.project_id })
    .from(deployments)
    .where(
      and(eq(deployments.bundle_stored, true), cursor ? gte(deployments.id, cursor) : undefined),
    )
    .orderBy(asc(deployments.id))
    .limit(DEPLOYMENTS_PER_CALL + 1);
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
  for (const deployment of page.slice(0, DEPLOYMENTS_PER_CALL)) {
    if (!dryRun && releases.length > 0 && Date.now() >= deadline) {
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
  resumeAt ??= page[DEPLOYMENTS_PER_CALL]?.id;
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
