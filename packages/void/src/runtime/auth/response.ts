// Requests whose response depends on auth, including parent requests after a rewrite.
export const authDependentRequests: WeakSet<Request> = new WeakSet();

// Targeted policies a CDN can follow ahead of Cache-Control.
export const SHARED_CACHE_HEADERS: ReadonlyArray<string> = [
  'cdn-cache-control',
  'cloudflare-cdn-cache-control',
  'surrogate-control',
];

// The session cookie (`name=value`) a WebSocket upgrade's own session lookup set, such as a
// session a plugin just started. The forwarded upgrade hands it to the room's Durable Object in
// FORWARDED_SESSION_HEADER, so its lookup finds the same session instead of starting another.
export const upgradeSessionCookies: WeakMap<Request, string> = new WeakMap();
export const FORWARDED_SESSION_HEADER = 'x-void-auth-session';
