import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { platformAccessVerifier } from '../auth/access.ts';
import { readAuthSettings } from '../auth/configuration.ts';
import { hmacVerifyState } from '../auth/hmac.ts';
import { verifyJwt } from '../auth/jwt.ts';
import { validateHumanSession } from '../auth/sessions.ts';
import { getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { requireProjectCapability } from '../project-access.ts';
import { isAdminSuspended } from '../suspension.ts';

const app = new Hono<ApiEnv>();

/**
 * Live deploy-capability verification called by the binding proxy. The
 * verify-owner path name is kept so old and new proxy revisions can coexist;
 * it checks the deploy capability, which includes collaborators and admins.
 *
 * POST /internal/verify-owner/:projectId
 * Body: { "userId": "...", "proxyOrigin": "https://proxy.example.com", ... }
 * The actual proxy origin is included in the HMAC and is also the audience used
 * to verify a human Cloudflare Access assertion.
 * Returns: 200 { ok: true } or 403 { error: "forbidden", message }
 */
app.post('/:projectId', async (context) => {
  const projectId = context.req.param('projectId');

  const token = context.req.header('x-void-internal');
  if (!token) {
    return apiError(
      context,
      401,
      'internal_auth_required',
      'Send the owner verification signature in the X-Void-Internal header.',
    );
  }

  const body = await context.req.json<{
    userId: string;
    jwt?: string;
    accessAssertion?: string;
    proxyOrigin?: string;
  }>();
  const proxyOrigin = body.proxyOrigin;
  if (
    typeof proxyOrigin !== 'string' ||
    !proxyOrigin ||
    (() => {
      try {
        return new URL(proxyOrigin).origin !== proxyOrigin;
      } catch {
        return true;
      }
    })()
  ) {
    return apiError(context, 400, 'invalid_request', 'Send proxyOrigin as an origin URL.');
  }

  const signed = `void-proxy-owner-v2\n${projectId}\n${proxyOrigin}`;
  if (!(await hmacVerifyState(signed, token, context.env.JWT_SECRET))) {
    return apiError(
      context,
      403,
      'invalid_internal_auth',
      'The owner verification signature is not valid for this project and proxy origin.',
    );
  }

  const { userId, jwt, accessAssertion } = body;
  if (typeof userId !== 'string' || !userId) {
    return apiError(context, 400, 'invalid_request', 'Send the userId to verify.');
  }

  const payload = jwt
    ? await verifyJwt(jwt, context.env.JWT_SECRET, 'api')
    : { sub: userId, aud: 'api' };
  const settings = await readAuthSettings(context.get('db'));
  let companyIdentity;
  if (settings?.protection) {
    try {
      const identity = await platformAccessVerifier.verify(
        proxyOrigin,
        accessAssertion,
        settings.protection,
      );
      if (identity.kind !== 'human') {
        return apiError(
          context,
          403,
          'access_human_identity_required',
          'This operation requires a company user identity, not an Access service token.',
        );
      }
      companyIdentity = identity;
    } catch {
      return apiError(
        context,
        403,
        'access_required',
        'Authenticate through the configured Cloudflare Access application.',
      );
    }
  }
  if (
    !payload ||
    payload.sub !== userId ||
    !(await validateHumanSession(context.get('db'), payload, companyIdentity))
  ) {
    return apiError(context, 403, 'session_revoked', 'The session was revoked. Sign in again.');
  }
  const user = await getUser(context.get('db'), userId);
  if (!user || isAdminSuspended(user.suspended_reason)) {
    return apiError(context, 403, 'forbidden', 'This account cannot deploy this project.');
  }

  try {
    await requireProjectCapability(context.get('db'), projectId, userId, 'deploy');
  } catch {
    // This internal authorization oracle deliberately does not disclose
    // whether the project or membership exists.
    return apiError(context, 403, 'forbidden', 'This account cannot deploy this project.');
  }

  return context.json({ ok: true });
});

export default app;
