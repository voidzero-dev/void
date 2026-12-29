/**
 * How older versions of Void keep a request, copied from the published packages. One process can load
 * two versions of Void when a dependency brings its own.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type OlderRequestScope = {
  resources: Map<object, unknown>;
  sharesD1Session: boolean;
  host: undefined;
  background: Set<Promise<void>>;
  waitUntil(promise: Promise<unknown>): void;
};
type OlderRequestLocal<T> = { get(): T; set(value: T): void };
type OlderUser = { id: string };

export type OlderVoid = {
  /** What its entry points do for a request. */
  openRequest<T>(fn: () => T, waitUntil?: OlderRequestScope['waitUntil']): T;
  /** What its auth middleware does for a signed-in user. */
  signIn(user: OlderUser): void;
  getUser(): OlderUser | null;
};

/** What `globalThis` holds under `name`, which the first copy of Void creates for all of them. */
function shared<T>(name: string, create: () => T): T {
  const slots = globalThis as unknown as Record<symbol, T | undefined>;
  return (slots[Symbol.for(name)] ??= create());
}

/** Loads the parts of `version` that `globalThis` shares with every other copy. */
export function loadOlderVoid(version: '1.16' | '1.21'): OlderVoid {
  // 1.16 keeps its requests apart from those of every later version.
  const requests = shared(
    `void.runtimeRequestScope.${version === '1.16' ? 'v2' : 'v3'}`,
    () => new AsyncLocalStorage<OlderRequestScope>(),
  );

  function requestLocal<T>(init: () => T): OlderRequestLocal<T> {
    const resourcesFor = (caller: string) => {
      const scope = requests.getStore();
      if (!scope) {
        throw new Error(`${caller} ran outside a request.`);
      }
      return scope.resources;
    };
    const local: OlderRequestLocal<T> = {
      get() {
        const resources = resourcesFor('requestLocal.get()');
        if (!resources.has(local)) {
          resources.set(local, init());
        }
        return resources.get(local) as T;
      },
      set(value) {
        resourcesFor('requestLocal.set()').set(local, value);
      },
    };
    return local;
  }

  const authState = shared('void.authState.v1', () =>
    requestLocal<{ user: OlderUser | null; state: null }>(() => ({ user: null, state: null })),
  );
  shared('void.cspRequestState.v1', () => ({
    nonce: requestLocal(() => 'older-nonce'),
    sent: requestLocal(() => new Set<string>()),
  }));
  shared('void.pageNonce.v2', () => requestLocal(() => undefined));
  if (version === '1.21') {
    shared('void.pageRenderModules.v2', () => requestLocal(() => undefined));
    shared('void.appCallScope.v1', () => ({}));
  }

  return {
    openRequest: <T>(fn: () => T, waitUntil: OlderRequestScope['waitUntil'] = () => {}): T =>
      requests.run(
        {
          resources: new Map(),
          sharesD1Session: true,
          host: undefined,
          background: new Set(),
          waitUntil,
        },
        fn,
      ),
    signIn: (user) => authState.set({ user, state: null }),
    getUser: () => (requests.getStore() ? authState.get().user : null),
  };
}
