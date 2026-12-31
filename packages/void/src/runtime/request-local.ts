/**
 * Request-scoped state and background work, as app code sees them.
 *
 * Page modules import from `void` beside their loaders, so this module also loads in the
 * browser. It has no static imports, and loads `cloudflare:workers` only in a Worker. It reads what
 * `request-scope.ts` keeps on `globalThis`. Only that server-only module opens a request, so without
 * it there is none.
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
 * `no_global_navigator`.
 */
export function onWorkerd(): boolean {
  return (
    (globalThis as { Cloudflare?: { compatibilityFlags?: object } }).Cloudflare
      ?.compatibilityFlags !== undefined
  );
}

/** @internal What every copy of this module reads from the current scope. */
export type RequestResources = Map<object, unknown>;

/** @internal What every copy of this module uses from the current scope. */
export type RequestScopeView = {
  resources: RequestResources;
  /**
   * Whether app code started this request with `beginRequest()`. Missing when Void started it, also
   * an older version of Void.
   */
  startedByApp?: true;
  /** Tracks `promise` for this request and hands it to the entry point's `waitUntil`. */
  waitUntil(promise: Promise<unknown>): void;
};

type ScopeStore = { getStore(): RequestScopeView | undefined };

/**
 * @internal The `globalThis` key of {@link RequestServerApi}. The first copy of Void that has it
 * creates it for every copy, so only add optional fields.
 */
export const REQUEST_SERVER_API_SYMBOL: unique symbol = Symbol.for('void.requestServerApi.v1');

/** @internal What this module needs on a server, and can't import because it also loads in browsers. */
export type RequestServerApi = {
  /**
   * Runs `fn` as a new, empty request. Missing until `request-support.ts` of the app's version of
   * Void sets it, and always missing in an app on void 1.22 or older. That `void/db` keeps one
   * connection for the whole request, where a query in a Durable Object's critical section never gets
   * its answer.
   */
  begin?: (<T>(fn: () => T) => T) | undefined;
  /** Cloudflare's own `waitUntil`, which works in any handler. Only workerd has it. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
};

function serverApi(): RequestServerApi | undefined {
  return (globalThis as { [REQUEST_SERVER_API_SYMBOL]?: RequestServerApi })[
    REQUEST_SERVER_API_SYMBOL
  ];
}

/**
 * The error for a request local or background work with no request running. `fix` says what to do at
 * the top of a file. `exception` continues the list of what Void begins a request for.
 */
function outsideRequestError(caller: string, fix: string, exception = ''): Error {
  return new Error(
    `${caller} ran outside a request. ${fix} Void begins one for an HTTP request, cron run, queue ` +
      `batch, email, WebSocket route event, Durable State call or workflow step${exception}. In ` +
      'tests, call it inside testEnv.run().',
  );
}

function currentScope(): RequestScopeView | undefined {
  return (globalThis as { [REQUEST_SCOPE_SYMBOL]?: ScopeStore })[REQUEST_SCOPE_SYMBOL]?.getStore();
}

/** @internal This request's resources, or `undefined` outside a request. */
export function currentRequestResources(): RequestResources | undefined {
  return currentScope()?.resources;
}

function requireScope(caller: string): RequestScopeView {
  const scope = currentScope();
  if (!scope) {
    throw outsideRequestError(
      caller,
      'Call it inside a handler, not at the top of a file.',
      ', but not for a native Durable Object class. Begin one there with beginRequest() from void',
    );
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

/** Create a value that lives for one request. Declare it once, at module scope. */
export function requestLocal<T>(init: () => T): RequestLocal<T> {
  return createRequestLocal(init);
}

/**
 * @internal The request local that every copy of Void shares through `handle` on `globalThis`. The
 * first copy creates the handle, and void 1.16 keeps its requests in a store of its own, so the
 * `get()` of its handle finds no request here. Only use the handle as the key of the value, which is
 * all it is in every later version too.
 */
export function sharedRequestLocal<T>(handle: RequestLocal<T>, init: () => T): RequestLocal<T> {
  return createRequestLocal(init, handle);
}

function createRequestLocal<T>(init: () => T, key?: RequestLocal<T>): RequestLocal<T> {
  const local: RequestLocal<T> = {
    get() {
      return readRequestResource(requireScope('requestLocal.get()').resources, key ?? local, init);
    },
    set(value) {
      requireScope('requestLocal.set()').resources.set(key ?? local, value);
    },
  };
  return local;
}

/** What `beginRequest()` returns for a function that returns `T`. */
export type BeginRequestResult<T> = T extends { then: (...args: never) => unknown }
  ? Promise<Awaited<T>>
  : T;

/**
 * Starts what app code returned while its request runs. A Drizzle query only runs once something
 * calls its `then()`, and that would be the caller, in another request or none.
 */
function startResult<T>(result: T): BeginRequestResult<T> {
  const { then } = (result ?? {}) as Partial<PromiseLike<unknown>>;
  return (
    typeof then === 'function'
      ? new Promise((resolve, reject) => {
          // A getter may start the work, so `then` is only read once.
          then.call(result as PromiseLike<unknown>, resolve, reject);
        })
      : result
  ) as BeginRequestResult<T>;
}

/**
 * Runs `fn` in a request and returns what it returns. In a request that Void started, that is the
 * same request. Anywhere else, such as in a native Durable Object class, `fn` gets a new, empty one,
 * also inside another `beginRequest()` there: an object can open a WebSocket in one and begin one for
 * each message, while the first still runs.
 *
 * A promise, or a query that runs once it's awaited, comes back as a promise of its result, and runs
 * in the request. Anything else comes back at once.
 */
export function beginRequest<T>(fn: () => T): BeginRequestResult<T> {
  const scope = currentScope();
  if (scope && !scope.startedByApp) {
    return startResult(fn());
  }
  const begin = serverApi()?.begin;
  if (!begin) {
    throw new Error(
      "beginRequest() needs Void's server runtime, which isn't loaded here. A Worker with its own " +
        'entry needs the nodejs_als or nodejs_compat flag. In tests, call it inside testEnv.run(). ' +
        'If a dependency calls it, the app may need a newer version of void.',
    );
  }
  return begin(() => startResult(fn()));
}

/**
 * @internal Passes `keep` a promise that resolves once `promise` settles, and returns it. A failure
 * goes to `onError`. A Drizzle query runs each time something calls its `then()`, so that only happens
 * after `keep` has taken the work. If `keep` throws, the query hasn't run, and the caller can await it.
 */
export function keepWork(
  keep: (work: Promise<void>) => void,
  promise: Promise<unknown>,
  onError: (error: unknown) => void = logBackgroundError,
): Promise<void> {
  let start: (() => void) | undefined;
  const work = new Promise<void>((resolve) => {
    start = () => resolve(Promise.resolve(promise).then(() => {}, onError));
  });
  keep(work);
  start?.();
  return work;
}

function logBackgroundError(error: unknown): void {
  console.error('[void] waitUntil() work failed:', error);
}

/**
 * Every copy of this module loads Cloudflare's `waitUntil` for itself, so a dependency that bundles
 * `void/handler` needs nothing from the app's version of Void. They share it, because a handler can
 * load a copy and call it before that copy has loaded it. `cloudflare-wait-until.ts` sets it before
 * the first request in a Worker that this version of the Vite plugin builds.
 */
const cloudflareWorkers: { specifier: string; api: RequestServerApi } =
  /* @__PURE__ */ loadCloudflareWaitUntil();

function loadCloudflareWaitUntil(): typeof cloudflareWorkers {
  // Only workerd has this module. A bundler for the browser fails on an import that names it, even on
  // a branch that never runs there. A minifier puts a constant back into the import, but not a field
  // of an object that this function returns.
  const workers = {
    specifier: 'cloudflare:workers',
    api: ((globalThis as { [REQUEST_SERVER_API_SYMBOL]?: RequestServerApi })[
      REQUEST_SERVER_API_SYMBOL
    ] ??= {}),
  };
  if (onWorkerd()) {
    (import(/* @vite-ignore */ workers.specifier) as Promise<Pick<RequestServerApi, 'waitUntil'>>)
      .then(({ waitUntil }) => {
        workers.api.waitUntil = waitUntil;
      })
      .catch(() => {});
  }
  return workers;
}

/** @internal Cloudflare's own `waitUntil`, for where no entry point's is known. Throws without one. */
export function requireCloudflareWaitUntil(): (work: Promise<void>) => void {
  const { waitUntil: keep } = cloudflareWorkers.api;
  if (!keep) {
    throw outsideRequestError(
      'waitUntil()',
      'Call it inside a handler. At the top of a file, start the promise without waitUntil().',
    );
  }
  return keep;
}

/**
 * Keep the invocation alive until `promise` settles, without delaying the response. The work
 * starts when you create the promise. A rejection is logged, not thrown. On Cloudflare it works in
 * any handler, also outside a request, such as in a native Durable Object class. On other targets
 * it throws outside a request.
 */
export function waitUntil(promise: Promise<unknown>): void {
  const scope = currentScope();
  if (scope) {
    scope.waitUntil(promise);
  } else {
    void keepWork(requireCloudflareWaitUntil(), promise);
  }
}
