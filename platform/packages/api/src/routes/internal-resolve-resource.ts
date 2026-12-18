import { FLAGS_BINDING } from '@void/deploy-core';
import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { getResourceByBinding } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';

const app = new Hono<ApiEnv>();

/**
 * Internal resource resolution endpoint — called by the proxy via service binding.
 * Authenticated by the proxy's own credential (see requireProxyInternalAuth), no JWT/userId.
 *
 * POST /internal/resolve-resource/:projectId
 * Body: { "type": "d1" | "kv" | "r2" | "queue", "binding": "DB" }
 * Flagship uses { "type": "flagship", "binding": "FLAGS" }.
 * Returns { "cf_id": "..." }, 204 for a missing Flagship app, or 404 for other missing bindings.
 */
app.post('/:projectId', async (context) => {
  const projectId = context.req.param('projectId');

  const denied = await requireProxyInternalAuth(context, 'resolve-resource', projectId);
  if (denied) {
    return denied;
  }

  const { type, binding } = await context.req.json<{
    type: 'd1' | 'kv' | 'r2' | 'queue' | 'flagship';
    binding: string;
  }>();
  if (!type || !binding) {
    return apiError(context, 400, 'invalid_request', 'Send a resource type and binding name.');
  }

  if (type === 'flagship' && binding !== FLAGS_BINDING) {
    return apiError(
      context,
      400,
      'flags_binding_required',
      `Feature flags require the ${FLAGS_BINDING} binding.`,
    );
  }
  const resource = await getResourceByBinding(context.get('db'), projectId, type, binding);
  if (!resource) {
    if (type === 'flagship') {
      return context.body(null, 204);
    }
    return apiError(context, 404, 'binding_not_found', `Unknown binding "${binding}".`);
  }

  return context.json({ cf_id: resource.cf_id });
});

export default app;
