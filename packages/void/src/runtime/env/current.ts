/**
 * The current request's raw runtime env, read without `node:async_hooks`, so a module that only
 * reads it, such as `getAccessIdentity()` in the root `void` entry, stays safe to load in a
 * browser bundle. `raw.ts` creates the AsyncLocalStorage behind `ENV_CONTEXT_SYMBOL` and runs
 * requests in it; this module only reads it. Framework-internal, like `raw.ts`.
 */

export type RuntimeEnv = Record<string, unknown>;

/** The `globalThis` key of the request env store. `raw.ts` documents why it is global. */
export const ENV_CONTEXT_SYMBOL: unique symbol = Symbol.for('void.envContext.v1');

/**
 * The `globalThis` key of the env that workerd exports from `cloudflare:workers`. `raw.ts` imports
 * that module and fills the slot; importing it here would break a browser build of `void`, which
 * cannot resolve `cloudflare:workers`.
 */
export const CLOUDFLARE_MODULE_ENV_SYMBOL: unique symbol = Symbol.for(
  'void.cloudflareModuleEnv.v1',
);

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

type EnvGlobals = {
  [ENV_CONTEXT_SYMBOL]?: { getStore(): RuntimeEnv | undefined };
  [CLOUDFLARE_MODULE_ENV_SYMBOL]?: RuntimeEnv;
};

/** The env from the request scope, Nuxt globals, or the CF module env; `null` when there is none. */
export function readRuntimeEnv(): RuntimeEnv | null {
  const shared = globalThis as EnvGlobals;
  return (
    shared[ENV_CONTEXT_SYMBOL]?.getStore() ??
    getNuxtEnv() ??
    shared[CLOUDFLARE_MODULE_ENV_SYMBOL] ??
    null
  );
}
