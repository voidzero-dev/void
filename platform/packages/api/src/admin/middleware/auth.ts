import type { MiddlewareHandler } from 'hono';
import { authenticateBearer } from '../../auth/bearer.ts';
import { readSessionCookie } from '../../auth/cookies.ts';
import { getUser, getFirstAdmin } from '../../db.ts';
import { isDevBypass } from '../../env.ts';
import type { ApiEnv } from '../../env.ts';
import { isAdminSuspended } from '../../suspension.ts';
import { adminAccessRejected, adminRequestRejected } from './request-rejection.ts';

export const adminAuthMiddleware: MiddlewareHandler<ApiEnv> = async (context, next) => {
  // CSRF defense: every admin write is state-changing and authenticated by a
  // cookie alone, so a same-origin check guards against cross-site form posts.
  // `Origin` is preferred (modern browsers always send it on a POST) and
  // `Referer` is the fallback for old clients. Neither present on a write is a
  // strong "not a real browser navigation" signal — reject. This runs before
  // the auth check so a cross-site request never reaches a handler at all.
  const method = context.req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const origin = context.req.header('origin');
    const referer = context.req.header('referer');
    const requestHost = new URL(context.req.url).host;
    const sourceHost = origin ? safeHost(origin) : referer ? safeHost(referer) : null;
    if (sourceHost === null || sourceHost !== requestHost) {
      return adminRequestRejected(context, 'cross-site request blocked', 'json');
    }
  }

  if (isDevBypass(context.env)) {
    const admin = await getFirstAdmin(context.get('db'));
    if (admin) {
      const user = await getUser(context.get('db'), admin.id);
      if (user) {
        context.set('user', user);
        return next();
      }
    }
  }

  const token = readSessionCookie(context, 'admin_token');
  if (!token) {
    return context.redirect('/admin/login');
  }

  const authentication = await authenticateBearer(context.get('db'), token, {
    root: context.env.JWT_SECRET,
    companyIdentity: context.get('companyIdentity'),
  });
  if ('refusal' in authentication) {
    return authentication.refusal.reason === 'suspended'
      ? adminAccessRejected(context, 'suspended')
      : context.redirect('/admin/login');
  }
  const { principal } = authentication;
  if (principal.kind !== 'session' || principal.session.audience !== 'admin') {
    return context.redirect('/admin/login');
  }
  // Locks the account row for the request, as role changes do.
  const user = await getUser(context.get('db'), principal.user.id, 'share');
  if (!user || user.role !== 'admin') {
    return adminAccessRejected(context, 'required');
  }
  if (isAdminSuspended(user.suspended_reason)) {
    return adminAccessRejected(context, 'suspended');
  }

  context.set('user', user);
  context.set('humanSession', { id: principal.session.id, audience: 'admin' });
  await next();
};

function safeHost(value: string): string | null {
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}
