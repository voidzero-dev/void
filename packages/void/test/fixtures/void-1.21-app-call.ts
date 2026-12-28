/**
 * How void 1.21 keeps the app call a request is, copied from the published package. An app can load
 * that version beside this one when a dependency brings its own.
 */
type OldPerson = { email: string; name: string | null; sub: string | null };
type OldAppCallScope = {
  incoming: { target: string; app: string; depth: number; person: OldPerson | null } | null;
  outgoing: { grant: string } | { person: OldPerson } | null;
};

const APP_CALL_SCOPE = Symbol.for('void.appCallScope.v1');
const REQUEST_SCOPE = Symbol.for('void.runtimeRequestScope.v3');
const shared = globalThis as {
  [APP_CALL_SCOPE]?: object;
  [REQUEST_SCOPE]?: { getStore(): { resources: Map<object, unknown> } | undefined };
};

function appCallScopeKey(): object {
  return (shared[APP_CALL_SCOPE] ??= {});
}

export function readAppCallScope(): OldAppCallScope | undefined {
  const resources = shared[REQUEST_SCOPE]?.getStore()?.resources;
  return resources?.get(appCallScopeKey()) as OldAppCallScope | undefined;
}

export function recordAppCallScope(scope: OldAppCallScope): void {
  shared[REQUEST_SCOPE]?.getStore()?.resources.set(appCallScopeKey(), scope);
}

export function noteVerifiedAccessPerson(person: OldPerson): void {
  const scope = readAppCallScope();
  if (scope && scope.outgoing === null && scope.incoming === null) {
    scope.outgoing = { person };
  }
}
