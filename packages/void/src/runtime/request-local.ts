/**
 * Request-scoped state, as app code sees it.
 *
 * Page modules import from `void` beside their loaders, so this module also loads in the
 * browser and imports nothing. It reads the request scope that `request-scope.ts` keeps on
 * `globalThis`. Only that server-only module opens a request, so without it there is none.
 */

/** A value that lives for one request. */
export interface RequestLocal<T> {
  /** This request's value. Runs `init` on the first read. Throws outside a request. */
  get(): T;
  /** Replaces this request's value. Throws outside a request. */
  set(value: T): void;
}

/**
 * @internal The `globalThis` key of the request scope's AsyncLocalStorage. One process or
 * isolate can evaluate the runtime more than once (Vite's SSR module runner beside a bundled
 * copy), and every copy must share one store. Change the key when the scope's shape changes.
 */
export const REQUEST_SCOPE_SYMBOL: unique symbol = Symbol.for('void.runtimeRequestScope.v2');

/** @internal What every copy of this module reads from the current scope. */
export type RequestResources = Map<object, unknown>;

type ScopeStore = { getStore(): { resources: RequestResources } | undefined };

/** @internal The error for a request local used with no request running. */
export function outsideRequestError(caller: string): Error {
  return new Error(
    `${caller} ran outside a request. Requests begin when Void receives an HTTP request, ` +
      'cron run, queue batch, email, WebSocket message or Durable Object call. In tests, ' +
      'call it inside testEnv.run().',
  );
}

/** @internal This request's resources, or `undefined` outside a request. */
export function currentRequestResources(): RequestResources | undefined {
  return (globalThis as { [REQUEST_SCOPE_SYMBOL]?: ScopeStore })[REQUEST_SCOPE_SYMBOL]?.getStore()
    ?.resources;
}

function requireResources(caller: string): RequestResources {
  const resources = currentRequestResources();
  if (!resources) {
    throw outsideRequestError(caller);
  }
  return resources;
}

/** @internal Read `key` from a request's resources, creating it with `init` on first use. */
export function readRequestResource<T>(
  resources: RequestResources,
  // oxlint-disable-next-line quality/no-object-parameters -- Resources are keyed by object identity.
  key: object,
  init: () => T,
): T {
  if (resources.has(key)) {
    return resources.get(key) as T;
  }
  const value = init();
  resources.set(key, value);
  return value;
}

/** Create a value that lives for one request. Declare it once, at module scope. */
export function requestLocal<T>(init: () => T): RequestLocal<T> {
  const local: RequestLocal<T> = {
    get() {
      return readRequestResource(requireResources('requestLocal.get()'), local, init);
    },
    set(value) {
      requireResources('requestLocal.set()').set(local, value);
    },
  };
  return local;
}
