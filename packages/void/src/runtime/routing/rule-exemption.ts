/**
 * Whether routing rules (redirects, rewrites and fallbacks from `routing`) leave the current
 * request alone: an app call the route gate admitted (record 0105). The gate checked the route
 * this path runs, and dispatch applies no rules to app calls either. Kept on the request scope, not
 * on a `Request`, so it holds through a rewrite and for middleware that replaces `c.req.raw`.
 */
import { currentRequestResources } from '../request-local.ts';

const EXEMPT_KEY = {};

export function exemptFromRoutingRules(): void {
  currentRequestResources()?.set(EXEMPT_KEY, true);
}

export function isRoutingRuleExempt(): boolean {
  return currentRequestResources()?.has(EXEMPT_KEY) === true;
}
