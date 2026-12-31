/**
 * Sets the `waitUntil()` that works in any handler before the Worker's entry runs. Each copy of
 * `request-local.ts` also loads it with an `import()`, but a copy that a package loads during a
 * request can be called before that import is done. The Vite plugin adds this module to every Worker,
 * so it must not need `AsyncLocalStorage`.
 */
// oxlint-disable-next-line import/no-namespace -- a Worker can't start if its runtime lacks a named import.
import * as workers from 'cloudflare:workers';
import { REQUEST_SERVER_API_SYMBOL } from './request-local.ts';
import type { RequestServerApi } from './request-local.ts';

const shared = globalThis as { [REQUEST_SERVER_API_SYMBOL]?: RequestServerApi };
(shared[REQUEST_SERVER_API_SYMBOL] ??= {}).waitUntil = workers.waitUntil;
