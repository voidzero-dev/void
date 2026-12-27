/**
 * What the runtime knows about app-to-app calls (record 0105) for the current request: the call
 * this request is, as the hop in front of the app stated it, and the person this app's own calls
 * carry. The entry records both before app code runs.
 */
import type { AppCallPerson, DeliveredAppCall } from '@void/edge/app-call';
import { currentRequestResources, currentRequestScope } from '../request-local.ts';

export type AppCallScope = {
  /** The app call this request is, or `null` for a browser request, cron or queue. */
  incoming: DeliveredAppCall | null;
  /**
   * The person this app's calls carry. On a platform it is dispatch's grant, which `callApp()`
   * hands back to dispatch. On a native deploy it is the person `cloudflareAccess()` verified,
   * which the callee trusts as far as it trusts every Worker on the account.
   */
  outgoing: { grant: string } | { person: AppCallPerson } | null;
  /**
   * What the route gate (`route-gate.ts`) decided for `incoming`, unset until it runs. A rewrite in
   * an admitted call runs the gate again, which passes it; the entry answers a refusal as dispatch
   * does.
   */
  routeGate?: 'admitted' | 'refused';
};

// Every copy of the runtime (Vite's SSR runner beside a bundled one) shares one key. Reads go
// through the browser-safe request view, because `getAccessIdentity()` loads in pages too.
// Made on first use, so a bundle that never calls into this module can drop it.
const APP_CALL_SCOPE_SYMBOL: unique symbol = /* @__PURE__ */ Symbol.for('void.appCallScope.v1');
function appCallScopeKey(): object {
  const shared = globalThis as { [APP_CALL_SCOPE_SYMBOL]?: object };
  return (shared[APP_CALL_SCOPE_SYMBOL] ??= {});
}

/** This request's app-call state, or `undefined` outside a request. */
export function readAppCallScope(): AppCallScope | undefined {
  return currentRequestResources()?.get(appCallScopeKey()) as AppCallScope | undefined;
}

/**
 * Records what the entry found. Call it once the entry opens the request scope. The entry keeps
 * `scope` to read the route gate's decision once the app has answered.
 */
export function recordAppCallScope(scope: AppCallScope): void {
  const request = currentRequestScope();
  request?.resources.set(appCallScopeKey(), scope);
  const { incoming } = scope;
  if (request && incoming) {
    // `beginRequest()` in an app call is still that call, so its own calls count towards the depth
    // limit, but for nobody. It reads `scope` then, since the route gate decides after this.
    request.passOn = (inner) =>
      inner.set(appCallScopeKey(), {
        ...scope,
        incoming: { ...incoming, person: null },
        outgoing: null,
      } satisfies AppCallScope);
  }
}

/**
 * Notes the person `cloudflareAccess()` verified itself, outside a platform, so this app's calls
 * carry them. A platform's grant takes precedence: dispatch verified that person too.
 */
export function noteVerifiedAccessPerson(person: AppCallPerson): void {
  const scope = readAppCallScope();
  if (scope && scope.outgoing === null && scope.incoming === null) {
    scope.outgoing = { person };
  }
}
