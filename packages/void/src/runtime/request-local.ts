/**
 * Request-scoped state and background work, as app code sees them.
 *
 * Page modules import from `void` beside their loaders, so this module also loads in the
 * browser and imports nothing. It reads what `request-scope.ts` keeps on `globalThis`. Only
 * that server-only module opens a request, so without it there is none.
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
 * copy, or a dependency with its own version of Void), and every copy must share one store.
 * Published versions use this key, so only add optional fields to the scope, and read a missing one
 * as what those versions do.
 */
export const REQUEST_SCOPE_SYMBOL: unique symbol = Symbol.for('void.runtimeRequestScope.v3');

/**
 * @internal Whether this runs in a Worker. Every Worker has this global. `navigator` is missing with
 * `no_global_navigator`, or a compatibility date before 2022-03-21.
 */
export function onWorkerd(): boolean {
  return (
    (globalThis as { Cloudflare?: { compatibilityFlags?: object } }).Cloudflare
      ?.compatibilityFlags !== undefined
  );
}

/** @internal Per-request values, by key. */
export type RequestResources = Map<object, unknown>;

/**
 * @internal What a per-request value belongs to, which decides whether `beginRequest()` starts
 * without it:
 *
 * - `request`: who sent the request, and what was opened for it, such as the signed-in user.
 *   `beginRequest()` starts without it. The app's own request locals are such values.
 * - `response`: the HTTP response being built, such as the CSP nonce. `beginRequest()` keeps it,
 *   since its function can still render or rewrite that response.
 */
export type RequestValueOwner = 'request' | 'response';

/** @internal What every copy of this module uses from the current scope. */
export type RequestScopeView = {
  /** The values that belong to the `request`. */
  resources: RequestResources;
  /** The values that belong to the `response`. An older version's scope has them in `resources`. */
  responseResources?: RequestResources | undefined;
  /** Tracks `promise` for this request and hands it to the entry point's `waitUntil`. */
  waitUntil(promise: Promise<unknown>): void;
  /** Adds what a request begun inside this one keeps of it to that request's `resources`. */
  passOn?: ((inner: RequestResources) => void) | undefined;
};

type ScopeStore = { getStore(): RequestScopeView | undefined };

/**
 * @internal The `globalThis` key of {@link RequestServerApi}. The first copy of `request-scope.ts`
 * that has it sets it for every copy, so only add optional fields. void 1.21 and older don't set it.
 */
export const REQUEST_SERVER_API_SYMBOL: unique symbol = Symbol.for('void.requestServerApi.v1');

/** @internal What `request-scope.ts` does for this module, which can't import it. */
export type RequestServerApi = {
  begin<T>(fn: () => T): T;
  /** Keeps `promise` running where no request is. Only Cloudflare can, so only workerd has it. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
};

function serverApi(): RequestServerApi | undefined {
  return (globalThis as { [REQUEST_SERVER_API_SYMBOL]?: RequestServerApi })[
    REQUEST_SERVER_API_SYMBOL
  ];
}

/** @internal The error for a request local or background work with no request running. */
export function outsideRequestError(caller: string): Error {
  return new Error(
    `${caller} ran outside a request. Void begins one for an HTTP request, cron run, queue ` +
      'batch, email, WebSocket route event, Durable State call or workflow step, but not for a native ' +
      'Durable Object class. Begin one there with beginRequest() from void. In tests, call it ' +
      'inside testEnv.run().',
  );
}

/** @internal The current request, or `undefined` outside one. */
export function currentRequestScope(): RequestScopeView | undefined {
  return (globalThis as { [REQUEST_SCOPE_SYMBOL]?: ScopeStore })[REQUEST_SCOPE_SYMBOL]?.getStore();
}

/** @internal The values of `scope` that belong to `owner`. */
export function requestResourcesOf(
  scope: RequestScopeView,
  owner: RequestValueOwner,
): RequestResources {
  return owner === 'response' ? (scope.responseResources ?? scope.resources) : scope.resources;
}

/** @internal This request's values that belong to `owner`, or `undefined` outside a request. */
export function currentRequestResources(owner: RequestValueOwner): RequestResources | undefined {
  const scope = currentRequestScope();
  return scope && requestResourcesOf(scope, owner);
}

function requireScope(caller: string): RequestScopeView {
  const scope = currentRequestScope();
  if (!scope) {
    throw outsideRequestError(caller);
  }
  return scope;
}

/** @internal Read `key` from a request's resources, creating it with `init` on first use. */
export function readRequestResource<T>(resources: RequestResources, key: object, init: () => T): T {
  if (resources.has(key)) {
    return resources.get(key) as T;
  }
  const value = init();
  resources.set(key, value);
  return value;
}

type OwnedRequestLocal<T> = RequestLocal<T> & { owner: RequestValueOwner };

/** Gives `local` its methods. Its values are kept under `local` itself. */
function defineRequestLocal<T>(
  local: Partial<OwnedRequestLocal<T>>,
  owner: RequestValueOwner,
  init: () => T,
): OwnedRequestLocal<T> {
  return Object.assign(local, {
    owner,
    get() {
      const scope = requireScope('requestLocal.get()');
      return readRequestResource(requestResourcesOf(scope, owner), local, init);
    },
    set(value: T) {
      requestResourcesOf(requireScope('requestLocal.set()'), owner).set(local, value);
    },
  });
}

/**
 * @internal A request local that Void itself keeps at `holder[key]`, where every copy of Void finds
 * it. `owner` says what its value belongs to.
 *
 * void 1.21 and older create one without an `owner`, whose methods find only what belongs to the
 * `request`. This replaces the methods and keeps the object, since the copy that created it holds on
 * to it.
 */
export function sharedRequestLocal<T>(
  holder: object,
  key: PropertyKey,
  owner: RequestValueOwner,
  init: () => T,
): RequestLocal<T> {
  const locals = holder as Record<PropertyKey, Partial<OwnedRequestLocal<T>> | undefined>;
  const local = (locals[key] ??= {});
  return local.owner ? (local as OwnedRequestLocal<T>) : defineRequestLocal(local, owner, init);
}

/** Create a value that lives for one request. Declare it once, at module scope. */
export function requestLocal<T>(init: () => T): RequestLocal<T> {
  return defineRequestLocal({}, 'request', init);
}

/**
 * Runs `fn` as a new request, also inside another one, and returns what it returns. Void begins a
 * request for each call it handles itself. Use this where it doesn't, such as in a native Durable
 * Object class, to use `requestLocal()` there.
 */
export function beginRequest<T>(fn: () => T): T {
  const api = serverApi();
  const outer = currentRequestScope();
  // A request that an older version opened doesn't say which values belong to its response, and that
  // version keeps some under keys only it has. So they can't be carried over.
  if (!api || (outer && !outer.responseResources)) {
    throw new Error(
      'beginRequest() needs a Void server runtime that supports it. A browser has none. On the ' +
        'server, an older version of void than this code runs the request: upgrade void in the app ' +
        'and in packages that bring their own.',
    );
  }
  return api.begin(fn);
}

/**
 * Keep the invocation alive until `promise` settles, without delaying the response. The work
 * starts when you create the promise. A rejection is logged, not thrown. On Cloudflare it works in
 * any handler, also outside a request, such as in a native Durable Object class. On other targets
 * it throws outside a request.
 */
export function waitUntil(promise: Promise<unknown>): void {
  const keeper = currentRequestScope() ?? serverApi();
  if (!keeper?.waitUntil) {
    throw outsideRequestError('waitUntil()');
  }
  keeper.waitUntil(promise);
}
