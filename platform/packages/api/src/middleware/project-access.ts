import { createMiddleware } from 'hono/factory';
import type { ApiEnv } from '../env.ts';
import { requireProjectRouteCapability } from '../routes/project-access.ts';
import type { ProjectCapability } from '../types.ts';

/**
 * Requires `capability` on the project named by the route's `:id`, or on a credential's own
 * project, which a secrets token can also name by its slug, and sets
 * `projectAccess`. A missing project answers `404 project_not_found`; a caller
 * without the capability answers `403 forbidden` before the handler runs.
 * Handlers that change state under a project row lock check again inside it
 * with `requireProjectRouteCapability`.
 */
export function projectAccess(capability: ProjectCapability) {
  return createMiddleware<ApiEnv, '/:id'>(async (context, next) => {
    const access = await requireProjectRouteCapability(
      context,
      context.get('credential')?.project_id ?? context.req.param('id'),
      capability,
    );
    if (access instanceof Response) {
      return access;
    }
    context.set('projectAccess', access);
    await next();
  });
}
