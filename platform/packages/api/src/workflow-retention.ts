import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from './db.ts';
import { workflowRuns } from './schema.ts';
import type { Deployment } from './types.ts';

/** Called under the project lock, shared with the first execution of each Workflow. */
export async function pinnedWorkflowDeployments(
  db: Db,
  projectId: string,
  candidates: ReadonlyArray<Pick<Deployment, 'id' | 'manifest'>>,
) {
  const workflowDeployments = candidates.flatMap((candidate) =>
    candidate.manifest?.includes('"workflows"') ? [candidate.id] : [],
  );
  if (workflowDeployments.length === 0) {
    return new Set<string>();
  }
  const pinned = await db
    .selectDistinct({ deployment: workflowRuns.deployment_id })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.project_id, projectId),
        inArray(workflowRuns.deployment_id, workflowDeployments),
      ),
    );
  return new Set(pinned.map((row) => row.deployment));
}
