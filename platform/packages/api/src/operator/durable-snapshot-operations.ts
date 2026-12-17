import { PLATFORM_API_SUBREQUEST_LIMIT } from '@void/platform';
import { and, asc, eq, gt, gte } from 'drizzle-orm';
import { R2_CALLS_AWAITING_HEADERS, R2CallBudget, R2CallBudgetExhausted } from '../concurrency.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { InvocationBudget } from '../invocation-budget.ts';
import {
  copyDurableSnapshotModules,
  planDurableSnapshotMaterialize,
} from '../provisioning/durable-objects.ts';
import { deployments } from '../schema.ts';
import { WorkerModuleIntegrityError } from '../worker-upload.ts';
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
const MATERIALIZE_BUDGET_MS = 240_000;

/**
 * Copy the modules of every stored Durable Object release back under its own
 * prefix, so a platform rolled back to a release without the module store can
 * still restore it (design doc 0097). Each call stops starting work after
 * `budgetMs`: pass `nextCursor` back until `complete`. The cursor names the
 * first release the next call reads, which may be one this call only partly
 * copied or that failed for a reason that may pass. A release that fails an
 * integrity check is reported and passed over. A dry run reports what each
 * release lacks.
 */
export async function materializeDurableSnapshots(
  db: Db,
  env: ApiEnv['Bindings'],
  {
    dryRun = false,
    cursor,
    budgetMs = MATERIALIZE_BUDGET_MS,
    subrequestLimit = PLATFORM_API_SUBREQUEST_LIMIT,
  }: { dryRun?: boolean; cursor?: string; budgetMs?: number; subrequestLimit?: number } = {},
) {
  // Count R2 calls so a call stops before Cloudflare refuses a subrequest.
  const budget = new InvocationBudget(budgetMs, { r2: new R2CallBudget(subrequestLimit) });
  const counted = { ...env, STATIC_ASSETS_R2: budget.r2.bucket(env.STATIC_ASSETS_R2) };
  const releases: Array<Release> = [];
  // The first release this call did not finish, if any.
  let resumeAt: string | undefined;
  let after: string | undefined;
  for (;;) {
    // Plan as many releases at once as can wait on R2 together: a plan makes
    // one R2 call at a time, and an invocation has six connections.
    const batch = await db
      .select({ id: deployments.id, projectId: deployments.project_id })
      .from(deployments)
      .where(
        and(
          eq(deployments.bundle_stored, true),
          after !== undefined
            ? gt(deployments.id, after)
            : cursor
              ? gte(deployments.id, cursor)
              : undefined,
        ),
      )
      .orderBy(asc(deployments.id))
      .limit(R2_CALLS_AWAITING_HEADERS);
    if (batch.length === 0) {
      break;
    }
    if (releases.length > 0 && budget.signal.aborted) {
      resumeAt = batch[0].id;
      break;
    }
    const plans = await Promise.all(
      batch.map((release) =>
        planDurableSnapshotMaterialize(counted, release.projectId, release.id).then(
          (plan) => ({ release, plan }),
          (error: unknown) => ({ release, error }),
        ),
      ),
    );
    // Stop at the first release the budget could not read; the next call
    // starts there. If it is the call's first, it is reported instead.
    let exhausted = plans.findIndex(
      (entry) => 'error' in entry && entry.error instanceof R2CallBudgetExhausted,
    );
    if (exhausted === 0 && releases.length === 0) {
      exhausted = -1;
    }
    const planned = exhausted === -1 ? plans : plans.slice(0, exhausted);
    const copies = planned.flatMap((entry) => ('plan' in entry ? entry.plan.pending : []));
    const result = dryRun
      ? undefined
      : await copyDurableSnapshotModules(counted.STATIC_ASSETS_R2, copies, budget);
    for (const entry of planned) {
      const { release } = entry;
      if ('error' in entry || result?.errors.has(release.id)) {
        const error = 'error' in entry ? entry.error : result?.errors.get(release.id);
        releases.push({
          deployment: release.id,
          project: release.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        // A release that fails an integrity check, in its plan or a copy,
        // lacks its snapshot or a source, or a copy met other bytes: it stays
        // that way, so the cursor moves past it. Any other failure, such as an
        // R2 read, listing or write that failed after its retries, may pass,
        // and the next call starts here.
        if (!(error instanceof WorkerModuleIntegrityError)) {
          resumeAt ??= release.id;
        }
        continue;
      }
      const done = entry.plan.pending.filter((copy) => result?.copied.has(copy)).length;
      releases.push({
        deployment: release.id,
        project: release.projectId,
        modules: entry.plan.modules,
        missing: entry.plan.pending.length,
        copied: done,
      });
      if (resumeAt === undefined && !dryRun && done < entry.plan.pending.length) {
        resumeAt = release.id;
      }
    }
    resumeAt ??= exhausted === -1 ? undefined : plans[exhausted].release.id;
    if (resumeAt !== undefined) {
      break;
    }
    after = batch.at(-1)?.id;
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
    : { ...result, ok: result.failed === 0 };
}

type Release = {
  deployment: string;
  project: string;
  modules?: number;
  missing?: number;
  copied?: number;
  error?: string;
};
