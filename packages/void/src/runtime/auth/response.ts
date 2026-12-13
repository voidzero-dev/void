// Requests whose response depends on auth, including parent requests after a rewrite.
export const authDependentRequests: WeakSet<Request> = new WeakSet();

// Targeted policies a CDN can follow ahead of Cache-Control.
export const SHARED_CACHE_HEADERS: ReadonlyArray<string> = [
  'cdn-cache-control',
  'cloudflare-cdn-cache-control',
  'surrogate-control',
];

// The session cookie (`name=value`) a request's session lookup set, such as a session a plugin
// just started. Later lookups find that session instead of starting another: a rewritten request
// gets it in its Cookie header, and a WebSocket route's Durable Object in FORWARDED_SESSION_HEADER.
export const requestSessionCookies: WeakMap<Request, string> = new WeakMap();
export const FORWARDED_SESSION_HEADER = 'x-void-auth-session';

const cookieName = (cookie: string) => cookie.split('=', 1)[0].trim();

/** The Cookie header `cookie` with the session cookie `pair` in place of any of its name. */
export function withSessionCookie(cookie: string | null, pair: string): string {
  const others = (cookie ?? '')
    .split(';')
    .map((value) => value.trim())
    .filter((value) => value !== '' && cookieName(value) !== cookieName(pair));
  return [...others, pair].join('; ');
}
