import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

/**
 * Platform session cookies. Their `__Host-` prefix makes the browser refuse a copy set by any other
 * host, so an app sharing the platform's parent domain cannot plant one.
 */
export type PlatformSessionCookie = 'admin_token' | 'void_oauth_user';

// Before the prefix, `void_oauth_user` lived on `/oauth`. Writes and clears keep deleting the
// unprefixed cookies so upgraded browsers drop them.
const LEGACY_PATHS: Record<PlatformSessionCookie, string> = {
  admin_token: '/',
  void_oauth_user: '/oauth',
};

export function readSessionCookie(
  context: Context,
  name: PlatformSessionCookie,
): string | undefined {
  const session = getCookie(context, name, 'host');
  // Any user can sign in, so an app on the parent domain could plant an unprefixed
  // `void_oauth_user` holding its owner's session. Only the `__Host-` name is trusted. The admin
  // dashboard accepts only administrators' sessions, so `admin_token` keeps the unprefixed fallback.
  // Remove it once installations have run this release for one maximum session lifetime (30 days).
  return name === 'admin_token' ? (session ?? getCookie(context, name)) : session;
}

/** Writes only the prefixed name and deletes the unprefixed one. */
export function writeSessionCookie(
  context: Context,
  name: PlatformSessionCookie,
  value: string,
  maxAge: number,
): void {
  setCookie(context, name, value, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    // The `__Host-` prefix forces `Path=/`, so `void_oauth_user`, an api session bearer, can no
    // longer be limited to `/oauth` and goes with every request to the API origin. The prefix is
    // worth it: it stops a sibling subdomain from planting or shadowing the cookie.
    path: '/',
    maxAge,
    prefix: 'host',
  });
  deleteCookie(context, name, { path: LEGACY_PATHS[name] });
}

export function clearSessionCookie(context: Context, name: PlatformSessionCookie): void {
  deleteCookie(context, name, { path: '/', secure: true, prefix: 'host' });
  deleteCookie(context, name, { path: LEGACY_PATHS[name] });
}
