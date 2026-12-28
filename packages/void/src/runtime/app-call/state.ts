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
   * Who this app's calls are for while it handles a person's request, or `null` when the request
   * is an app call, or one dispatch issued no grant for. On a platform it is dispatch's grant, which
   * says itself when it ends and which `callApp()` hands back to dispatch. Elsewhere it is the
   * person `cloudflareAccess()` verifies, which the callee trusts as far as it trusts every Worker
   * on the account, until `endsAt` (milliseconds since the epoch). The entry sets `endsAt`, since
   * the person may be verified long after their request began. void 1.21 records no `endsAt`, and
   * its calls carry the person for as long as the request runs.
   */
  outgoing:
    | { grant: string }
    | { person: AppCallPerson | null; endsAt?: number | undefined }
    | null;
  /**
   * What the route gate (`route-gate.ts`) decided for `incoming`, unset until it runs. A rewrite in
   * an admitted call runs the gate again, which passes it; the entry answers a refusal as dispatch
   * does.
   */
  routeGate?: 'admitted' | 'refused';
};

// Every copy of the runtime (Vite's SSR runner beside a bundled one, or a dependency's own version of
// Void) shares one key. Released versions use this one, so don't rename it: only add optional fields
// to the scope, and read a missing one as those versions do. Reads go through the browser-safe
// request view, because `getAccessIdentity()` loads in pages too. Made on first use, so a bundle that
// never calls into this module can drop it.
const APP_CALL_SCOPE_SYMBOL: unique symbol = /* @__PURE__ */ Symbol.for('void.appCallScope.v1');
function appCallScopeKey(): object {
  const shared = globalThis as { [APP_CALL_SCOPE_SYMBOL]?: object };
  return (shared[APP_CALL_SCOPE_SYMBOL] ??= {});
}

/** This request's app-call state, or `undefined` where the routed app isn't handling one. */
export function readAppCallScope(): AppCallScope | undefined {
  return currentRequestResources('request')?.get(appCallScopeKey()) as AppCallScope | undefined;
}

/**
 * Records what the entry found, just before the routed app runs. Void's own endpoints get none, so a
 * cron or queue that `void dev` starts over HTTP is no person's request. ISR can run the app twice
 * for one request, with the same `scope`. The entry keeps it to read the route gate's decision once
 * the app has answered.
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
 * carry them until their request's time is up. A platform's grant takes precedence: dispatch
 * verified that person too.
 */
export function noteVerifiedAccessPerson(person: AppCallPerson): void {
  const outgoing = readAppCallScope()?.outgoing;
  if (outgoing && 'person' in outgoing) {
    // The current entry keeps the first verified person, ahead of its dev fallback.
    if (outgoing.endsAt !== undefined || !outgoing.person) {
      outgoing.person = person;
    }
  }
}
