import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  projectAccessErrorResponse,
} from '../project-access.ts';
import { userActor } from '../project-audit.ts';
import { ProjectOperationInProgressError, teardownProject } from '../provisioning/cleanup.ts';

/** Some `ProjectOperationInProgressError` text is a lowercase phrase; answer with a sentence. */
function operationInProgressMessage(text: string): string {
  const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  return sentence.endsWith('.') ? sentence : `${sentence}. Retry when it finishes.`;
}

const app = new Hono<ApiEnv>();

app.delete('/:id', projectAccess('delete'), async (context) => {
  const access = context.get('projectAccess');
  const { project } = access;
  const projectId = project.id;

  // `teardownProject` handles the FOR UPDATE lock, status='deleting' flip,
  // bulk deployment cancellation, critical CF cleanup (container apps from
  // `resources` rows + per-deploy container orphan recovery by deterministic
  // name — fatal on failure), durable retries for failed external cleanup,
  // and the DB cascade. A failed reusable-name cleanup keeps the project row
  // reserved and surfaces a 5xx so the delete can be retried safely.
  let warnings: ReadonlyArray<string>;
  try {
    ({ warnings } = await teardownProject(context, projectId, project, {
      actor: userActor(context.get('user').id, access.role),
    }));
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
      return projectAccessErrorResponse(context, error);
    }
    if (error instanceof ProjectOperationInProgressError) {
      return apiError(
        context,
        409,
        'project_operation_in_progress',
        operationInProgressMessage(error.message),
      );
    }
    throw error;
  }

  return context.json({
    ok: true,
    id: projectId,
    slug: project.slug,
    ...(warnings.length > 0 && { warnings }),
  });
});

export default app;
