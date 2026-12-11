/**
 * Remove the `worker-bundles/{projectId}/{deploymentId}/` prefixes no release
 * needs. Retention evicts the bundles of retained deployments and teardown
 * removes a whole project, but a deployment that fails or is canceled is never
 * retained: its partial release snapshot, `modules.json` and Durable Object
 * assets stayed until the project was deleted.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { paginatedR2Delete } from './assets.ts';
import type { Db } from './db.ts';
import { deployments, projects } from './schema.ts';

const ROOT = 'worker-bundles/';
const SWEEP_KEY = 'worker-bundle-sweep:v1';
/** Project prefixes one call lists. */
const PROJECTS_PER_CALL = 20;
/** Deployment bundles one call deletes before it stops and resumes later. */
const BUNDLES_PER_CALL = 10;
const IDS_PER_QUERY = 500;

/**
 * A failed deployment's run, or a stale request still writing for it, may
 * keep writing under its prefix for a while after the status changes. Every
 * deployment run ends well within this window.
 */
export const FAILED_BUNDLE_GRACE_MS = 60 * 60 * 1000;

const ENDED_STATUSES = ['failed', 'canceled'] as const;

/**
 * Walk one page of project prefixes per call and delete the bundles of
 * deployments that ended without going live, are not retained or active, and
 * ended more than `FAILED_BUNDLE_GRACE_MS` ago; bundles whose deployment or
 * project row is gone go too. Returns the number of objects deleted.
 */
export async function sweepEndedDeploymentBundles(
  r2: R2Bucket,
  kv: Pick<KVNamespace, 'get' | 'put' | 'delete'>,
  db: Db,
  now = Date.now(),
): Promise<number> {
  const cursor = await kv.get(SWEEP_KEY);
  const page = await r2.list({
    prefix: ROOT,
    delimiter: '/',
    limit: PROJECTS_PER_CALL,
    ...(cursor ? { cursor } : {}),
  });
  const projectIds = page.delimitedPrefixes.map((prefix) => prefix.slice(ROOT.length, -1));
  const budget = { bundles: BUNDLES_PER_CALL };
  let removed = 0;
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
      if (budget.bundles <= 0) {
        break;
      }
      const project = byId.get(projectId);
      if (!project) {
        // A write that landed after teardown removed the project.
        removed += await paginatedR2Delete(r2, `${ROOT}${projectId}/`);
        budget.bundles--;
        continue;
      }
      if (project.status === 'deleting') {
        continue;
      }
      removed += await sweepProject(r2, db, projectId, project.active, now, budget);
    }
  }
  // Out of budget: list the same page again next time. Deleted prefixes no
  // longer appear in it, so the walk still moves on.
  if (budget.bundles <= 0) {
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
  budget: { bundles: number },
): Promise<number> {
  const prefix = `${ROOT}${projectId}/`;
  const deploymentIds: Array<string> = [];
  let cursor: string | undefined;
  do {
    const listed = await r2.list({ prefix, delimiter: '/', ...(cursor ? { cursor } : {}) });
    for (const delimited of listed.delimitedPrefixes) {
      deploymentIds.push(delimited.slice(prefix.length, -1));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);

  const cutoff = new Date(now - FAILED_BUNDLE_GRACE_MS).toISOString();
  // Whether the deployment ended without going live and no release needs it.
  const ended = and(
    eq(deployments.retained, false),
    inArray(deployments.status, [...ENDED_STATUSES]),
    sql`${deployments.updated_at} < ${cutoff}::timestamptz`,
  );
  let removed = 0;
  for (let index = 0; index < deploymentIds.length && budget.bundles > 0; index += IDS_PER_QUERY) {
    const ids = deploymentIds.slice(index, index + IDS_PER_QUERY);
    const rows = await db
      .select({
        id: deployments.id,
        ended: sql<boolean>`coalesce(${ended}, false)`,
      })
      .from(deployments)
      .where(and(eq(deployments.project_id, projectId), inArray(deployments.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const deploymentId of ids) {
      if (budget.bundles <= 0) {
        break;
      }
      const row = byId.get(deploymentId);
      // A deployment row exists before anything is written under its prefix,
      // so a prefix without one belongs to no deployment.
      if (row && (deploymentId === activeId || !row.ended)) {
        continue;
      }
      removed += await paginatedR2Delete(r2, `${prefix}${deploymentId}/`);
      budget.bundles--;
      if (row) {
        // As retention eviction does: the asset GC fence keeps protecting a
        // stored bundle's migrated asset copies until the bundle is gone.
        await db
          .update(deployments)
          .set({ bundle_stored: false })
          .where(
            and(eq(deployments.id, deploymentId), eq(deployments.project_id, projectId), ended),
          );
      }
    }
  }
  return removed;
}
