import { Hono } from 'hono';
import { getProject, getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isImageFingerprint, isImageUsageMonthValue } from '../image-usage.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';
import { resolvePlanLimits } from '../plans.ts';

const app = new Hono<ApiEnv>();

type ImageUsageBody = {
  fingerprint?: unknown;
  reservationId?: unknown;
  /** The month and account a reservation was made in; commit and release settle there. */
  month?: unknown;
  userId?: unknown;
};

function validReservationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);
}

/**
 * Unique image transformations, called by the proxy's Images entrypoint
 * around each transformation of a project:
 *
 * - `POST /internal/image-usage/:projectId/reserve` → `{ status, month, userId, retryAt? }`
 * - `POST /internal/image-usage/:projectId/commit` and `/release` with the
 *   reservation's `month` and `userId`, so a transfer or a new month between
 *   the two calls still settles the reservation in its own account and month.
 *
 * Authenticated by the proxy's own credential (see requireProxyInternalAuth).
 */
app.post('/:projectId/:action', async (context) => {
  const projectId = context.req.param('projectId');
  const action = context.req.param('action');
  const denied = await requireProxyInternalAuth(context, 'image-usage', projectId);
  if (denied) {
    return denied;
  }
  const body = await context.req.json<ImageUsageBody>().catch(() => null);
  if (!body || !isImageFingerprint(body.fingerprint) || !validReservationId(body.reservationId)) {
    return context.json({ error: 'fingerprint and reservationId required' }, 400);
  }
  const { fingerprint, reservationId } = body;
  const counter = (userId: string, path: string, payload: Record<string, unknown>) =>
    context.env.USAGE_COUNTER.get(context.env.USAGE_COUNTER.idFromName(userId)).fetch(
      new Request(`https://do/images/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fingerprint, reservationId, ...payload }),
      }),
    );

  if (action === 'reserve') {
    const db = context.get('db');
    const project = await getProject(db, projectId);
    if (!project || project.status === 'deleting') {
      return context.json({ error: 'project not found' }, 404);
    }
    const owner = await getUser(db, project.user_id);
    if (!owner) {
      return context.json({ error: 'project owner not found' }, 404);
    }
    const limit = (await resolvePlanLimits(db, owner.plan)).imageTransformationsPerMonth;
    const response = await counter(owner.id, 'reserve', { limit });
    if (!response.ok) {
      return context.json({ error: 'image usage unavailable' }, 503);
    }
    return context.json({ ...(await response.json<Record<string, unknown>>()), userId: owner.id });
  }

  if (
    (action !== 'commit' && action !== 'release') ||
    !isImageUsageMonthValue(body.month) ||
    typeof body.userId !== 'string' ||
    body.userId.length === 0
  ) {
    return context.json({ error: 'invalid image usage request' }, 400);
  }
  const response = await counter(body.userId, action, { month: body.month, projectId });
  if (!response.ok) {
    return context.json({ error: 'image usage unavailable' }, 503);
  }
  return context.json(await response.json<Record<string, unknown>>());
});

export default app;
