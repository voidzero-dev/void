/**
 * The request scope, on the server only.
 *
 * One scope exists per invocation: an HTTP request, cron run, queue batch, email,
 * WebSocket message or Durable Object call. Void's entry points open it through
 * `withRuntimeEnv`, framework wrappers through `withFrameworkRequest`, and nested calls
 * (rewrites, fallbacks) reuse it. Request locals and `waitUntil()` from `request-local.ts`
 * reach it through `globalThis`, so that module never imports this one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { outsideRequestError, REQUEST_LOCAL_RUNTIME_SYMBOL } from './request-local.ts';
import type { RequestLocal, RequestLocalRuntime } from './request-local.ts';
import { isPrerender } from './routing/prerender-context.ts';

/**
 * What keeps an invocation alive after its handler returns. `ExecutionContext` and
 * `DurableObjectState` both fit.
 */
export type WaitUntilHost = {
  waitUntil(promise: Promise<unknown>): void;
};

export type RuntimeRequestScope = {
  resources: Map<object, unknown>;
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

/**
 * One process or isolate can evaluate this module more than once (Vite's SSR module
 * runner beside a bundled copy), so the store lives on `globalThis`. Change the key
 * when the scope's shape changes.
 */
const REQUEST_SCOPE_SYMBOL: unique symbol = Symbol.for('void.runtimeRequestScope.v3');
const shared = globalThis as {
  [REQUEST_SCOPE_SYMBOL]?: AsyncLocalStorage<RuntimeRequestScope>;
  [REQUEST_LOCAL_RUNTIME_SYMBOL]?: RequestLocalRuntime;
};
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

function requireScope(caller: string): RuntimeRequestScope {
  const scope = requestScopeStorage.getStore();
  if (!scope) {
    throw outsideRequestError(caller);
  }
  return scope;
}

function readLocal<T>(scope: RuntimeRequestScope, key: RequestLocal<T>, init: () => T): T {
  if (scope.resources.has(key)) {
    return scope.resources.get(key) as T;
  }
  const value = init();
  scope.resources.set(key, value);
  return value;
}

function waitUntil(promise: Promise<unknown>): void {
  const scope = requireScope('waitUntil()');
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

// Another copy of this module may have installed these first. Both share the store above.
shared[REQUEST_LOCAL_RUNTIME_SYMBOL] ??= {
  read: (caller, local, init) => readLocal(requireScope(caller), local, init),
  write: (caller, local, value) => {
    requireScope(caller).resources.set(local, value);
  },
  waitUntil,
};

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
  return { resources: new Map(), sharesD1Session, host, background: new Set() };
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
