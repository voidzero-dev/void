/**
 * Sets everything that Void takes from `cloudflare:workers` before the Worker's entry runs: the
 * `waitUntil()` that works in any handler, and the env. Each copy of `request-local.ts` and
 * `env/raw.ts` also loads them with an `import()`, but a copy that a package loads during a request
 * can be used before that import is done. The Vite plugin adds this module to every Worker, so it
 * must not need `AsyncLocalStorage`.
 */
// oxlint-disable-next-line import/no-namespace -- a Worker can't start if its runtime lacks a named import.
import * as workers from 'cloudflare:workers';
import { asEnv, CLOUDFLARE_MODULE_ENV_SYMBOL } from './env/current.ts';
import type { RuntimeEnv } from './env/current.ts';
import { REQUEST_SERVER_API_SYMBOL } from './request-local.ts';
import type { RequestServerApi } from './request-local.ts';

const shared = globalThis as {
  [CLOUDFLARE_MODULE_ENV_SYMBOL]?: RuntimeEnv | undefined;
  [REQUEST_SERVER_API_SYMBOL]?: RequestServerApi;
};
(shared[REQUEST_SERVER_API_SYMBOL] ??= {}).waitUntil = workers.waitUntil;
shared[CLOUDFLARE_MODULE_ENV_SYMBOL] = asEnv(workers.env) ?? undefined;
