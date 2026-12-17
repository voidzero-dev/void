import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { authenticateBearer } from '../auth/bearer.ts';
import { createChildSession, revokeHumanSession } from '../auth/sessions.ts';
import { getPlatformCapabilities } from '../capabilities.ts';
import { getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isAdminSuspended } from '../suspension.ts';
import { OperatorError, readBody } from './common.ts';

const SESSION_SECONDS = 60 * 60;

/**
 * Operator sessions are children of the administrator's `api` session: they last an hour at most,
 * never outlive the parent, and end when it is revoked or the account's role changes.
 */
export const operatorAuth: MiddlewareHandler<ApiEnv> = async (context, next) => {
  const authorization = context.req.header('Authorization');
  if (!authorization?.startsWith('Bearer ')) {
    throw new OperatorError(
      401,
      'An operator bearer token is required. Run `void platform auth login`.',
      'unauthorized',
    );
  }
  const db = context.get('db');
  const authentication = await authenticateBearer(db, authorization.slice(7), {
    root: context.env.JWT_SECRET,
    companyIdentity: context.get('companyIdentity'),
  });
  if ('refusal' in authentication && authentication.refusal.reason === 'suspended') {
    // Signing in again won't help a suspended administrator, so say what's wrong.
    throw new OperatorError(403, 'An active administrator account is required.', 'forbidden');
  }
  if (
    'refusal' in authentication ||
    authentication.principal.kind !== 'session' ||
    authentication.principal.session.audience !== 'operator'
  ) {
    throw new OperatorError(
      401,
      'The operator session has expired or was revoked. Run `void platform auth login`.',
      'unauthorized',
    );
  }
  const { session } = authentication.principal;
  const user = await getUser(db, session.user_id, 'share');
  if (!user || user.role !== 'admin' || isAdminSuspended(user.suspended_reason)) {
    throw new OperatorError(403, 'An active administrator account is required.', 'forbidden');
  }
  context.set('user', user);
  context.set('operatorSession', session);
  // Configuration changes re-check the login session the operator session came from.
  context.set('humanSession', { id: session.parent_id ?? '', audience: 'api' });
  await next();
};

export const operatorSessionRoutes = new Hono<ApiEnv>();

// Explicit elevation exchanges only a full application session. Browser admin
// cookies, project credentials, and existing operator sessions cannot bootstrap access.
operatorSessionRoutes.post('/session', async (context) => {
  await readBody(context);
  const authorization = context.req.header('Authorization');
  const db = context.get('db');
  const authentication = authorization?.startsWith('Bearer ')
    ? await authenticateBearer(db, authorization.slice(7), {
        root: context.env.JWT_SECRET,
        companyIdentity: context.get('companyIdentity'),
      })
    : null;
  if (
    authentication &&
    'refusal' in authentication &&
    authentication.refusal.reason === 'suspended'
  ) {
    throw new OperatorError(403, 'An active administrator account is required.', 'forbidden');
  }
  if (
    !authentication ||
    !('principal' in authentication) ||
    authentication.principal.kind !== 'session' ||
    authentication.principal.session.audience !== 'api'
  ) {
    throw new OperatorError(
      401,
      'A full platform login session is required to create an operator session.',
      'unauthorized',
    );
  }
  const { session: parent, adminSessionGeneration } = authentication.principal;
  const user = await getUser(db, parent.user_id, 'share');
  if (!user || user.role !== 'admin' || isAdminSuspended(user.suspended_reason)) {
    throw new OperatorError(403, 'An active administrator account is required.', 'forbidden');
  }
  if (adminSessionGeneration !== user.admin_session_generation) {
    throw new OperatorError(401, 'Your platform role changed. Sign in again.', 'unauthorized');
  }
  const { token, session } = await createChildSession(
    db,
    parent,
    'operator',
    SESSION_SECONDS,
    adminSessionGeneration,
  );
  return context.json({
    apiVersion: 1,
    token,
    expiresAt: new Date(session.expires_at).toISOString(),
    user: { id: user.id, login: user.login, role: user.role },
  });
});

export const authenticatedSessionRoutes = new Hono<ApiEnv>();
authenticatedSessionRoutes.get('/session', (context) => {
  const user = context.get('user');
  const expiresAt = new Date(context.get('operatorSession').expires_at).toISOString();
  return context.json({
    apiVersion: 1,
    expiresAt,
    user: { id: user.id, login: user.login, role: user.role },
    capabilities: getPlatformCapabilities(context.env),
    hostedWorkerOperations: !context.env.PLATFORM_INSTALLATION_ID,
  });
});
authenticatedSessionRoutes.post('/session/logout', async (context) => {
  await readBody(context);
  await revokeHumanSession(context.get('db'), context.get('operatorSession').id);
  return context.json({ ok: true });
});
