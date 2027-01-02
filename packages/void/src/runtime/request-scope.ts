/**
 * The request scope, on the server only.
 *
 * One scope exists per invocation: an HTTP request, cron run, queue batch, email,
 * WebSocket message or Durable Object call. Void's entry points open it through
 * `withRuntimeEnv`, framework wrappers through `withFrameworkRequest`, and nested calls
 * (rewrites, fallbacks) reuse it. Request locals and `waitUntil()` from `request-local.ts`
 * read the same store through `globalThis`, so that module never imports this one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { onWorkerd, readRequestResource, REQUEST_SCOPE_SYMBOL } from './request-local.ts';
import type { RequestLocal, RequestResources, RequestScopeView } from './request-local.ts';
import { isPrerender } from './routing/prerender-context.ts';

/**
 * What keeps an invocation alive after its handler returns. `ExecutionContext` and
 * `DurableObjectState` both fit.
 */
export type WaitUntilHost = {
  waitUntil(promise: Promise<unknown>): void;
};

/** The database pools opened inside one `storage.transaction()` callback of a Durable Object. */
type CriticalSection = {
  pools: RequestResources;
  closePools: Array<() => void>;
  ended: boolean;
  outer: CriticalSection | undefined;
};

export type RuntimeRequestScope = RequestScopeView & {
  criticalSection?: CriticalSection;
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
const shared = globalThis as { [REQUEST_SCOPE_SYMBOL]?: AsyncLocalStorage<RuntimeRequestScope> };
shared[REQUEST_SCOPE_SYMBOL] ??= new AsyncLocalStorage<RuntimeRequestScope>();
const requestScopeStorage: AsyncLocalStorage<RuntimeRequestScope> = shared[REQUEST_SCOPE_SYMBOL];

function trackBackgroundWork(scope: RuntimeRequestScope, promise: Promise<unknown>): void {
  // workerd cancels a request's work once the response ends unless its own `waitUntil` holds
  // it, so every entry point there passes one. Node targets have none: the server process
  // keeps the work running.
  if (!scope.host && onWorkerd()) {
    throw new Error(
      "waitUntil() can't keep this invocation alive: the entry point that opened the request " +
        "passed Void no execution context. This is a bug in Void's integration; please report it.",
    );
  }
  const work: Promise<void> = Promise.resolve(promise).then(
    () => {},
    (error: unknown) => {
      if (scope.onBackgroundError) {
        scope.onBackgroundError(error);
        return;
      }
      console.error('[void] waitUntil() work failed:', error);
    },
  );
  scope.background.add(work);
  void work.then(() => scope.background.delete(work));
  scope.host?.waitUntil(work);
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

async function settleBackground(scope: RuntimeRequestScope): Promise<void> {
  // Work can start more work.
  while (scope.background.size > 0) {
    await Promise.all(scope.background);
  }
}

/** @internal Read a database pool from the current critical section, else from the request. */
export function readRequestPool<T>(
  scope: RuntimeRequestScope,
  key: object,
  open: () => T,
  close: (pool: T) => void,
): T {
  let section = scope.criticalSection;
  // A query that the callback didn't await can run after the section ended.
  while (section?.ended) {
    section = section.outer;
  }
  return readRequestResource(section?.pools ?? scope.resources, key, () => {
    const pool = open();
    section?.closePools.push(() => close(pool));
    return pool;
  });
}

/**
 * @internal Use separate database pools inside each `storage.transaction()` callback. Until the
 * callback returns, workerd doesn't deliver data to reads that started before it. The drivers always
 * have a pending read, so a query on a connection opened before the callback would never resolve.
 */
export function separateTransactionPools(storage: DurableObjectStorage): void {
  const transaction = storage.transaction.bind(storage);
  storage.transaction = <T>(
    callback: (txn: DurableObjectTransaction) => Promise<T>,
  ): Promise<T> => {
    const scope = getRequestScope();
    if (!scope) {
      return transaction(callback);
    }
    const section: CriticalSection = {
      pools: new Map(),
      closePools: [],
      ended: false,
      outer: scope.criticalSection,
    };
    const run = async (txn: DurableObjectTransaction): Promise<T> => {
      try {
        // Await inside the scope: the callback can return a Drizzle query, which runs when awaited.
        return await callback(txn);
      } finally {
        section.ended = true;
        for (const closePool of section.closePools) {
          closePool();
        }
      }
    };
    return transaction((txn) =>
      requestScopeStorage.run({ ...scope, criticalSection: section }, run, txn),
    );
  };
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
