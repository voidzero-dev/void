import { Hono } from 'hono';
import { readPublishedAiLogging } from '../ai-logging.ts';
import { apiError } from '../api-error.ts';
import type { ApiEnv } from '../env.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';

/**
 * Kept for 1.8.x proxies, which ask the API on every AI call and parse exactly
 * `{ mode }`. It answers from the published ROUTING key, the same value newer
 * proxies read themselves, so it needs no database and no uncached-database flag.
 * Remove it only once no supported upgrade source or hosted rollback target is 1.8.x.
 */
const app = new Hono<ApiEnv>();
app.get('/:projectId', async (context) => {
  const projectId = context.req.param('projectId');
  const denied = await requireProxyInternalAuth(context, 'ai-logging', projectId);
  if (denied) {
    return denied;
  }
  context.header('Cache-Control', 'no-store');
  let mode;
  try {
    mode = await readPublishedAiLogging(context.env.ROUTING, projectId);
  } catch (error) {
    console.error('[ai-logging] logging setting unavailable', {
      projectId,
      reason: 'kv_error',
      error: error instanceof Error ? error.name : 'unknown',
    });
    return apiError(
      context,
      503,
      'ai_logging_policy_unavailable',
      'The AI logging setting could not be read. Retry shortly.',
    );
  }
  if (mode === undefined) {
    console.error('[ai-logging] logging setting unavailable', {
      projectId,
      reason: 'invalid_value',
    });
    return apiError(
      context,
      503,
      'ai_logging_policy_invalid',
      'The published AI logging setting is invalid.',
    );
  }
  return context.json({ mode });
});
export default app;
