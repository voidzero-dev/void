import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

// The `__Host-` prefix makes the browser refuse a copy set by any other host, so an app sharing
// the dashboard's parent domain cannot plant a session. Any user can mint a token, so a planted
// unprefixed `void_token` would sign the visitor in to the app owner's account; it is never read.
// Writes and clears still delete it so upgraded browsers drop it. Browsers treat localhost as
// secure, so local development works too.
const NAME = 'void_token';

export function readSessionToken(context: Context): string | undefined {
  return getCookie(context, NAME, 'host');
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
