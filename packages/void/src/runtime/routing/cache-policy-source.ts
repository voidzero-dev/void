import type { Context } from 'hono';

// Where a response's Cache-Control came from, for auth to decide whether a
// `public` policy describes the whole response.
const PAGE_RESPONSE_KEY = '__voidPageResponse';
const RULE_CACHE_POLICY_KEY = '__voidRuleCachePolicy';

/** Records a Pages request. Its response also carries shared data and layouts. */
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
