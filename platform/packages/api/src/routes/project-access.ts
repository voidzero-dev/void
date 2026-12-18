import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  projectAccessErrorResponse,
  requireProjectCapability,
} from '../project-access.ts';
import type { ProjectAccess } from '../project-access.ts';
import type { ProjectCapability } from '../types.ts';

export async function requireProjectRouteCapability(
  context: Context<ApiEnv>,
  projectId: string,
  capability: ProjectCapability,
  db: Db = context.get('db'),
): Promise<ProjectAccess | Response> {
  try {
    return await requireProjectCapability(db, projectId, context.get('user').id, capability);
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
      return projectAccessErrorResponse(context, error);
    }
    throw error;
  }
}

/**
 * The refusal for a project that is being deleted: 409 while deletion may still be waiting on
 * an operation, 410 where the project is already as good as gone. `guidance` adds the next
 * step where installed CLIs used to print one.
 */
export function projectDeleting(context: Context, status: 409 | 410, guidance?: string) {
  return apiError(
    context,
    status,
    'project_deleting',
    guidance ? `This project is being deleted. ${guidance}` : 'This project is being deleted.',
  );
}
