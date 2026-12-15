/**
 * The current request's raw runtime env, read without `node:async_hooks`, so a module that only
 * reads it, such as `getAccessIdentity()` in the root `void` entry, stays safe to load in a
 * browser bundle. `raw.ts` creates the AsyncLocalStorage behind `ENV_CONTEXT_SYMBOL` and runs
 * requests in it; this module only reads it. Framework-internal, like `raw.ts`.
 */

export type RuntimeEnv = Record<string, unknown>;

/** The `globalThis` key of the request env store. `raw.ts` documents why it is global. */
export const ENV_CONTEXT_SYMBOL: unique symbol = Symbol.for('void.envContext.v1');

let cloudflareEnv: RuntimeEnv | undefined;

// Synchronous detection: navigator.userAgent is "Cloudflare-Workers" in workerd
// (default since compat date 2022-03-21). Only attempt the dynamic import when
// we know we're in workerd — avoids silent .catch() on Node/Bun/Deno and browsers.
const isWorkerd = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';

if (isWorkerd) {
  // Only env is consumed; avoid instantiating the Workers RPC exports as PromiseLike types.
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- Keep the shared runtime module synchronous for other targets and its importers.
  (import('cloudflare:workers') as Promise<{ env?: unknown }>)
    .then((mod) => {
      cloudflareEnv = asEnv(mod.env) ?? undefined;
    })
    .catch(() => {});
}

export function asEnv(value: unknown): RuntimeEnv | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  if ('then' in value && typeof (value as { then?: unknown }).then === 'function') {
    return null;
  }
  return value as RuntimeEnv;
}

function getNuxtEnv(): RuntimeEnv | null {
  return asEnv((globalThis as RuntimeEnv & { __env__?: unknown }).__env__);
}

type EnvStore = { getStore(): RuntimeEnv | undefined };

/** The env from the request scope, Nuxt globals, or the CF module env; `null` when there is none. */
export function readRuntimeEnv(): RuntimeEnv | null {
  const store = (globalThis as { [ENV_CONTEXT_SYMBOL]?: EnvStore })[ENV_CONTEXT_SYMBOL];
  return store?.getStore() ?? getNuxtEnv() ?? cloudflareEnv ?? null;
}
