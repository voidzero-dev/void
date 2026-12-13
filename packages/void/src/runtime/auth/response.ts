// Requests whose response depends on auth, including parent requests after a rewrite.
export const authDependentRequests: WeakSet<Request> = new WeakSet();

// Targeted policies a CDN can follow ahead of Cache-Control.
export const SHARED_CACHE_HEADERS: ReadonlyArray<string> = [
  'cdn-cache-control',
  'cloudflare-cdn-cache-control',
  'surrogate-control',
];

// The session cookie (`name=value`) a request's session lookup set, such as a session a plugin
// just started. Every later session lookup for the request uses it: the auth endpoint, a
// rewritten request (routing passes it on), and a WebSocket route's Durable Object (which gets
// it in FORWARDED_SESSION_HEADER). So they all find that session instead of starting another.
export const requestSessionCookies: WeakMap<Request, string> = new WeakMap();
export const FORWARDED_SESSION_HEADER = 'x-void-auth-session';
