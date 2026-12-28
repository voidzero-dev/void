/**
 * How void 1.21 keeps a request, copied from the published package. An app can load that version
 * beside this one when a dependency brings its own.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type OldRequestScope = {
  resources: Map<object, unknown>;
  sharesD1Session: boolean;
  host: undefined;
  background: Set<Promise<void>>;
  waitUntil(promise: Promise<unknown>): void;
};

const REQUEST_SCOPE = Symbol.for('void.runtimeRequestScope.v3');
const shared = globalThis as { [REQUEST_SCOPE]?: AsyncLocalStorage<OldRequestScope> };
shared[REQUEST_SCOPE] ??= new AsyncLocalStorage();
const requests: AsyncLocalStorage<OldRequestScope> = shared[REQUEST_SCOPE];

/** What its entry points do for a request. */
export function openRequest<T>(fn: () => T): T {
  return requests.run(
    {
      resources: new Map(),
      sharesD1Session: true,
      host: undefined,
      background: new Set(),
      waitUntil: () => {},
    },
    fn,
  );
}
