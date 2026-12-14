import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

/**
 * Platform session cookies. Their `__Host-` prefix makes the browser refuse a copy set by any other
 * host, so an app sharing the platform's parent domain cannot plant one.
 */
export type PlatformSessionCookie = 'admin_token' | 'void_oauth_user';

// Before the prefix, `void_oauth_user` lived on `/oauth`. Remove the unprefixed reads and deletes
// once installations have run this release for one maximum session lifetime (30 days).
const LEGACY_PATHS: Record<PlatformSessionCookie, string> = {
  admin_token: '/',
  void_oauth_user: '/oauth',
};

export function readSessionCookie(
  context: Context,
  name: PlatformSessionCookie,
): string | undefined {
  return getCookie(context, name, 'host') ?? getCookie(context, name);
}

/** Writes only the prefixed name and deletes the unprefixed one, so a session survives upgrade once. */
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
