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
import { REQUEST_SCOPE_SYMBOL } from './request-local.ts';
import type { RequestLocal, RequestScopeView } from './request-local.ts';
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

/**
 * Nuxt's handler has no `ctx` to pass, so workerd's request-bound `waitUntil` serves it.
 * Node targets have neither: the server process keeps the work running.
 */
let platformWaitUntil: ((promise: Promise<unknown>) => void) | undefined;
if (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') {
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- Keep this runtime module synchronous for other targets.
  (import('cloudflare:workers') as Promise<{ waitUntil?: (promise: Promise<unknown>) => void }>)
    .then((mod) => {
      platformWaitUntil = mod.waitUntil;
    })
    .catch(() => {});
}

function trackBackgroundWork(scope: RuntimeRequestScope, promise: Promise<unknown>): void {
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
  if (scope.host) {
    scope.host.waitUntil(work);
  } else {
    platformWaitUntil?.(work);
  }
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

/** @internal Run `fn` as a new request, even inside another. */
export function openRequest<T>(fn: () => T, sharesD1Session: boolean, host?: WaitUntilHost): T {
  const scope = createScope(sharesD1Session, host);
  const result = requestScopeStorage.run(scope, fn);
  // The build moves on once a prerendered page returns, so the page's background work
  // finishes first.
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
