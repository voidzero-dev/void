import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { getProject } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isProjectId } from '../id.ts';
import { checkTenantProxyToken } from '../internal-proxy-auth.ts';
import { runRevalidate } from '../revalidate-core.ts';

const app = new Hono<ApiEnv>();

/**
 * Internal revalidation endpoint — called by the proxy via service binding.
 * Authenticated by the tenant project token the proxy forwards in the
 * X-Void-Internal header (no JWT/userId).
 */
app.post('/:id', async (context) => {
  const projectId = context.req.param('id');

  const token = context.req.header('x-void-internal');
  if (!token) {
    return apiError(
      context,
      401,
      'internal_auth_required',
      'Send the project token in the X-Void-Internal header.',
    );
  }
  if (!isProjectId(projectId)) {
    return apiError(
      context,
      403,
      'invalid_internal_auth',
      'The project token is not valid for this project.',
    );
  }
  const tokenCheck = await checkTenantProxyToken(context.get('db'), context.env, projectId, token);
  if (tokenCheck === 'unavailable') {
    return apiError(
      context,
      503,
      'project_token_state_unavailable',
      'The project token state could not be read. Retry shortly.',
    );
  }
  if (tokenCheck === 'invalid') {
    return apiError(
      context,
      403,
      'invalid_internal_auth',
      'The project token is not valid for this project.',
    );
  }

  const project = await getProject(context.get('db'), projectId);
  if (!project) {
    return apiError(context, 404, 'project_not_found', 'Project not found.');
  }

  const body = await context.req.json<{ paths?: Array<string>; all?: boolean }>();
  return runRevalidate(context, projectId, project, body);
});

export default app;
