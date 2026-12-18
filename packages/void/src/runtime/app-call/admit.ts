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
  readAppCallDepth,
  readAppCallPerson,
  stripAppCallClientHeaders,
} from '@void/edge/app-call';
import type { DeliveredAppCall } from '@void/edge/app-call';
import { deliverInProcessAppCall } from './entry.ts';

/**
 * Checks a call from `caller` (a project in this app's `callers`: a native Worker name, or on
 * `void dev` the calling dev server's project), its depth and that it isn't a WebSocket upgrade, as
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
  if (
    app === undefined ||
    depth > APP_CALL_DEPTH_LIMIT ||
    request.headers.get('upgrade')?.toLowerCase() === 'websocket'
  ) {
    return appCallErrorResponse('refused');
  }
  return { target, app, depth, person: readAppCallPerson(request.headers) };
}

/**
 * The native `VoidAppCall` entrypoint: admits a call from the Worker named `caller`, hands it to
 * `fetch` (the Worker's own) without the headers that name a client or the `cf` the calling Worker
 * set, and answers without the callee's `Set-Cookie`, since the caller never holds a session with
 * this app. Dispatch does the same on a platform.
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
  stripAppCallClientHeaders(headers);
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
