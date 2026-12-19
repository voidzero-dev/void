/**
 * Requests that routing rules (redirects, rewrites and fallbacks from `routing`) leave alone: an
 * app call the route gate admitted (record 0105). The gate checked the route this path runs, and
 * dispatch applies no rules to app calls either.
 */
const exempt = new WeakSet<Request>();

export function exemptFromRoutingRules(request: Request): void {
  exempt.add(request);
}

export function isRoutingRuleExempt(request: Request): boolean {
  return exempt.has(request);
}
