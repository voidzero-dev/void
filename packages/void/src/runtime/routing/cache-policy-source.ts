import type { Context } from 'hono';

// Where a response's Cache-Control came from, for auth to decide whether a
// `public` policy describes the whole response.
const ROUTE_RESPONSE_KEY = '__voidRouteResponse';
const PAGE_RESPONSE_KEY = '__voidPageResponse';
const RULE_CACHE_POLICY_KEY = '__voidRuleCachePolicy';

type RouteResponseMark = { status: number; body: ReadableStream | null; policy: string | null };

/**
 * Records the response a route handler returned. `c.header()` rebuilds `c.res`
 * but keeps the body stream, while middleware that replaces the body does not.
 * The Cache-Control counts only when the handler set it: `inheritedPolicy` says
 * middleware set one before the handler ran.
 */
export function markRouteResponse(
  c: Context,
  response: Response,
  inheritedPolicy = false,
): Response {
  const mark: RouteResponseMark = {
    status: response.status,
    body: response.body,
    policy: inheritedPolicy ? null : response.headers.get('cache-control'),
  };
  c.set(ROUTE_RESPONSE_KEY, mark);
  return response;
}

/** True when the final response still has the route handler's body, status and Cache-Control. */
export function isUnchangedRouteResponse(c: Context): boolean {
  const mark = c.get(ROUTE_RESPONSE_KEY) as RouteResponseMark | undefined;
  return (
    mark !== undefined &&
    mark.body !== null &&
    c.res.body === mark.body &&
    c.res.status === mark.status &&
    c.res.headers.get('cache-control') === mark.policy
  );
}

/**
 * Records a Pages request, including a not-found page a route reached through
 * `c.notFound()`. Its response also carries shared data and layouts.
 */
export function markPageResponse(c: Context): void {
  c.set(PAGE_RESPONSE_KEY, true);
}

export function isPageResponse(c: Context): boolean {
  return c.get(PAGE_RESPONSE_KEY) === true;
}

/** Records that a header rule set Cache-Control, which applies to every matching response. */
export function markRuleCachePolicy(c: Context): void {
  c.set(RULE_CACHE_POLICY_KEY, true);
}

export function hasRuleCachePolicy(c: Context): boolean {
  return c.get(RULE_CACHE_POLICY_KEY) === true;
}
