import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

// The `__Host-` prefix makes the browser refuse a copy set by any other host, so an app sharing
// the dashboard's parent domain cannot plant a session. Browsers treat localhost as secure, so
// local development works too. Remove the unprefixed reads and deletes once installations have
// run this release for one maximum session lifetime (30 days).
const NAME = 'void_token';

export function readSessionToken(context: Context): string | undefined {
  return getCookie(context, NAME, 'host') ?? getCookie(context, NAME);
}

export function writeSessionToken(context: Context, token: string): void {
  setCookie(context, NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 30 * 24 * 60 * 60,
    prefix: 'host',
  });
  deleteCookie(context, NAME, { path: '/' });
}

export function clearSessionToken(context: Context): void {
  deleteCookie(context, NAME, { path: '/', secure: true, prefix: 'host' });
  deleteCookie(context, NAME, { path: '/' });
}
