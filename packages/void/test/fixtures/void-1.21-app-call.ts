/**
 * How void 1.21 keeps the app call a request is, and how its `defineLiveStream()` picks the owner of a
 * connection, copied from the published package. An app can load that version beside this one when a
 * dependency brings its own. It imports nothing, so a test can also write it into an app's
 * node_modules.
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

export function defineLiveStream(_options: { id: string }): {
  connect(c: unknown, options: { owner: string }): Response;
} {
  return {
    connect(_c, { owner }) {
      const incoming = readAppCallScope()?.incoming;
      if (incoming?.person) {
        return new Response('live: another app subscribes as the app alone, without a person.', {
          status: 403,
        });
      }
      return Response.json({ owner: incoming ? `app:${incoming.app}` : owner });
    },
  };
}
