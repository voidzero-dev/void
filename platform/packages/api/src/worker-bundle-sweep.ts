import { mapPool } from '@void/deploy-core/async';
/**
 * Remove the `worker-bundles/{projectId}/{deploymentId}/` prefixes no release
 * needs. Retention evicts the bundles of retained deployments and teardown
 * removes a whole project, but a deployment that fails or is canceled is never
 * retained, and eviction only logs a bundle delete that fails: their release
 * snapshots, `modules.json` and Durable Object assets stayed until the project
 * was deleted, and `bundle_stored` kept their assets from asset GC.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { AI_LOGGING_SWEEP_KV_BUDGET } from './ai-logging-sweep.ts';
import { R2_DELETE_BATCH } from './assets.ts';
import { R2_CALLS_AWAITING_HEADERS } from './concurrency.ts';
import { TERMINAL_DEPLOYMENT_STATUSES } from './db.ts';
import type { Db } from './db.ts';
import { DEPLOYMENT_EXECUTION_LEASE_MS } from './deployment-execution.ts';
import { deployments, projects } from './schema.ts';
import { USAGE_ROLLOVER_SUBREQUEST_BUDGET } from './usage-rollover.ts';
import { WORKER_MODULE_PROTECTION_MS } from './worker-modules.ts';

const ROOT = 'worker-bundles/';
// v2 checkpoints can name a bundle to resume after; older releases read v1 and
// would pass that to R2 as a cursor, so a platform rollback must not see them.
const SWEEP_KEY = 'worker-bundle-sweep:v2';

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
 * How long after a deployment ends its bundle is left alone. Only the
 * deployment's own run writes under the prefix (its release snapshot, module
 * index and packs), and those writes end with its invocation; the snapshot
 * also aborts its writes after `DURABLE_SNAPSHOT_BUDGET_MS`. Recovery treats a run as gone once its execution lease expires,
 * so no run writes after this. A write that lands later anyway is removed by
 * the next pass, since the deployment stays ended.
 */
export const FAILED_BUNDLE_GRACE_MS = DEPLOYMENT_EXECUTION_LEASE_MS;

/**
 * The calls a sweep has left. `take` checks and spends in one synchronous
 * step, so concurrent tasks cannot spend past it between their awaits.
 */
class Budget {
  constructor(private left: number) {}

  take(calls: number, reserve = 0): boolean {
    if (this.left < calls + reserve) {
      return false;
    }
    this.left -= calls;
    return true;
  }
}

/**
 * A prefix to delete; `deploymentId` names a deployment row to update first.
 * `keepNewerThan` keeps a page that holds an object uploaded at or after that time.
 * `listed` is the name the project listing gave it, under the project prefix.
 */
type Target = Readonly<{
  prefix: string;
  deploymentId?: string;
  keepNewerThan?: number;
  listed?: string;
}>;
type Plan = {
  targets: Array<Target>;
  complete: boolean;
  /** Where the project listing stopped when the budget ran out. */
  nextCursor?: string;
  /** The first target, in listing order, whose delete did not finish. */
  unfinished?: number;
  /** That target's listed name: the next run lists from it. */
  resumeAt?: string;
};

/**
 * Where a partial sweep of a project resumes: `project\ncursor` when its
 * listing stopped, `project\n\nname` at the listed name whose delete did not
 * finish. A cursor would restart at the page that named it, so the targets
 * before it on that page, young prefixes kept, would be listed again.
 */
type Resume = Readonly<{ cursor?: string; from?: string }>;

function parseResume(rest: string): Resume {
  const separator = rest.indexOf('\n');
  if (separator < 0) {
    return rest ? { cursor: rest } : {};
  }
  const from = rest.slice(separator + 1);
  return from ? { from } : {};
}

/**
 * Walk project prefixes and delete the bundles of deployments that no longer
 * serve: failed, canceled or evicted, not retained or active, and ended more than
 * `FAILED_BUNDLE_GRACE_MS` ago; bundles whose project row is gone go too, and
 * bundles without a deployment row once nothing in them is newer than
 * `WORKER_MODULE_PROTECTION_MS`. Each R2 or KV call spends one unit of
 * `BUNDLE_SWEEP_SUBREQUEST_BUDGET`; what does not fit waits for the next
 * hourly run. Returns the number of objects deleted.
 *
 * Projects go in groups of `R2_CALLS_AWAITING_HEADERS`, the requests one invocation can
 * have waiting at once: the group's listings, then its deletes, run that many
 * at a time. The KV key records the last finished project, or a project and
 * where to resume in it when the sweep stops partway through (`Resume`).
 */
export async function sweepEndedDeploymentBundles(
  r2: R2Bucket,
  kv: Pick<KVNamespace, 'get' | 'put' | 'delete'>,
  db: Db,
  now = Date.now(),
): Promise<number> {
  // The resume point read, the project listing and the closing write.
  const budget = new Budget(BUNDLE_SWEEP_SUBREQUEST_BUDGET - 3);
  const after = (await kv.get(SWEEP_KEY)) ?? '';
  // A completed project is stored by ID. A partial one also carries an opaque R2 cursor.
  const separator = after.indexOf('\n');
  const lastProject = separator < 0 ? after : after.slice(0, separator);
  const partial = separator >= 0;
  const resume = partial ? parseResume(after.slice(separator + 1)) : {};
  const page = await r2.list({
    prefix: ROOT,
    delimiter: '/',
    // Each project listed costs at least one more call.
    limit: Math.min(R2_DELETE_BATCH, BUNDLE_SWEEP_SUBREQUEST_BUDGET),
    // '0' follows '/' in byte order: this skips every key of that project and
    // no other project.
    ...(lastProject ? { startAfter: `${ROOT}${lastProject}${partial ? '' : '0'}` } : {}),
  });
  const projectIds = page.delimitedPrefixes.map((prefix) => prefix.slice(ROOT.length, -1));
  const rows =
    projectIds.length === 0
      ? []
      : await db
          .select({
            id: projects.id,
            status: projects.status,
            active: projects.active_deployment_id,
          })
          .from(projects)
          .where(inArray(projects.id, projectIds));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ended = endedDeployment(now);
  let removed = 0;
  let finished: string | null = null;
  let stopped = false;
  for (let start = 0; start < projectIds.length && !stopped; start += R2_CALLS_AWAITING_HEADERS) {
    const group = projectIds.slice(start, start + R2_CALLS_AWAITING_HEADERS);
    const plans: Array<Plan> = Array.from({ length: group.length });
    await mapPool(
      group,
      async (projectId, index) => {
        const project = byId.get(projectId);
        plans[index] =
          project?.status === 'deleting'
            ? { targets: [], complete: true }
            : project
              ? await planProject(
                  r2,
                  db,
                  projectId,
                  project.active,
                  ended,
                  budget,
                  now - WORKER_MODULE_PROTECTION_MS,
                  projectId === lastProject ? resume : {},
                )
              : // A project row that is gone left a write that landed after teardown.
                { targets: [{ prefix: `${ROOT}${projectId}/` }], complete: true };
      },
      { concurrency: R2_CALLS_AWAITING_HEADERS },
    );
    const work = plans.flatMap((plan, index) =>
      plan.targets.map((target, order) => ({ target, index, order })),
    );
    await mapPool(
      work,
      async ({ target, index, order }) => {
        if (target.deploymentId) {
          // Clear the flag first: a delete whose response is lost leaves the
          // prefix for the next pass to find, but nothing would find a flag
          // left set on a prefix that is gone. Nothing reads an ended
          // deployment's bundle, so its asset copies need no protection.
          await db
            .update(deployments)
            .set({ bundle_stored: false })
            .where(and(eq(deployments.id, target.deploymentId), ended));
        }
        const result = await deletePrefix(r2, target, budget);
        removed += result.removed;
        // Resume at the first target left undeleted. A target before it that
        // finished, including a young prefix that was kept, is not listed again.
        const plan = plans[index];
        if (!result.complete && (plan.unfinished === undefined || order < plan.unfinished)) {
          plan.complete = false;
          plan.unfinished = order;
          plan.resumeAt = target.listed;
          // A whole project prefix resumes at its start.
          plan.nextCursor = undefined;
        }
      },
      { concurrency: R2_CALLS_AWAITING_HEADERS },
    );
    for (const [index, plan] of plans.entries()) {
      if (!plan.complete) {
        finished =
          plan.resumeAt === undefined
            ? `${group[index]}\n${plan.nextCursor ?? ''}`
            : `${group[index]}\n\n${plan.resumeAt}`;
        stopped = true;
        break;
      }
      finished = group[index];
    }
  }
  if (!stopped && !page.truncated) {
    // The walk reached the end: start again from the first project next time.
    if (after) {
      await kv.delete(SWEEP_KEY);
    }
  } else if (finished !== null) {
    await kv.put(SWEEP_KEY, finished);
  }
  return removed;
}

/** Whether a deployment failed, was canceled or was evicted, long enough ago to sweep. */
function endedDeployment(now: number) {
  const cutoff = new Date(now - FAILED_BUNDLE_GRACE_MS).toISOString();
  return and(
    eq(deployments.retained, false),
    // An evicted deployment is live and unretained. A serving one never is: its
    // cutover makes it live, active and retained in one transaction.
    inArray(deployments.status, TERMINAL_DEPLOYMENT_STATUSES),
    sql`${deployments.updated_at} < ${cutoff}::timestamptz`,
  );
}

/** List a project's deployment prefixes and pick the ones to delete. */
async function planProject(
  r2: R2Bucket,
  db: Db,
  projectId: string,
  activeId: string | null,
  ended: ReturnType<typeof endedDeployment>,
  budget: Budget,
  keepNewerThan: number,
  resume: Resume,
): Promise<Plan> {
  const prefix = `${ROOT}${projectId}/`;
  const targets: Array<Target> = [];
  let cursor = resume.cursor;
  // Every key of `from` and of each later name sorts after the bare name
  // `from`, so the listing starts there and skips nothing still to do.
  let startAfter = resume.from === undefined ? undefined : `${prefix}${resume.from}`;
  do {
    if (!budget.take(1, 2 * Math.max(R2_CALLS_AWAITING_HEADERS, targets.length))) {
      if (startAfter !== undefined) {
        // Nothing was listed: resume where this run would have started.
        return { targets, complete: false, resumeAt: resume.from };
      }
      return { targets, complete: false, nextCursor: cursor };
    }
    const listed = await r2.list({
      prefix,
      delimiter: '/',
      limit: R2_DELETE_BATCH,
      ...(cursor ? { cursor } : startAfter ? { startAfter } : {}),
    });
    startAfter = undefined;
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
      // Admission writes `modules.json` before its deployment row commits, so
      // a prefix without a row may belong to a deployment not visible yet.
      if (!row) {
        targets.push({
          prefix: `${prefix}${deploymentId}/`,
          keepNewerThan,
          listed: deploymentId,
        });
      } else if (deploymentId !== activeId && row.ended) {
        targets.push({ prefix: `${prefix}${deploymentId}/`, deploymentId, listed: deploymentId });
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return { targets, complete: true };
}

/**
 * Delete a prefix one page at a time: a list and a delete per page, in order,
 * since deleted keys leave the listing and each page starts from the front.
 * A page with an object newer than `target.keepNewerThan` stops the delete; the next
 * pass finds the prefix again, so this counts as done.
 */
async function deletePrefix(
  r2: R2Bucket,
  target: Target,
  budget: Budget,
): Promise<{ removed: number; complete: boolean }> {
  let removed = 0;
  for (;;) {
    if (!budget.take(2)) {
      return { removed, complete: false };
    }
    const listed = await r2.list({ prefix: target.prefix, limit: R2_DELETE_BATCH });
    const keepNewerThan = target.keepNewerThan;
    if (
      keepNewerThan !== undefined &&
      listed.objects.some((object) => object.uploaded.getTime() >= keepNewerThan)
    ) {
      return { removed, complete: true };
    }
    if (listed.objects.length > 0) {
      await r2.delete(listed.objects.map((object) => object.key));
      removed += listed.objects.length;
    }
    if (!listed.truncated) {
      return { removed, complete: true };
    }
  }
}
