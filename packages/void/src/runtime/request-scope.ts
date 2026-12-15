/**
 * The request scope, on the server only.
 *
 * One scope exists per invocation: an HTTP request, cron run, queue batch, email,
 * WebSocket message or Durable Object call. Void's entry points open it through
 * `withRuntimeEnv`, framework wrappers through `withFrameworkRequest`, and nested calls
 * (rewrites, fallbacks) reuse it. Request locals from `request-local.ts` read it through
 * `globalThis`, so that module never imports this one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { outsideRequestError, REQUEST_LOCAL_RUNTIME_SYMBOL } from './request-local.ts';
import type { RequestLocal, RequestLocalRuntime } from './request-local.ts';

export type RuntimeRequestScope = {
  resources: Map<object, unknown>;
  /**
   * Void handles the whole request, including D1 bookmarks, so `void/db` may read D1
   * through one replica-capable session for it. A framework's request reads the primary.
   * `db/session.ts` is the only reader.
   */
  sharesD1Session: boolean;
};

/**
 * One process or isolate can evaluate this module more than once (Vite's SSR module
 * runner beside a bundled copy), so the store lives on `globalThis`. Change the key
 * when the scope's shape changes.
 */
const REQUEST_SCOPE_SYMBOL: unique symbol = Symbol.for('void.runtimeRequestScope.v2');
const shared = globalThis as {
  [REQUEST_SCOPE_SYMBOL]?: AsyncLocalStorage<RuntimeRequestScope>;
  [REQUEST_LOCAL_RUNTIME_SYMBOL]?: RequestLocalRuntime;
};
shared[REQUEST_SCOPE_SYMBOL] ??= new AsyncLocalStorage<RuntimeRequestScope>();
const requestScopeStorage: AsyncLocalStorage<RuntimeRequestScope> = shared[REQUEST_SCOPE_SYMBOL];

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

// Another copy of this module may have installed these first. Both share the store above.
shared[REQUEST_LOCAL_RUNTIME_SYMBOL] ??= {
  read: (caller, local, init) => readLocal(requireScope(caller), local, init),
  write: (caller, local, value) => {
    requireScope(caller).resources.set(local, value);
  },
};

/** @internal Read a local without throwing outside a request. */
export function peekRequestLocal<T>(local: RequestLocal<T>): T | undefined {
  return requestScopeStorage.getStore() ? local.get() : undefined;
}

/** @internal The current scope, if any. */
export function getRequestScope(): RuntimeRequestScope | undefined {
  return requestScopeStorage.getStore();
}

/** @internal Run `fn` as a new request, even inside another. */
export function openRequest<T>(fn: () => T, sharesD1Session: boolean): T {
  return requestScopeStorage.run({ resources: new Map(), sharesD1Session }, fn);
}
