import { and, asc, eq, gt } from 'drizzle-orm';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { materializeDurableObjectSnapshot } from '../provisioning/durable-objects.ts';
import { deployments } from '../schema.ts';
import { preview } from './common.ts';

/** Deployments one call reads before it returns a cursor. */
const DEPLOYMENTS_PER_CALL = 25;
/** Module copies after which a call stops at the end of the current release. */
const COPIES_PER_CALL = 2000;

/**
 * Copy the modules of every stored Durable Object release back under its own
 * prefix, so a platform rolled back to a release without the module store can
 * still restore it (design doc 0097). Bounded per call: pass `nextCursor`
 * back until `complete`. A dry run reports what each release lacks.
 */
export async function materializeDurableSnapshots(
  db: Db,
  env: ApiEnv['Bindings'],
  dryRun = false,
  cursor?: string,
) {
  const page = await db
    .select({ id: deployments.id, projectId: deployments.project_id })
    .from(deployments)
    .where(
      and(eq(deployments.bundle_stored, true), cursor ? gt(deployments.id, cursor) : undefined),
    )
    .orderBy(asc(deployments.id))
    .limit(DEPLOYMENTS_PER_CALL + 1);
  const releases: Array<{
    deployment: string;
    project: string;
    modules?: number;
    missing?: number;
    error?: string;
  }> = [];
  let copied = 0;
  let last: string | undefined;
  for (const deployment of page.slice(0, DEPLOYMENTS_PER_CALL)) {
    if (copied >= COPIES_PER_CALL) {
      break;
    }
    try {
      const result = await materializeDurableObjectSnapshot(
        env,
        deployment.projectId,
        deployment.id,
        dryRun,
      );
      copied += result.missing;
      releases.push({ deployment: deployment.id, project: deployment.projectId, ...result });
    } catch (error) {
      releases.push({
        deployment: deployment.id,
        project: deployment.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    last = deployment.id;
  }
  const complete = last === page.at(-1)?.id || page.length === 0;
  const result = {
    releases,
    missing: releases.reduce((total, release) => total + (release.missing ?? 0), 0),
    failed: releases.filter((release) => release.error !== undefined).length,
    complete,
    nextCursor: complete ? null : (last ?? null),
  };
  return dryRun
    ? preview('system.materialize-durable-snapshots', 'durable-object-releases', {
        ...result,
        effect:
          'Copy each stored Durable Object release module from the shared module store back under its release, where platform releases before the store read it.',
      })
    : result;
}
