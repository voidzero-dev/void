/**
 * The check a Void app makes itself on who is calling (record 0105), where no dispatch stands in
 * front of it: in the native `VoidAppCall` entrypoint, and on `void dev`. Which route may run the
 * call is the route gate's to decide (`route-gate.ts`), from the handler the router matched. Only
 * an app with `callers` imports this, so a Worker without them carries none of this code.
 */
import type { AppCallGate } from '@void/deploy-core';
import {
  APP_CALL_DEPTH_LIMIT,
  appCallErrorResponse,
  isWebSocketUpgrade,
  readAppCallDepth,
  readAppCallPerson,
  stripAppCallRequestHeaders,
} from '@void/edge/app-call';
import type { DeliveredAppCall } from '@void/edge/app-call';
import { deliverInProcessAppCall } from './entry.ts';

/**
 * Checks a call from `caller` (a project in this app's `callers`: a native Worker name, or on
 * `void dev` the calling dev server's project), its depth and that a WebSocket is for nobody, as
 * dispatch does on a platform. Returns the call to deliver, with the depth this hop adds, or the
 * refusal to answer with.
 */
export function admitAppCall(
  callers: AppCallGate['callers'],
  caller: string | null | undefined,
  request: Request,
  target: string,
): DeliveredAppCall | Response {
  const app = Object.entries(callers).find(([, { project }]) => project === caller)?.[0];
  const depth = readAppCallDepth(request.headers) + 1;
  const person = readAppCallPerson(request.headers);
  if (
    app === undefined ||
    depth > APP_CALL_DEPTH_LIMIT ||
    (person && isWebSocketUpgrade(request))
  ) {
    return appCallErrorResponse('refused');
  }
  return { target, app, depth, person };
}

/**
 * The native `VoidAppCall` entrypoint: admits a call from the Worker named `caller` and hands it to
 * `fetch` (the Worker's own). As dispatch does on a platform, the callee gets no client address,
 * cookie or Access header the calling Worker sent (`stripAppCallRequestHeaders`), nor the `cf` it
 * set, and the caller gets no `Set-Cookie`, since it never holds a session with this app. The
 * person travels in the admitted call, which the Worker's entry reads in-process.
 */
export async function serveAppCall(
  callers: AppCallGate['callers'],
  caller: string | undefined,
  request: Request,
  fetch: (request: Request) => Promise<Response>,
): Promise<Response> {
  const call = admitAppCall(callers, caller, request, '');
  if (call instanceof Response) {
    return call;
  }
  const headers = new Headers(request.headers);
  stripAppCallRequestHeaders(headers);
  // A new Request from the URL, not from `request`, which would copy its `cf`.
  const bare = new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
  });
  const response = await fetch(deliverInProcessAppCall(bare, call));
  const answer = new Response(response.body, response);
  answer.headers.delete('Set-Cookie');
  return answer;
}
