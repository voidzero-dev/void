/**
 * Raw runtime env resolution — framework-internal only.
 *
 * This module is NOT exported in package.json, so it cannot be imported
 * via "void/..." subpaths. Only framework modules can import it by relative path.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CLOUDFLARE_MODULE_ENV_SYMBOL,
  ENV_CONTEXT_SYMBOL,
  asEnv,
  readRuntimeEnv,
} from './current.ts';
import type { RuntimeEnv } from './current.ts';

export type { RuntimeEnv };

/** Prefixes for platform-internal bindings that must be hidden from user code. */
export const INTERNAL_BINDING_PREFIXES = ['__VOID_', '__PROJECT_'] as const;

/**
 * Framework bindings hidden from user code only while ISR is active, so a non-ISR
 * app keeps its own `ISR_CACHE`. Shared with the generated `c.env` filter.
 */
export const INTERNAL_BINDING_EXACT_NAMES = ['ISR_CACHE'] as const;

/** Only ISR builds stamp the `__VOID_ISR_DEPLOYMENT_ID` binding onto the raw env. */
export function isIsrActive(rawEnv: RuntimeEnv): boolean {
  const deploymentId = rawEnv.__VOID_ISR_DEPLOYMENT_ID;
  return deploymentId !== null && deploymentId !== undefined;
}

/**
 * One process or isolate can evaluate this module more than once: Vite's SSR module
 * runner keeps its own copy beside a package it leaves external, and a dependency
 * optimizer reload re-evaluates it while a request is in flight. Every copy must read
 * the env of the current request, so the store lives on `globalThis`, like
 * `authContext`. Two Void versions in one process share it: change the key when the
 * store shape changes. `current.ts` reads it there without importing `node:async_hooks`.
 */
const shared = globalThis as {
  [ENV_CONTEXT_SYMBOL]?: AsyncLocalStorage<RuntimeEnv>;
  [CLOUDFLARE_MODULE_ENV_SYMBOL]?: RuntimeEnv;
};
shared[ENV_CONTEXT_SYMBOL] ??= new AsyncLocalStorage<RuntimeEnv>();
export const envContext: AsyncLocalStorage<RuntimeEnv> = shared[ENV_CONTEXT_SYMBOL];

// Synchronous detection: navigator.userAgent is "Cloudflare-Workers" in workerd
// (default since compat date 2022-03-21). Only attempt the dynamic import when
// we know we're in workerd — avoids silent .catch() on Node/Bun/Deno.
if (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') {
  // Only env is consumed; avoid instantiating the Workers RPC exports as PromiseLike types.
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- Keep the shared runtime module synchronous for other targets and its importers.
  (import('cloudflare:workers') as Promise<{ env?: unknown }>)
    .then((mod) => {
      shared[CLOUDFLARE_MODULE_ENV_SYMBOL] = asEnv(mod.env) ?? undefined;
    })
    .catch(() => {});
}

/** Resolve raw env from AsyncLocalStorage, Nuxt globals, or CF module env. */
export function getRawRuntimeEnv(): RuntimeEnv {
  return (
    readRuntimeEnv() ??
    (() => {
      throw new Error(
        'env: Cloudflare env is unavailable. Use void runtime bindings inside Nuxt/SvelteKit/Analog server request handlers or Worker handlers.',
      );
    })()
  );
}

export { asEnv };
