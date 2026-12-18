/**
 * App-to-app calls (record 0105), shared by dispatch, the API, the SDK runtime, the native
 * `VoidAppCall` entrypoint and the dev server, so every hop applies the same rules.
 */
import { matchSegmentPattern } from './pattern.ts';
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

/** How long a person grant lasts: the request and the `waitUntil()` work after it. */
export const PERSON_GRANT_TTL_SECONDS = 60;

/**
 * Route-file patterns, in Void's route syntax (`/api/notifications/:id`, `/files/:path{.+}`), of
 * the files whose `allowApps` names a caller.
 */
export type AppCallRoutes = ReadonlyArray<string>;

/** The callee's routing entry field: each project allowed to call, by project ID. */
export type AppCallers = Readonly<Record<string, Readonly<{ app: string; routes: AppCallRoutes }>>>;

/**
 * The pattern in `routes` that `pathname` matches, or `null`. `pathname` must be decoded the way
 * the callee's router decodes it (Hono's `getPath`), so the route that's checked is the route
 * that runs.
 */
export function matchAppCallRoute(routes: AppCallRoutes, pathname: string): string | null {
  return routes.find((pattern) => matchSegmentPattern(pattern, pathname)) ?? null;
}

/** A name in `apps` or `callers`: a letter, then letters, digits, `_` or `-`. */
export const APP_NAME_PATTERN: RegExp = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;

/** The binding a caller's Worker calls the app named `app` through: `__VOID_APP_INBOX`. */
export function appCallBindingName(app: string): string {
  return `__VOID_APP_${app.toUpperCase().replaceAll('-', '_')}`;
}

/** The dev server sends calls for `app` to this URL, when set: `VOID_APP_INBOX_URL`. */
export function appCallDevUrlVariable(app: string): string {
  return `VOID_APP_${app.toUpperCase().replaceAll('-', '_')}_URL`;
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

/** Sets the `Void-Caller-*` headers for a call. Strip client copies first. */
export function setAppCallHeaders(headers: Headers, call: DeliveredAppCall): void {
  headers.set(VoidHeader.CallerTarget.name, call.target);
  headers.set(VoidHeader.CallerApp.name, call.app);
  headers.set(VoidHeader.CallerDepth.name, String(call.depth));
  if (call.person) {
    headers.set(VoidHeader.CallerEmail.name, call.person.email);
    if (call.person.sub) {
      headers.set(VoidHeader.CallerSub.name, call.person.sub);
    }
    if (call.person.name) {
      headers.set(VoidHeader.CallerName.name, encodeURIComponent(call.person.name));
    }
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
  const email = headers.get(VoidHeader.CallerEmail.name)?.trim();
  return {
    target,
    app,
    depth: readAppCallDepth(headers),
    person: email
      ? {
          email,
          name: decodeName(headers.get(VoidHeader.CallerName.name)),
          sub: headers.get(VoidHeader.CallerSub.name)?.trim() || null,
        }
      : null,
  };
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
