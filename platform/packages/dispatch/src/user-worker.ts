import type { RoutingEntry } from '@voidcloud/api/routing-records';
import type { Env } from './env.ts';

/**
 * Rebuild a `Request` with mutated headers, optionally under a new URL.
 * Handles the body-preservation cases we hit at three points in the fetch
 * handler (ingress header-strip, rewrite URL swap, post-ISR dispatch):
 *
 * - Body already consumed/locked: drop body and any stale framing headers
 *   (`content-length` / `transfer-encoding`) — some runtimes reject bodiless
 *   frames that still advertise a framing size.
 * - GET / HEAD: no body to forward; skip the body + duplex dance.
 * - Everything else: forward the streaming body with `duplex: 'half'`.
 *
 * `forwardCf` is false for an app call, whose `cf` the calling app set itself.
 */
export function rebuildRequest(
  request: Request,
  url: string,
  mutateHeaders: (headers: Headers) => void,
  forwardCf = true,
): Request {
  const headers = new Headers(request.headers);
  mutateHeaders(headers);
  // `cf` (country, colo, botManagement, tlsClientAuth, …) is populated by
  // the CF edge and read by user workers. A plain `new Request(url, init)`
  // does not propagate it; we have to thread it through init.cf explicitly.
  const cfProperties = forwardCf ? request.cf : undefined;
  // A new `Request` follows redirects by default, so `worker.fetch` would follow the app's own
  // `Location` here and drop its `Set-Cookie`. An incoming request says `manual`.
  const { redirect } = request;
  if (request.bodyUsed || request.body?.locked) {
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    return new Request(url, { method: request.method, headers, cf: cfProperties, redirect });
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    return new Request(url, { method: request.method, headers, cf: cfProperties, redirect });
  }
  return new Request(url, {
    method: request.method,
    headers,
    body: request.body,
    cf: cfProperties,
    redirect,
    // @ts-expect-error -- duplex required for streaming bodies in CF Workers
    duplex: 'half',
  });
}

/** The project's current Worker, with its plan limits. */
export function getWorker(env: Env, routing: Pick<RoutingEntry, 'workerName' | 'limits'>): Fetcher {
  if (routing.workerName === undefined) {
    throw new Error('Worker routing entry is missing a Worker name');
  }
  if (routing.limits) {
    return env.DISPATCH.get(routing.workerName, {}, { limits: routing.limits });
  }
  return env.DISPATCH.get(routing.workerName);
}

/**
 * The paths a project Worker reserves for Void, which no outside request may reach: `/__void/*`,
 * and `/__scheduled` and `/__queue`, where older SDK versions registered their triggers. Other
 * `__` prefixes (`/__nuxt_content`, `/__og-image__`) are app and framework paths. `path` must be
 * decoded as the Worker's router decodes it (Hono's `getPath`), where `/%5F%5Fvoid/queue` is
 * `/__void/queue`.
 */
export function isReservedWorkerPath(path: string): boolean {
  return (
    path === '/__void' ||
    path.startsWith('/__void/') ||
    // TODO: remove once all deployed workers use /__void/* paths. See #88
    path === '/__scheduled' ||
    path === '/__queue'
  );
}
