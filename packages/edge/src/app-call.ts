/**
 * App-to-app calls (record 0105), shared by dispatch, the API, the SDK runtime, the native
 * `VoidAppCall` entrypoint and the dev server, so every hop applies the same rules.
 */
import { matchSegmentPattern } from './pattern.ts';
export {
  APP_NAME_PATTERN,
  appCallBindingName,
  appCallDevUrlVariable,
  PROJECT_SLUG_PATTERN,
} from '@void/deploy-core';
import type { AppCallRoute } from '@void/deploy-core';
export type { AppCallRoute } from '@void/deploy-core';
import { VoidHeader } from './void-headers.ts';

/** Why an app call failed, as `AppCallError.code` and the `Void-App-Error` header report it. */
export type AppCallErrorCode = 'not_configured' | 'refused' | 'unavailable' | 'timeout';

const APP_CALL_ERROR_CODES: ReadonlySet<string> = new Set<AppCallErrorCode>([
  'not_configured',
  'refused',
  'unavailable',
  'timeout',
]);

export function isAppCallErrorCode(value: string | null): value is AppCallErrorCode {
  return value !== null && APP_CALL_ERROR_CODES.has(value);
}

/** A call deeper than this is refused: it stops accidental loops between apps. */
export const APP_CALL_DEPTH_LIMIT = 4;

/**
 * A hop's own answer to an app call it refused or couldn't deliver. `callApp()` turns it into an
 * `AppCallError`.
 */
export function appCallErrorResponse(code: AppCallErrorCode): Response {
  return Response.json(
    { error: code },
    {
      status: code === 'refused' ? 403 : 503,
      headers: { [VoidHeader.AppError.name]: code, 'Cache-Control': 'no-store' },
    },
  );
}

/** Marks a room's connections from other apps, so what replaces its class can find them too. */
export const APP_SOCKET_TAG = 'void:app';

/** Whether `request` opens a WebSocket. As an app call it needs `allowApps` on a WebSocket route. */
export function isWebSocketUpgrade(request: Pick<Request, 'headers'>): boolean {
  return request.headers.get('upgrade')?.toLowerCase() === 'websocket';
}

/**
 * How long calls can be for a person, from when their request began: the request and the `waitUntil()`
 * work after it. A platform grant lasts this long, and elsewhere the calling app ends it itself.
 */
export const PERSON_GRANT_TTL_SECONDS = 60;

/** An app's routes in the order its router tries them, from `appCallRoutes` in its manifest. */
export type AppCallRoutes = ReadonlyArray<Readonly<AppCallRoute>>;

/**
 * The pattern of the route that runs `request`, when that route grants `app`, or `null`. The
 * first route that answers the method and matches the path is the one the router runs, so a
 * static route without `allowApps` refuses calls that a dynamic route beside it would take.
 * `pathname` must be decoded the way the callee's router decodes it (Hono's `getPath`).
 */
export function matchAppCallRoute(
  routes: AppCallRoutes,
  request: Readonly<{ method: string; pathname: string }>,
  app: string,
): string | null {
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  const route = routes.find(
    ({ pattern, methods }) =>
      (methods === undefined || methods.includes(method)) &&
      (matchSegmentPattern(pattern, request.pathname) ||
        // Hono runs a trailing `/*` (`files/[...].ts`) for the path without it too: `/files`.
        (pattern.endsWith('/*') && matchSegmentPattern(pattern.slice(0, -2), request.pathname))),
  );
  return route?.apps.includes(app) ? route.pattern : null;
}

/** The props the platform sets on a caller's `__VOID_APP_*` binding to dispatch. */
export type AppCallBindingProps = Readonly<{
  caller: string;
  target: Readonly<{ projectId: string; slug: string }>;
}>;

/** The person a call is for, as Void verified them on the caller's request. */
export type AppCallPerson = Readonly<{ email: string; name: string | null; sub: string | null }>;

/** What the hop in front of the callee states about an app call it delivers. */
export type DeliveredAppCall = Readonly<{
  /** The callee's project ID (platform) or Worker name (native). */
  target: string;
  /** The caller's name in the callee's `callers`. */
  app: string;
  depth: number;
  person: AppCallPerson | null;
}>;

/**
 * Deletes what a caller could send as if it were the callee's own client from an app call's
 * request: a client address, a cookie (a session with the callee) and Cloudflare Access headers
 * (a login). The caller is another app, so the callee must read none of them as its client's.
 * Dispatch, the native `VoidAppCall` entrypoint and `void dev` all strip with this. The person a
 * call is for travels in `Void-Caller-*`, which only a Void hop sets.
 */
export function stripAppCallRequestHeaders(headers: Headers): void {
  headers.delete('CF-Connecting-IP');
  headers.delete('X-Forwarded-For');
  headers.delete('X-Real-IP');
  headers.delete('Cookie');
  // Collected first: deleting while iterating Headers skips entries.
  const access = [...headers.keys()].filter((name) => name.startsWith('cf-access-'));
  for (const name of access) {
    headers.delete(name);
  }
}

/** Sets the `Void-Caller-*` headers for a call. Strip client copies first. */
export function setAppCallHeaders(headers: Headers, call: DeliveredAppCall): void {
  headers.set(VoidHeader.CallerTarget.name, call.target);
  headers.set(VoidHeader.CallerApp.name, call.app);
  headers.set(VoidHeader.CallerDepth.name, String(call.depth));
  if (call.person) {
    setAppCallPersonHeaders(headers, call.person);
  }
}

/** Sets `Void-Caller-Email`, `-Sub` and `-Name`, which `readAppCallPerson()` reads. */
export function setAppCallPersonHeaders(headers: Headers, person: AppCallPerson): void {
  headers.set(VoidHeader.CallerEmail.name, person.email);
  if (person.sub) {
    headers.set(VoidHeader.CallerSub.name, person.sub);
  }
  if (person.name) {
    headers.set(VoidHeader.CallerName.name, encodeURIComponent(person.name));
  }
}

function decodeName(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    return decodeURIComponent(value).trim() || null;
  } catch {
    return null;
  }
}

/** The depth a hop received, or 0 when the request isn't itself an app call. */
export function readAppCallDepth(headers: Headers): number {
  const value = headers.get(VoidHeader.CallerDepth.name);
  const depth = value === null ? 0 : Number(value);
  return Number.isInteger(depth) && depth >= 0 ? depth : APP_CALL_DEPTH_LIMIT;
}

/**
 * The `Void-Caller-*` headers, or `null` when the request has none. Only trust them where a Void hop
 * deletes client copies before it sets them.
 */
export function readAppCallHeaders(headers: Headers): DeliveredAppCall | null {
  const target = headers.get(VoidHeader.CallerTarget.name);
  const app = headers.get(VoidHeader.CallerApp.name);
  if (!target || !app) {
    return null;
  }
  return { target, app, depth: readAppCallDepth(headers), person: readAppCallPerson(headers) };
}

/** The person in `Void-Caller-Email`, `-Name` and `-Sub`, or `null` for a call as the app alone. */
export function readAppCallPerson(headers: Headers): AppCallPerson | null {
  const email = headers.get(VoidHeader.CallerEmail.name)?.trim();
  return email
    ? {
        email,
        name: decodeName(headers.get(VoidHeader.CallerName.name)),
        sub: headers.get(VoidHeader.CallerSub.name)?.trim() || null,
      }
    : null;
}

/**
 * What a person grant says. Dispatch issues it on a request it verified with Access, for a project
 * that calls other apps, and only dispatch checks its MAC.
 */
export type PersonGrant = Readonly<{
  v: 1;
  /** The calling project's ID. */
  project: string;
  email: string;
  sub: string | null;
  name: string | null;
  /** Seconds since the epoch. */
  iat: number;
  exp: number;
}>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    return null;
  }
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

/** A grant's wire form: the payload's JSON and its MAC, each base64url, joined by a dot. */
export function encodePersonGrant(grant: PersonGrant, mac: Uint8Array): string {
  return `${encodeBase64Url(encoder.encode(JSON.stringify(grant)))}.${encodeBase64Url(mac)}`;
}

/**
 * A grant's payload and MAC, unverified. The SDK reads `exp` to leave an expired grant off;
 * dispatch checks the MAC over `payload` before it trusts anything here.
 */
export function decodePersonGrant(
  token: string,
): { grant: PersonGrant; payload: Uint8Array<ArrayBuffer>; mac: Uint8Array<ArrayBuffer> } | null {
  const [encodedPayload, encodedMac, extra] = token.split('.');
  if (encodedPayload === undefined || encodedMac === undefined || extra !== undefined) {
    return null;
  }
  const payload = decodeBase64Url(encodedPayload);
  const mac = decodeBase64Url(encodedMac);
  if (!payload || !mac) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(payload));
  } catch {
    return null;
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !('v' in value && 'project' in value && 'email' in value && 'sub' in value) ||
    !('name' in value && 'iat' in value && 'exp' in value)
  ) {
    return null;
  }
  const { v, project, email, sub, name, iat, exp } = value;
  if (
    v !== 1 ||
    typeof project !== 'string' ||
    typeof email !== 'string' ||
    (sub !== null && typeof sub !== 'string') ||
    (name !== null && typeof name !== 'string') ||
    typeof iat !== 'number' ||
    typeof exp !== 'number'
  ) {
    return null;
  }
  return { grant: { v, project, email, sub, name, iat, exp }, payload, mac };
}
