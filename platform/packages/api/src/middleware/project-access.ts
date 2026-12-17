import { createMiddleware } from 'hono/factory';
import type { ApiEnv } from '../env.ts';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  projectAccessErrorResponse,
  requireProjectCapability,
} from '../project-access.ts';
import type { ProjectAccess } from '../project-access.ts';
import type { ProjectCapability } from '../types.ts';

/**
 * Requires `capability` on the project named by the route's `:id` and sets
 * `projectAccess`. A missing project answers `404 project_not_found`; a caller
 * without the capability answers `403 forbidden` before the handler runs.
 * Handlers that change state under a project row lock check again inside it
 * with `requireProjectRouteCapability`.
 */
export function projectAccess(capability: ProjectCapability) {
  return createMiddleware<ApiEnv, '/:id'>(async (context, next) => {
    let access: ProjectAccess;
    try {
      access = await requireProjectCapability(
        context.get('db'),
        context.req.param('id'),
        context.get('user').id,
        capability,
      );
    } catch (error) {
      if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
        return projectAccessErrorResponse(context, error);
      }
      throw error;
    }
    context.set('projectAccess', access);
    await next();
  });
}
