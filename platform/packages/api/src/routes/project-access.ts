import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import { recheckCredential } from '../auth/bearer.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { bearerRefused } from '../middleware/auth.ts';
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
 * Lock the request's project until the transaction ends, and check again that the caller may change
 * it. While the request waited, its project token may have been revoked or renewed, or the project
 * may have another owner.
 */
export async function lockProjectForChange(
  context: Context<ApiEnv>,
  capability: ProjectCapability,
  tx: Db,
): Promise<ProjectAccess | Response> {
  const projectId = context.get('projectAccess').project.id;
  await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
  const credential = context.get('credential');
  if (credential) {
    const authentication = await recheckCredential(
      tx,
      credential.id,
      context.get('companyIdentity'),
    );
    if ('refusal' in authentication) {
      return bearerRefused(context, authentication.refusal);
    }
  }
  return requireProjectRouteCapability(context, projectId, capability, tx);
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
