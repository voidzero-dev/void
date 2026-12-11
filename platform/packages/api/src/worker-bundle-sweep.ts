/**
 * Remove the `worker-bundles/{projectId}/{deploymentId}/` prefixes no release
 * needs. Retention evicts the bundles of retained deployments and teardown
 * removes a whole project, but a deployment that fails or is canceled is never
 * retained: its partial release snapshot, `modules.json` and Durable Object
 * assets stayed until the project was deleted.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { AI_LOGGING_SWEEP_KV_BUDGET } from './ai-logging-sweep.ts';
import { R2_DELETE_BATCH } from './assets.ts';
import type { Db } from './db.ts';
import { DEPLOYMENT_EXECUTION_LEASE_MS } from './deployment-execution.ts';
import { deployments, projects } from './schema.ts';
import { USAGE_ROLLOVER_SUBREQUEST_BUDGET } from './usage-rollover.ts';

const ROOT = 'worker-bundles/';
const SWEEP_KEY = 'worker-bundle-sweep:v1';

/**
 * Subrequests to Cloudflare services, R2 and KV included, that one Workers
 * Free invocation may make.
 * https://developers.cloudflare.com/workers/platform/limits/#subrequests
 */
const SERVICE_SUBREQUESTS_PER_INVOCATION = 1000;

/**
 * Scheduled jobs that walk R2 without a budget of their own share what the
 * budgeted hourly jobs (AI logging, usage rollover) leave: the stale
 * deployment input sweep, the module store sweep and this one.
 */
const UNBUDGETED_R2_SWEEPS = 3;

/**
 * R2 and KV calls one sweep may make: an equal share of what the budgeted
 * hourly jobs leave of the per-invocation limit, (1000 - 400 - 300) / 3 = 100.
 * The stale input sweep spends about as much: one list and up to 100
 * single-object deletes per call.
 */
export const BUNDLE_SWEEP_SUBREQUEST_BUDGET = Math.floor(
  (SERVICE_SUBREQUESTS_PER_INVOCATION -
    AI_LOGGING_SWEEP_KV_BUDGET -
    USAGE_ROLLOVER_SUBREQUEST_BUDGET) /
    UNBUDGETED_R2_SWEEPS,
);

/**
 * How long after a deployment ends its bundle is left alone. Only the release
 * snapshot writes under the prefix, and it aborts its writes after
 * `DURABLE_SNAPSHOT_BUDGET_MS`; a write already sent then ends with its
 * invocation. Recovery treats a run as gone once its execution lease expires,
 * so no run writes after this. A write that lands later anyway is removed by
 * the next pass, since the deployment stays ended.
 */
export const FAILED_BUNDLE_GRACE_MS = DEPLOYMENT_EXECUTION_LEASE_MS;

const ENDED_STATUSES = ['failed', 'canceled'] as const;

type Budget = { left: number };
type Progress = { removed: number; complete: boolean };

/**
 * Walk project prefixes and delete the bundles of deployments that ended
 * without going live, are not retained or active, and ended more than
 * `FAILED_BUNDLE_GRACE_MS` ago; bundles whose deployment or project row is
 * gone go too. Each R2 or KV call spends one unit of
 * `BUNDLE_SWEEP_SUBREQUEST_BUDGET`; what does not fit waits for the next
 * hourly run. Returns the number of objects deleted.
 */
export async function sweepEndedDeploymentBundles(
  r2: R2Bucket,
  kv: Pick<KVNamespace, 'get' | 'put' | 'delete'>,
  db: Db,
  now = Date.now(),
): Promise<number> {
  // The cursor read, the project listing and the closing cursor write.
  const budget: Budget = { left: BUNDLE_SWEEP_SUBREQUEST_BUDGET - 3 };
  const cursor = await kv.get(SWEEP_KEY);
  // Each project listed costs at least one more call.
  const page = await r2.list({
    prefix: ROOT,
    delimiter: '/',
    limit: Math.max(1, Math.min(R2_DELETE_BATCH, budget.left)),
    ...(cursor ? { cursor } : {}),
  });
  const projectIds = page.delimitedPrefixes.map((prefix) => prefix.slice(ROOT.length, -1));
  let removed = 0;
  let complete = true;
  if (projectIds.length > 0) {
    const rows = await db
      .select({
        id: projects.id,
        status: projects.status,
        active: projects.active_deployment_id,
      })
      .from(projects)
      .where(inArray(projects.id, projectIds));
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const projectId of projectIds) {
      const project = byId.get(projectId);
      if (project?.status === 'deleting') {
        continue;
      }
      // A project row that is gone left a write that landed after teardown.
      const result = project
        ? await sweepProject(r2, db, projectId, project.active, now, budget)
        : await deletePrefix(r2, `${ROOT}${projectId}/`, budget);
      removed += result.removed;
      if (!result.complete) {
        complete = false;
        break;
      }
    }
  }
  // Out of budget: list the same page again next time. Deleted prefixes no
  // longer appear in it, so the walk still moves on.
  if (!complete) {
    return removed;
  }
  if (page.truncated) {
    await kv.put(SWEEP_KEY, page.cursor);
  } else if (cursor) {
    await kv.delete(SWEEP_KEY);
  }
  return removed;
}

async function sweepProject(
  r2: R2Bucket,
  db: Db,
  projectId: string,
  activeId: string | null,
  now: number,
  budget: Budget,
): Promise<Progress> {
  const prefix = `${ROOT}${projectId}/`;
  const cutoff = new Date(now - FAILED_BUNDLE_GRACE_MS).toISOString();
  // Whether the deployment ended without going live and no release needs it.
  const ended = and(
    eq(deployments.retained, false),
    inArray(deployments.status, [...ENDED_STATUSES]),
    sql`${deployments.updated_at} < ${cutoff}::timestamptz`,
  );
  let removed = 0;
  let cursor: string | undefined;
  do {
    if (budget.left < 1) {
      return { removed, complete: false };
    }
    budget.left--;
    const listed = await r2.list({
      prefix,
      delimiter: '/',
      limit: R2_DELETE_BATCH,
      ...(cursor ? { cursor } : {}),
    });
    const ids = listed.delimitedPrefixes.map((delimited) => delimited.slice(prefix.length, -1));
    const rows =
      ids.length === 0
        ? []
        : await db
            .select({ id: deployments.id, ended: sql<boolean>`coalesce(${ended}, false)` })
            .from(deployments)
            .where(and(eq(deployments.project_id, projectId), inArray(deployments.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const deploymentId of ids) {
      const row = byId.get(deploymentId);
      // A deployment row exists before anything is written under its prefix,
      // so a prefix without one belongs to no deployment.
      if (row && (deploymentId === activeId || !row.ended)) {
        continue;
      }
      if (row) {
        // Clear the flag first: a delete whose response is lost leaves the
        // prefix for the next pass to find, but nothing would find a flag
        // left set on a prefix that is gone. Nothing reads an ended
        // deployment's bundle, so its asset copies need no protection.
        await db
          .update(deployments)
          .set({ bundle_stored: false })
          .where(
            and(eq(deployments.id, deploymentId), eq(deployments.project_id, projectId), ended),
          );
      }
      const result = await deletePrefix(r2, `${prefix}${deploymentId}/`, budget);
      removed += result.removed;
      if (!result.complete) {
        return { removed, complete: false };
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return { removed, complete: true };
}

/** Delete a prefix one page at a time: a list and a delete per page. */
async function deletePrefix(r2: R2Bucket, prefix: string, budget: Budget): Promise<Progress> {
  let removed = 0;
  for (;;) {
    if (budget.left < 2) {
      return { removed, complete: false };
    }
    budget.left -= 2;
    // Deleted keys leave the listing, so each page starts from the front.
    const listed = await r2.list({ prefix, limit: R2_DELETE_BATCH });
    if (listed.objects.length > 0) {
      await r2.delete(listed.objects.map((object) => object.key));
      removed += listed.objects.length;
    }
    if (!listed.truncated) {
      return { removed, complete: true };
    }
  }
}
