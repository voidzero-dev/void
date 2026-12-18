/**
 * How the runtime's entry learns that a request is an app call (record 0105), before the header
 * boundary deletes the headers that say so. Three hops can deliver one:
 *
 * - Void platform dispatch, which checked the caller and route and set `Void-Caller-*`;
 * - the native `VoidAppCall` entrypoint (and `void/testing`), which checks the call against this
 *   app's own `callers` and hands it over in-process;
 * - on `void dev`, another app's dev server, whose `Void-Caller-*` headers this dev server checks
 *   against its own `callers`.
 */
import type { AppCallerGrant } from '@void/deploy-core';
import { ACCESS_IDENTITY_BINDING, VoidHeader } from '@void/edge';
import {
  APP_CALL_DEPTH_LIMIT,
  appCallErrorResponse,
  matchAppCallRoute,
  readAppCallDepth,
  readAppCallHeaders,
  readAppCallPerson,
} from '@void/edge/app-call';
import type { DeliveredAppCall } from '@void/edge/app-call';
import { getPath } from 'hono/utils/url';
import type { AppCallScope } from './state.ts';

/** The projects allowed to call this app, by their `callers` name, with the routes that name each. */
export type AppCallGate = Readonly<Record<string, AppCallerGrant>>;

// Every copy of the runtime shares one map, so the entrypoint and the Worker's fetch agree.
const IN_PROCESS_SYMBOL: unique symbol = Symbol.for('void.inProcessAppCalls.v1');
const shared = globalThis as { [IN_PROCESS_SYMBOL]?: WeakMap<Request, DeliveredAppCall> };
shared[IN_PROCESS_SYMBOL] ??= new WeakMap();
const inProcessCalls: WeakMap<Request, DeliveredAppCall> = shared[IN_PROCESS_SYMBOL];

/**
 * Checks a call from `caller` (a project in this app's `callers`: a native Worker name, or on
 * `void dev` the calling dev server's project) against `gate`, as dispatch checks a platform call.
 * Returns the call to deliver, with the depth this hop adds, or the refusal to answer with.
 */
export function admitAppCall(
  gate: AppCallGate | undefined,
  caller: string | null | undefined,
  request: Request,
  target: string,
): DeliveredAppCall | Response {
  const granted = Object.entries(gate ?? {}).find(([, grant]) => grant.project === caller);
  const depth = readAppCallDepth(request.headers) + 1;
  if (
    granted === undefined ||
    matchAppCallRoute(granted[1].routes, getPath(request)) === null ||
    depth > APP_CALL_DEPTH_LIMIT ||
    request.headers.get('upgrade')?.toLowerCase() === 'websocket'
  ) {
    return appCallErrorResponse('refused');
  }
  return { target, app: granted[0], depth, person: readAppCallPerson(request.headers) };
}

/** Hands `call` to the Worker's fetch with `request`, with no header a client could forge. */
export function deliverInProcessAppCall(request: Request, call: DeliveredAppCall): Request {
  const delivered = new Request(request);
  inProcessCalls.set(delivered, call);
  return delivered;
}

/**
 * What the runtime's entry records for a request. On a platform Worker dispatch has already
 * deleted every client copy of `Void-*` and `X-Void-Auth-*` (`__VOID_ACCESS_IDENTITY` `'2'` or
 * later), so the caller headers count when they name this project, and the person grant goes back
 * to dispatch with this app's own calls. On `void dev`, `devGate` checks a call from another dev
 * server and returns its refusal.
 */
export function enterAppCall(
  request: Request,
  env: Record<string, unknown>,
  devGate: AppCallGate | undefined,
): AppCallScope | Response {
  const inProcess = inProcessCalls.get(request);
  if (inProcess) {
    return { incoming: inProcess, outgoing: null };
  }
  const binding = env[ACCESS_IDENTITY_BINDING];
  if (binding !== undefined && binding !== '1') {
    const delivered = readAppCallHeaders(request.headers);
    const incoming = delivered?.target === env.__PROJECT_ID ? delivered : null;
    const grant = incoming ? null : request.headers.get(VoidHeader.PersonAuth.name);
    return { incoming, outgoing: grant ? { grant } : null };
  }
  const devCaller = devGate ? request.headers.get(VoidHeader.CallerProject.name) : null;
  if (devCaller !== null) {
    const admitted = admitAppCall(devGate, devCaller, request, '');
    return admitted instanceof Response ? admitted : { incoming: admitted, outgoing: null };
  }
  return { incoming: null, outgoing: null };
}
