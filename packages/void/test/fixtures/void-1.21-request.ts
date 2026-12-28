/**
 * How void 1.21 keeps a request and its signed-in user, copied from the published package. An app
 * can load that version beside this one when a dependency brings its own.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type OldRequestScope = {
  resources: Map<object, unknown>;
  sharesD1Session: boolean;
  host: undefined;
  background: Set<Promise<void>>;
  waitUntil(promise: Promise<unknown>): void;
};
type OldRequestLocal<T> = { get(): T; set(value: T): void };
type OldAuthState = { user: { email: string } | null; state: unknown };

const REQUEST_SCOPE = Symbol.for('void.runtimeRequestScope.v3');
const AUTH_STATE = Symbol.for('void.authState.v1');
const shared = globalThis as {
  [REQUEST_SCOPE]?: AsyncLocalStorage<OldRequestScope>;
  [AUTH_STATE]?: OldRequestLocal<OldAuthState>;
};
shared[REQUEST_SCOPE] ??= new AsyncLocalStorage();
const requests: AsyncLocalStorage<OldRequestScope> = shared[REQUEST_SCOPE];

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

/** `getUser()` from its `void/auth`. */
export function getUser(): OldAuthState['user'] {
  return requests.getStore() ? authState.get().user : null;
}

/** What its entry points do for a request. */
export function openRequest<T>(fn: () => T, waitUntil: OldRequestScope['waitUntil'] = () => {}): T {
  return requests.run(
    {
      resources: new Map(),
      sharesD1Session: true,
      host: undefined,
      background: new Set(),
      waitUntil,
    },
    fn,
  );
}
