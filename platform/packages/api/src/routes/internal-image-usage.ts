import { Hono } from 'hono';
import { getProject, getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isImageFingerprint } from '../image-usage.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';
import { resolvePlanLimits } from '../plans.ts';

const app = new Hono<ApiEnv>();

/**
 * Unique image transformations, called by the proxy's Images entrypoint
 * around each transformation of a project, with `{ fingerprint }`:
 *
 * - `POST /internal/image-usage/:projectId/check` → `ImageUsageCheck`, before transforming
 * - `POST /internal/image-usage/:projectId/commit` → `{ counted }`, after a new one succeeded
 *
 * Both count in the account that owns the project when the call arrives.
 * Authenticated by the proxy's own credential (see requireProxyInternalAuth).
 */
app.post('/:projectId/:action{check|commit}', async (context) => {
  const projectId = context.req.param('projectId');
  const action = context.req.param('action');
  const denied = await requireProxyInternalAuth(context, 'image-usage', projectId);
  if (denied) {
    return denied;
  }
  const body = await context.req.json<{ fingerprint?: unknown }>().catch(() => null);
  const fingerprint = body?.fingerprint;
  if (!isImageFingerprint(fingerprint)) {
    return context.json({ error: 'fingerprint required' }, 400);
  }
  const db = context.get('db');
  const project = await getProject(db, projectId);
  if (!project || project.status === 'deleting') {
    return context.json({ error: 'project not found' }, 404);
  }
  const owner = await getUser(db, project.user_id);
  if (!owner) {
    return context.json({ error: 'project owner not found' }, 404);
  }
  const payload =
    action === 'check'
      ? {
          fingerprint,
          limit: (await resolvePlanLimits(db, owner.plan)).imageTransformationsPerMonth,
        }
      : { fingerprint, projectId };
  const counters = context.env.USAGE_COUNTER;
  const response = await counters.get(counters.idFromName(owner.id)).fetch(
    new Request(`https://do/images/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
  if (!response.ok) {
    return context.json({ error: 'image usage unavailable' }, 503);
  }
  return context.json(await response.json<Record<string, unknown>>());
});

export default app;
