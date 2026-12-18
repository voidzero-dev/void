/**
 * The check a Void app makes itself on a call from another app (record 0105), where no dispatch
 * stands in front of it: in the native `VoidAppCall` entrypoint, and on `void dev`. Only an app
 * with `callers` imports it, so a Worker without them carries none of this code.
 */
import type { AppCallGate } from '@void/deploy-core';
import {
  APP_CALL_DEPTH_LIMIT,
  appCallErrorResponse,
  matchAppCallRoute,
  readAppCallDepth,
  readAppCallPerson,
} from '@void/edge/app-call';
import type { DeliveredAppCall } from '@void/edge/app-call';
import { getPath } from 'hono/utils/url';

/**
 * Checks a call from `caller` (a project in this app's `callers`: a native Worker name, or on
 * `void dev` the calling dev server's project) against `gate`, as dispatch checks a platform call.
 * Returns the call to deliver, with the depth this hop adds, or the refusal to answer with.
 */
export function admitAppCall(
  gate: AppCallGate,
  caller: string | null | undefined,
  request: Request,
  target: string,
): DeliveredAppCall | Response {
  const app = Object.entries(gate.callers).find(([, { project }]) => project === caller)?.[0];
  const depth = readAppCallDepth(request.headers) + 1;
  if (
    app === undefined ||
    matchAppCallRoute(
      gate.appCallRoutes,
      { method: request.method, pathname: getPath(request) },
      app,
    ) === null ||
    depth > APP_CALL_DEPTH_LIMIT ||
    request.headers.get('upgrade')?.toLowerCase() === 'websocket'
  ) {
    return appCallErrorResponse('refused');
  }
  return { target, app, depth, person: readAppCallPerson(request.headers) };
}
