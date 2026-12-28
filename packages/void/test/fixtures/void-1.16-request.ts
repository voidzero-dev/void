/**
 * How void 1.16 keeps a request and its signed-in user, copied from the published package. It shares
 * the user's request local with later versions, but keeps the request under a key of its own.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type OldAuthState = { user: { email: string } | null; state: unknown };
type OldRequestLocal<T> = { get(): T; set(value: T): void };

const AUTH_STATE = Symbol.for('void.authState.v1');
const REQUEST_SCOPE = Symbol.for('void.runtimeRequestScope.v2');
const shared = globalThis as {
  [AUTH_STATE]?: OldRequestLocal<OldAuthState>;
  [REQUEST_SCOPE]?: AsyncLocalStorage<{ resources: Map<object, unknown> }>;
};
shared[REQUEST_SCOPE] ??= new AsyncLocalStorage();
const requests: AsyncLocalStorage<{ resources: Map<object, unknown> }> = shared[REQUEST_SCOPE];

function requestLocal<T>(init: () => T): OldRequestLocal<T> {
  const resources = (caller: string) => {
    const scope = requests.getStore();
    if (!scope) {
      throw new Error(`requestLocal.${caller}() ran outside a request.`);
    }
    return scope.resources;
  };
  const local: OldRequestLocal<T> = {
    get() {
      const values = resources('get');
      if (!values.has(local)) {
        values.set(local, init());
      }
      return values.get(local) as T;
    },
    set: (value) => void resources('set').set(local, value),
  };
  return local;
}
shared[AUTH_STATE] ??= requestLocal<OldAuthState>(() => ({ user: null, state: null }));
const authState: OldRequestLocal<OldAuthState> = shared[AUTH_STATE];

/** What its auth step does for a request with a signed-in user, and what `getUser()` returns then. */
export function openRequestAs<T>(email: string, fn: (getUser: () => string | null) => T): T {
  return requests.run({ resources: new Map() }, () => {
    authState.set({ user: { email }, state: null });
    return fn(() => authState.get().user?.email ?? null);
  });
}
