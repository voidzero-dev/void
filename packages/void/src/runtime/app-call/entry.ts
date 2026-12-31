/**
 * How the runtime's entry learns that a request is an app call (record 0105), before the header
 * boundary deletes the headers that say so. Three hops can deliver one:
 *
 * - Void platform dispatch, which checked the caller and route and set `Void-Caller-*`;
 * - the native `VoidAppCall` entrypoint (and `void/testing`), which checks the call against this
 *   app's own `callers` (`admit.ts`) and hands it over in-process;
 * - on `void dev`, another app's dev server, whose call the dev entry checks (`dev-entry.ts`).
 *
 * Only the entry of an app with `apps` or `callers` passes `appCallEntry` to the runtime, so
 * a Worker without them carries none of this code. The checks an app makes itself live in
 * `admit.ts` and `dev-entry.ts`, which only an app with `callers` imports.
 */
import { ACCESS_IDENTITY_BINDING, VoidHeader } from '@void/edge';
import {
  appCallErrorResponse,
  isWebSocketUpgrade,
  PERSON_GRANT_TTL_SECONDS,
  readAppCallHeaders,
} from '@void/edge/app-call';
import type { AppCallPerson, DeliveredAppCall } from '@void/edge/app-call';
import { devPerson } from '../auth/dispatch-access.ts';
import { readBodyInRequest } from '../response-body.ts';
import { recordAppCallScope } from './state.ts';
import type { AppCallScope } from './state.ts';

/** What the entry found for a request, and the request to hand the app. */
export type EnteredAppCall = Readonly<{ scope: AppCallScope; request: Request }>;

/** The dev entry's check of a call from another dev server, or `null` for any other request. */
export type DevAppCallEntry = (request: Request) => EnteredAppCall | Response | null;

// Every copy of the runtime shares one map, so the entrypoint and the Worker's fetch agree. Made
// on first use, so a bundle that never calls into this module can drop it.
const IN_PROCESS_SYMBOL: unique symbol = /* @__PURE__ */ Symbol.for('void.inProcessAppCalls.v1');
function inProcessCalls(): WeakMap<Request, DeliveredAppCall> {
  const shared = globalThis as { [IN_PROCESS_SYMBOL]?: WeakMap<Request, DeliveredAppCall> };
  return (shared[IN_PROCESS_SYMBOL] ??= new WeakMap());
}

/** Hands `call` to the Worker's fetch with `request`, with no header a client could forge. */
export function deliverInProcessAppCall(request: Request, call: DeliveredAppCall): Request {
  const delivered = new Request(request);
  inProcessCalls().set(delivered, call);
  return delivered;
}

/**
 * What the runtime's entry records for a request. On a platform Worker dispatch has already
 * deleted every client copy of `Void-*` and `X-Void-Auth-*` (`__VOID_ACCESS_IDENTITY` `'2'` or
 * later), so the caller headers count when they name this project, and the person grant goes back
 * to dispatch with this app's own calls. On `void dev`, `enterDev` (`enterDevAppCall`) checks a
 * call from another dev server, and returns its refusal or the request stripped as dispatch would.
 *
 * Off a platform, this app's own calls can be for a person from now for as long as a grant lasts.
 */
export function enterAppCall(
  request: Request,
  env: Record<string, unknown>,
  enterDev: DevAppCallEntry | undefined,
  dev = false,
): EnteredAppCall | Response {
  const inProcess = inProcessCalls().get(request);
  if (inProcess) {
    return { scope: { incoming: inProcess, outgoing: null }, request };
  }
  const binding = env[ACCESS_IDENTITY_BINDING];
  if (binding !== undefined && binding !== '1') {
    const delivered = readAppCallHeaders(request.headers);
    const incoming = delivered?.target === env.__PROJECT_ID ? delivered : null;
    const grant = incoming ? null : request.headers.get(VoidHeader.PersonAuth.name);
    return { scope: { incoming, outgoing: grant ? { grant } : null }, request };
  }
  const devCall = enterDev?.(request);
  if (devCall) {
    return devCall;
  }
  // Bundled 1.21 senders read person directly, without checking endsAt or falling back
  // to the dev user once they see this outgoing scope.
  const endsAt = Date.now() + PERSON_GRANT_TTL_SECONDS * 1000;
  let verified: AppCallPerson | null = null;
  const outgoing = {
    endsAt,
    get person() {
      return Date.now() < endsAt ? (verified ?? (dev ? devPerson() : null)) : null;
    },
    set person(person: AppCallPerson | null) {
      verified ??= person;
    },
  };
  return { scope: { incoming: null, outgoing }, request };
}

/**
 * The app's `response`, or the route gate's refusal answered as dispatch answers its own, so
 * `callApp()` throws `AppCallError('refused')` on every host. Call it after the header boundary
 * strips the response, so only the gate can set `Void-App-Error` here.
 */
export function answerAppCall(
  scope: AppCallScope | null,
  response: Response,
  request: Request,
): Response {
  if (response.webSocket && !isWebSocketUpgrade(request)) {
    // A route opened one for a client that didn't ask. The runtime would throw and leave it open.
    response.webSocket.accept();
    response.webSocket.close(1000, 'The client did not ask for a WebSocket');
    return new Response('Upgrade Required', { status: 426, headers: { Upgrade: 'websocket' } });
  }
  if (scope?.routeGate !== 'refused') {
    return response;
  }
  void response.body?.cancel();
  return appCallErrorResponse('refused');
}

/**
 * The app's `response`, with its body read inside the current request. The server reads a body after
 * the request's handler returned, outside the request, so a stream's `pull()` or an async generator
 * would find no caller there: its `callApp()` would start again at depth 0, and for no user.
 *
 * Dev also keeps request-local state for anonymous visitors.
 */
export function keepAppCallScope(scope: AppCallScope, response: Response, dev = false): Response {
  const { incoming, outgoing } = scope;
  const user = outgoing && ('grant' in outgoing || outgoing.person);
  return dev || incoming || user ? readBodyInRequest(response) : response;
}

/**
 * The runtime entry's app-call steps: `enter` before the header boundary, `record` before the
 * app runs, `keep` with its response while the request is still open, and `answer` once the
 * boundary has stripped the response.
 */
export type AppCallEntry = Readonly<{
  enter: typeof enterAppCall;
  record: typeof recordAppCallScope;
  keep: typeof keepAppCallScope;
  answer: typeof answerAppCall;
}>;

export const appCallEntry: AppCallEntry = {
  enter: enterAppCall,
  record: recordAppCallScope,
  keep: keepAppCallScope,
  answer: answerAppCall,
};
