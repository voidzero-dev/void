/**
 * The request scope, on the server only.
 *
 * One scope exists per invocation: an HTTP request, cron run, queue batch, email,
 * WebSocket route event, Durable State call or workflow step. Void's entry points open it through
 * `withRuntimeEnv`, framework wrappers through `withFrameworkRequest`, and nested calls
 * (rewrites, fallbacks) reuse it. Request locals and `waitUntil()` from `request-local.ts`
 * read the same store through `globalThis`, so that module never imports this one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  onWorkerd,
  outsideRequestError,
  REQUEST_SCOPE_SYMBOL,
  REQUEST_SERVER_API_SYMBOL,
  requestResourcesOf,
} from './request-local.ts';
import type { RequestLocal, RequestScopeView, RequestServerApi } from './request-local.ts';
import { isPrerender } from './routing/prerender-context.ts';

/**
 * What keeps an invocation alive after its handler returns. `ExecutionContext` and
 * `DurableObjectState` both fit.
 */
export type WaitUntilHost = {
  waitUntil(promise: Promise<unknown>): void;
};

export type RuntimeRequestScope = RequestScopeView & {
  /**
   * Void handles the whole request, including D1 bookmarks, so `void/db` may read D1
   * through one replica-capable session for it. A framework's request reads the primary.
   * `db/session.ts` is the only reader.
   */
  sharesD1Session: boolean;
  /**
   * `void/db` keeps one connection pool for the request. False in `beginRequest()`, whose code may
   * enter a Durable Object's critical section: a query there on a connection opened before it
   * never gets its answer. Missing in a scope that an older version of Void opened, which shares
   * them.
   */
  sharesConnections?: boolean | undefined;
  /** The entry point's own `waitUntil`, where it has one. */
  host: WaitUntilHost | undefined;
  /** `waitUntil()` work that hasn't settled, so tests and prerendering can wait for it. */
  background: Set<Promise<void>>;
  /** Receives `waitUntil()` failures instead of the log. `void/testing` collects them. */
  onBackgroundError?: ((error: unknown) => void) | undefined;
};

/** Every field of the scope, the optional ones too. */
type CompleteRequestScope = {
  [Field in keyof Required<RuntimeRequestScope>]: RuntimeRequestScope[Field];
};

// Every copy of this module and of `request-local.ts` shares one store, under the key
// `request-local.ts` documents.
const shared = globalThis as {
  [REQUEST_SCOPE_SYMBOL]?: AsyncLocalStorage<RuntimeRequestScope>;
  [REQUEST_SERVER_API_SYMBOL]?: RequestServerApi;
};
shared[REQUEST_SCOPE_SYMBOL] ??= new AsyncLocalStorage<RuntimeRequestScope>();
const requestScopeStorage: AsyncLocalStorage<RuntimeRequestScope> = shared[REQUEST_SCOPE_SYMBOL];

function logBackgroundError(error: unknown): void {
  console.error('[void] waitUntil() work failed:', error);
}

/** Resolves once `promise` settles. A failure goes to `onError`. */
function settled(promise: Promise<unknown>, onError = logBackgroundError): Promise<void> {
  return Promise.resolve(promise).then(() => {}, onError);
}

function trackBackgroundWork(scope: RuntimeRequestScope, promise: Promise<unknown>): void {
  // workerd cancels a request's work once the response ends unless a `waitUntil` holds it. At
  // module scope there is none. Node targets need none: the server process keeps the work running.
  const keeper = scope.host ?? serverApi;
  if (!keeper.waitUntil && onWorkerd()) {
    throw outsideRequestError('waitUntil()');
  }
  const work = settled(promise, scope.onBackgroundError);
  scope.background.add(work);
  void work.then(() => scope.background.delete(work));
  keeper.waitUntil?.(work);
}

/** @internal Read a local without throwing outside a request. */
export function peekRequestLocal<T>(local: RequestLocal<T>): T | undefined {
  return requestScopeStorage.getStore() ? local.get() : undefined;
}

/** @internal The current scope, if any. */
export function getRequestScope(): RuntimeRequestScope | undefined {
  return requestScopeStorage.getStore();
}

function createScope(
  sharesD1Session: boolean,
  host: WaitUntilHost | undefined,
): RuntimeRequestScope {
  const scope: RuntimeRequestScope = {
    resources: new Map(),
    responseResources: new Map(),
    sharesD1Session,
    sharesConnections: true,
    host,
    background: new Set(),
    waitUntil: (promise) => trackBackgroundWork(scope, promise),
  };
  return scope;
}

/**
 * The scope `beginRequest()` opens inside `outer`. The type lists every field, so a new one doesn't
 * compile until it is decided here. A value in a request's resources decides with its
 * `RequestValueOwner`.
 */
function createInnerScope(outer: RuntimeRequestScope | undefined): RuntimeRequestScope {
  const scope: CompleteRequestScope = {
    // Dropped: who sent the request, and what was opened for it.
    resources: new Map(),
    sharesD1Session: false,
    sharesConnections: false,
    // Kept: the response being built.
    responseResources: outer ? requestResourcesOf(outer, 'response') : new Map(),
    // Kept: the invocation. Whoever waits for its work, such as a test's `run()`, waits for this
    // request's too.
    host: outer?.host,
    background: outer?.background ?? new Set(),
    onBackgroundError: outer?.onBackgroundError,
    waitUntil: (promise) => trackBackgroundWork(scope, promise),
    // Kept, and applied below: what an optional feature carries over, such as an app call's depth.
    passOn: outer?.passOn,
  };
  scope.passOn?.(scope.resources);
  return scope;
}

function beginNewRequest<T>(fn: () => T): T {
  return requestScopeStorage.run(createInnerScope(requestScopeStorage.getStore()), fn);
}

const serverApi: RequestServerApi = (shared[REQUEST_SERVER_API_SYMBOL] ??= {
  begin: beginNewRequest,
});

if (onWorkerd()) {
  // Only workerd has this module, so a static import would fail on every other target.
  (
    import('cloudflare:workers') as Promise<{
      waitUntil: (promise: Promise<unknown>) => void;
    }>
  )
    .then(({ waitUntil }) => {
      serverApi.waitUntil = (promise) => waitUntil(settled(promise));
    })
    .catch(() => {});
}

async function settleBackground(scope: RuntimeRequestScope): Promise<void> {
  // Work can start more work.
  while (scope.background.size > 0) {
    await Promise.all(scope.background);
  }
}

/** @internal Run `fn` as a new request, even inside another. */
export function openRequest<T>(fn: () => T, sharesD1Session: boolean, host?: WaitUntilHost): T {
  const scope = createScope(sharesD1Session, host);
  const result = requestScopeStorage.run(scope, fn);
  // The build moves on once a prerendered page returns, so the page's background work
  // finishes first. This covers Void's own pages, whose requests open here; work started while
  // the body streams, or in a framework's prerender, isn't waited for.
  if (result instanceof Promise && isPrerender()) {
    const pending: Promise<unknown> = result;
    return pending.then(async (value) => {
      await settleBackground(scope);
      return value;
    }) as T;
  }
  return result;
}

/**
 * @internal Run `fn` as a new request, even inside another, and wait for its
 * `waitUntil()` work. Rejects with `fn`'s error, else the first background failure.
 */
export async function runRequestToCompletion<T>(fn: () => T | Promise<T>): Promise<T> {
  const failures: Array<unknown> = [];
  const scope = createScope(true, undefined);
  scope.onBackgroundError = (error) => failures.push(error);
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await requestScopeStorage.run(scope, fn) };
  } catch (error) {
    outcome = { error };
  }
  await settleBackground(scope);
  if ('error' in outcome) {
    throw outcome.error;
  }
  if (failures.length > 0) {
    throw failures[0];
  }
  return outcome.value;
}
