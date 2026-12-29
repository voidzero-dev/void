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
  REQUEST_SCOPE_SYMBOL,
  REQUEST_SERVER_API_SYMBOL,
  waitUntilOutsideRequestError,
} from './request-local.ts';
import type {
  RequestLocal,
  RequestResources,
  RequestScopeView,
  RequestServerApi,
} from './request-local.ts';
import { readBodyInRequest } from './response-body.ts';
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
   * Where a call of the app to itself (`openLocalRequest()`) finds what it shares with its caller.
   * Missing in any other request, which keeps both in `resources`.
   */
  shared?: { d1Sessions: RequestResources; connections: RuntimeRequestScope };
  /**
   * Closes the database connections that this request opened. Only a call of the app to itself has
   * it: many can run in one invocation, and workerd allows few connections at once. The connections
   * of any other request close after a second without a query.
   */
  connectionClosers?: Array<() => void>;
  /**
   * Void handles the whole request, including D1 bookmarks, so `void/db` may read D1
   * through one replica-capable session for it. A framework's request reads the primary.
   * `db/session.ts` is the only reader.
   */
  sharesD1Session: boolean;
  /** The entry point's own `waitUntil`, where it has one. */
  host: WaitUntilHost | undefined;
  /** `waitUntil()` work that hasn't settled, so tests and prerendering can wait for it. */
  background: Set<Promise<void>>;
  /** Receives `waitUntil()` failures instead of the log. `void/testing` collects them. */
  onBackgroundError?: (error: unknown) => void;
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
    throw waitUntilOutsideRequestError();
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
    sharesD1Session,
    host,
    background: new Set(),
    waitUntil: (promise) => trackBackgroundWork(scope, promise),
  };
  return scope;
}

const serverApi: RequestServerApi = (shared[REQUEST_SERVER_API_SYMBOL] ??= {});

/**
 * @internal Lets every copy of Void begin requests with `beginRequest()`. Only the app's version may
 * call it, because the `void/db` it brings has to treat `startedByApp` requests as its docs say.
 */
export function allowBeginRequest(): void {
  serverApi.begin = (fn) =>
    requestScopeStorage.run({ ...createScope(false, undefined), startedByApp: true }, fn);
}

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
 * @internal Run `fn` as the request of a call the app makes to itself with `fetch` from
 * `void/client`. It has its own signed-in user and request locals. It still shares the caller's D1
 * session, so each reads what the other wrote, and the caller waits for its `waitUntil()` work.
 *
 * An app can keep the user in a connection's settings, so it uses the caller's database connection
 * only with `sharesConnection`. Otherwise it has its own, which closes when the call has ended: its
 * response was read, and its `waitUntil()` work is done.
 */
export async function openLocalRequest(
  fn: () => Promise<Response>,
  sharesConnection: boolean,
): Promise<Response> {
  const caller = getRequestScope();
  const scope = createScope(true, caller);
  const closers: Array<() => void> = (scope.connectionClosers = []);
  if (caller?.onBackgroundError) {
    scope.onBackgroundError = caller.onBackgroundError;
  }
  // A request that `beginRequest()` started shares no connections, not even with itself.
  if (caller && !caller.startedByApp) {
    scope.sharesD1Session = caller.sharesD1Session;
    scope.shared = {
      d1Sessions: caller.shared?.d1Sessions ?? caller.resources,
      connections: sharesConnection ? (caller.shared?.connections ?? caller) : scope,
    };
  }
  const end = () => {
    void settleBackground(scope).then(() => {
      for (const close of closers) {
        close();
      }
    });
  };
  return requestScopeStorage.run(scope, async () => {
    try {
      return readBodyInRequest(await fn(), end);
    } catch (error) {
      end();
      throw error;
    }
  });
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
