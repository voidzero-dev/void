/**
 * App-to-app calls through dispatch (record 0105): the person grant dispatch adds to a caller's
 * request, and the delivery a caller's `__VOID_APP_*` binding reaches through `AppCallDispatcher`.
 */
import { hmacKey } from '@void/deploy-core/async';
import { VoidHeader } from '@void/edge';
import {
  APP_CALL_DEPTH_LIMIT,
  appCallErrorResponse,
  decodePersonGrant,
  encodePersonGrant,
  isWebSocketUpgrade,
  matchAppCallRoute,
  PERSON_GRANT_TTL_SECONDS,
  readAppCallDepth,
  setAppCallHeaders,
  stripAppCallRequestHeaders,
} from '@void/edge/app-call';
import type {
  AppCallBindingProps,
  AppCallErrorCode,
  AppCallPerson,
  PersonGrant,
} from '@void/edge/app-call';
import { stripAtVoidEdge } from '@void/edge/void-header-strip';
import { platformProjectHostname, readPlatformApplication } from '@void/platform';
import { readPersonGrantKey } from '@voidcloud/api/person-grant-key';
import { platformDisabled } from '@voidcloud/api/platform-gate';
import { readRoutingEntry } from '@voidcloud/api/routing-records';
import { getPath } from 'hono/utils/url';
import type { ProjectAccessIdentity } from './access.ts';
import type { Env } from './env.ts';
import { recordRequest, sendUsageEvent } from './metering.ts';
import { isProjectSuspended } from './project-suspension.ts';
import { getWorker, isReservedWorkerPath, rebuildRequest } from './user-worker.ts';

/** Clock skew allowed for a grant's `iat`, as for Access tokens. */
const GRANT_IAT_SKEW_SECONDS = 30;

const encoder = new TextEncoder();

/**
 * A person grant for a request dispatch verified with Access, for `projectId`. `null` when the
 * token carried no email, or the API hasn't stored the grant key yet: the request then goes on
 * without one, and its app calls go as the app alone.
 */
export async function issuePersonGrant(
  env: Pick<Env, 'ROUTING'>,
  projectId: string,
  identity: ProjectAccessIdentity,
  now: number = Date.now(),
): Promise<string | null> {
  if (!identity.email) {
    return null;
  }
  const key = await readPersonGrantKey(env.ROUTING);
  if (!key) {
    console.error('[app-call] the person grant key is missing; no grant issued');
    return null;
  }
  const iat = Math.floor(now / 1000);
  const grant: PersonGrant = {
    v: 1,
    project: projectId,
    email: identity.email,
    sub: identity.sub,
    name: identity.name,
    iat,
    exp: iat + PERSON_GRANT_TTL_SECONDS,
  };
  const payload = encoder.encode(JSON.stringify(grant));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(key, 'sign'), payload);
  return encodePersonGrant(grant, new Uint8Array(mac));
}

/**
 * The person a grant names, when its MAC verifies, it hasn't expired and it was issued for
 * `caller`. `undefined` when the grant fails any of those, so the call is refused.
 */
export async function verifyPersonGrant(
  env: Pick<Env, 'ROUTING'>,
  token: string,
  caller: string,
  now: number = Date.now(),
): Promise<AppCallPerson | undefined> {
  const decoded = decodePersonGrant(token);
  const key = decoded ? await readPersonGrantKey(env.ROUTING) : null;
  if (!decoded || !key) {
    return undefined;
  }
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(key, 'verify'),
    decoded.mac,
    decoded.payload,
  );
  const { grant } = decoded;
  const seconds = now / 1000;
  if (
    !valid ||
    grant.project !== caller ||
    grant.exp <= seconds ||
    grant.iat > seconds + GRANT_IAT_SKEW_SECONDS
  ) {
    return undefined;
  }
  return { email: grant.email, sub: grant.sub, name: grant.name };
}

type AppCallOutcome = Readonly<{
  result: 'delivered' | AppCallErrorCode;
  reason: string;
  route?: string | undefined;
  status?: number | undefined;
}>;

/**
 * One log line per app call, in the Worker logs beside dispatch's other request outcomes. It names
 * the person by `sub`, never by email.
 */
function logAppCall(
  props: AppCallBindingProps,
  person: AppCallPerson | null,
  outcome: AppCallOutcome,
): void {
  console.log('[app-call]', {
    caller: props.caller,
    target: props.target.projectId,
    route: outcome.route ?? null,
    person: person ? (person.sub ?? 'present') : null,
    result: outcome.result,
    reason: outcome.reason,
    ...(outcome.status !== undefined ? { status: outcome.status } : {}),
  });
}

/**
 * Delivers an app call to the callee's current production deployment, after the same checks as
 * public traffic, in the record's order. A failed check is answered here, so the callee never
 * runs; a refusal from the callee's own route gate is answered as one of dispatch's own.
 * `props` come from the binding the platform injected into the caller, never from the request.
 */
export async function deliverAppCall(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  props: AppCallBindingProps,
): Promise<Response> {
  const startTime = Date.now();
  // Dispatch's own answer to a call it refused or couldn't deliver. The callee never ran.
  const refuse = (
    code: AppCallErrorCode,
    reason: string,
    route?: string,
    person: AppCallPerson | null = null,
  ) => {
    logAppCall(props, person, { result: code, reason, route });
    return appCallErrorResponse(code);
  };
  if (
    env.PLATFORM_TRAFFIC_STATE === 'staging' ||
    env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
    (await platformDisabled(env))
  ) {
    return refuse('unavailable', 'maintenance');
  }
  if (await isProjectSuspended(env, props.caller)) {
    return refuse('refused', 'caller_suspended');
  }
  // Always the production key: a preview never receives app calls.
  const routingRaw = await env.ROUTING.get(props.target.slug, { cacheTtl: 60 });
  const routing = routingRaw ? readRoutingEntry(routingRaw) : null;
  if (!routing || routing.projectId !== props.target.projectId) {
    return refuse('unavailable', 'no_deployment');
  }
  if (routing.suspended) {
    return refuse('unavailable', 'target_suspended');
  }
  const app = routing.appCallers?.[props.caller];
  if (!app) {
    return refuse('refused', 'caller_not_listed');
  }
  // Only the origin changes, so the callee's router reads the path dispatch checks below.
  // `new URL(pathname, base)` would read `//host/...` as a host and deliver another path.
  const target = new URL(request.url);
  target.protocol = 'https:';
  // Setting `host` without a port keeps the caller's, so clear it first.
  target.port = '';
  target.host = platformProjectHostname(
    { id: routing.projectId, slug: props.target.slug },
    readPlatformApplication(env),
  );
  const delivered = rebuildRequest(
    request,
    target.href,
    (headers) => {
      // Nothing the caller sends can look like a browser session, an Access login, a client's
      // address, or a header a Void hop asserts. The caller set `cf` itself, so it's dropped too.
      stripAtVoidEdge(headers, 'request');
      stripAppCallRequestHeaders(headers);
    },
    false,
  );
  // The early filter, so a refused call never runs the callee or counts as its request. The
  // callee's route gate checks the handler its router actually matched, and decides.
  const pathname = getPath(delivered);
  if (isReservedWorkerPath(pathname)) {
    return refuse('refused', 'reserved_path');
  }
  // Only a WebSocket route's own `allowApps` lets an app open one. A deployment from before
  // WebSocket calls lists none, so it refuses them all.
  const socket = isWebSocketUpgrade(request);
  const route = matchAppCallRoute(
    (socket ? routing.appCallSocketRoutes : routing.appCallRoutes) ?? [],
    { method: delivered.method, pathname },
    app,
  );
  if (!route) {
    return refuse('refused', 'route_not_listed');
  }
  const token = request.headers.get(VoidHeader.PersonAuth.name);
  const person = token === null ? null : await verifyPersonGrant(env, token, props.caller);
  if (person === undefined) {
    return refuse('refused', 'invalid_grant', route);
  }
  if (socket && person) {
    // The connection would act for them long after their visit.
    return refuse('refused', 'person_on_socket', route, person);
  }
  const depth = readAppCallDepth(request.headers) + 1;
  if (depth > APP_CALL_DEPTH_LIMIT) {
    return refuse('refused', 'depth', route, person);
  }
  setAppCallHeaders(delivered.headers, { target: routing.projectId, app, depth, person });

  let response: Response;
  let failed = false;
  try {
    response = await getWorker(env, routing).fetch(delivered);
  } catch (error) {
    // The callee threw or ran past its limits.
    console.error('[app-call] callee failed', error);
    failed = true;
    response = appCallErrorResponse('unavailable');
  }
  const responseBytes = Number(response.headers.get('content-length') ?? 0);
  recordRequest(env, {
    projectId: routing.projectId,
    type: 'app',
    method: request.method,
    status: response.status,
    responseBytes,
    durationMs: Date.now() - startTime,
    slug: props.target.slug,
    userAgent: null,
    path: pathname,
    host: target.hostname,
  });
  if (routing.userId) {
    ctx.waitUntil(
      sendUsageEvent(env, {
        projectId: routing.projectId,
        userId: routing.userId,
        slug: props.target.slug,
        requests: 1,
        responseBytes,
        ...(response.status >= 500 && { status: response.status }),
      }),
    );
  }
  // The callee's route gate refused a call this early check let through. A callee could send the
  // header itself, but only to refuse its own caller, so `refused` is the one code taken from it.
  const calleeRefused = !failed && response.headers.get(VoidHeader.AppError.name) === 'refused';
  logAppCall(props, person, {
    result: failed ? 'unavailable' : calleeRefused ? 'refused' : 'delivered',
    reason: failed ? 'callee_failed' : calleeRefused ? 'callee_route' : 'ok',
    route,
    status: response.status,
  });
  if (failed) {
    return response;
  }
  if (calleeRefused) {
    await response.body?.cancel();
    return appCallErrorResponse('refused');
  }
  // The callee can't answer for dispatch, and the caller never holds a callee session.
  const forwarded = new Response(response.body, response);
  stripAtVoidEdge(forwarded.headers, 'response');
  forwarded.headers.delete('Set-Cookie');
  return forwarded;
}
