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
import { AsyncLocalStorage } from 'node:async_hooks';
import { ACCESS_IDENTITY_BINDING, VoidHeader } from '@void/edge';
import {
  appCallErrorResponse,
  isWebSocketUpgrade,
  PERSON_GRANT_TTL_SECONDS,
  readAppCallHeaders,
} from '@void/edge/app-call';
import type { AppCallPerson, DeliveredAppCall } from '@void/edge/app-call';
import { devPerson } from '../auth/dispatch-access.ts';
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
 * A body's length in bytes, if workerd knows it. workerd sends it as `Content-Length`, and has it
 * only as an undocumented property, made for `console.log()`. The documented ways don't work:
 * `Response.json()` sets no `Content-Length` header to read, and reading ahead to see whether the
 * body ends holds the headers back until a stream's first part is ready.
 */
function knownLength(body: ReadableStream<unknown>): unknown {
  const key = Object.getOwnPropertySymbols(ReadableStream.prototype).find(
    ({ description }) => description === 'length',
  );
  return key && Object.getOwnPropertyDescriptor(ReadableStream.prototype, key)?.get?.call(body);
}

/** Reads `body` in larger parts than workerd's default of 4 KB, if it's a byte stream. */
function readParts(body: ReadableStream<unknown>) {
  try {
    const reader = body.getReader({ mode: 'byob' });
    return {
      read: () => reader.read(new Uint8Array(64 * 1024)),
      cancel: (reason: unknown) => reader.cancel(reason),
    };
  } catch {
    const reader = body.getReader();
    return { read: () => reader.read(), cancel: (reason: unknown) => reader.cancel(reason) };
  }
}

/**
 * The app's `response`, with its body read inside the current request. The server reads a body after
 * the request's handler returned, outside the request, so a stream's `pull()` or an async generator
 * would find no caller there: its `callApp()` would start again at depth 0, and for no user.
 *
 * Dev also keeps request-local state for anonymous visitors. Leave partial compressed files
 * untouched because workerd would try to decompress an incomplete stream on read.
 */
export function keepAppCallScope(scope: AppCallScope, response: Response, dev = false): Response {
  const { incoming, outgoing } = scope;
  const user = outgoing && ('grant' in outgoing || outgoing.person);
  const { body } = response;
  if (!body || response.webSocket || !(dev || incoming || user)) {
    return response;
  }
  const encoding = response.headers.get('content-encoding');
  if (
    encoding &&
    encoding.toLowerCase() !== 'identity' &&
    (response.status === 206 || response.headers.has('content-range'))
  ) {
    return response;
  }
  // A stream can have an expected length and still run user code in pull().
  const length = knownLength(body);
  // Not a pipe through a `TransformStream`. When the reader leaves, that calls the source's
  // `cancel()` outside the request, and an async generator's `finally` doesn't run.
  const inRequest = AsyncLocalStorage.snapshot();
  const parts = readParts(body);
  const kept = new ReadableStream(
    {
      ...(typeof length === 'bigint' || typeof length === 'number'
        ? { expectedLength: Number(length) }
        : {}),
      pull: (controller) =>
        inRequest(async () => {
          const { done, value } = await parts.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        }),
      cancel: (reason) => inRequest(() => parts.cancel(reason)),
    },
    { highWaterMark: 0 },
  );
  return new Response(kept, response);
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
