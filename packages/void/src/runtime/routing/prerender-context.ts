import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Marks the requests a build-time prerender runner sends, on every target.
 *
 * The Cloudflare runner sets the `__VOID_PRERENDER` binding, which the worker entry
 * hides from `c.env`. The Node runner calls the built app in its own process with no
 * env. Both enter this scope instead, so render code has one place to ask.
 *
 * The Node runner and the app it imports can each load a copy of this module, so
 * the store lives on `globalThis`. Change the key when the store shape changes.
 */
const PRERENDER_CONTEXT_SYMBOL: unique symbol = Symbol.for('void.prerenderContext.v1');
const shared = globalThis as { [PRERENDER_CONTEXT_SYMBOL]?: AsyncLocalStorage<true> };
shared[PRERENDER_CONTEXT_SYMBOL] ??= new AsyncLocalStorage<true>();
const prerenderContext: AsyncLocalStorage<true> = shared[PRERENDER_CONTEXT_SYMBOL];

/** Run `fn` as a build-time prerender request. */
export function withPrerender<T>(fn: () => T): T {
  return prerenderContext.run(true, fn);
}

/** Whether the current request comes from a build-time prerender runner. */
export function isPrerender(): boolean {
  return prerenderContext.getStore() === true;
}
