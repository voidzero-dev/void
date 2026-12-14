import {
  ACCESS_AUDIENCE_HEADER,
  ACCESS_EMAIL_HEADER,
  ACCESS_IDENTITY_BINDING,
  ACCESS_NAME_HEADER,
  ACCESS_PROJECT_HEADER,
  ACCESS_SUB_HEADER,
} from '@void/edge';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { getRawRuntimeEnv } from '../env/raw.ts';

export type CloudflareAccessIdentity = { email: string; name: string | null };

/** What `cloudflareAccess()` needs to verify tokens. */
export type AccessIdentityOptions = {
  teamDomain: string;
  audience: string | ReadonlyArray<string>;
};

const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';

/** Access tokens are a few kilobytes; anything far larger isn't one. */
const MAX_TOKEN_LENGTH = 32 * 1024;

/** Clock skew allowed between Access and the Worker, for `iat`, `nbf` and `exp`. */
const MAX_IAT_SKEW_SECONDS = 30;

/**
 * How long to wait for the team's signing keys. jose doesn't share a pending
 * fetch between requests on Workers, so while the endpoint is down every
 * request that needs it waits this long.
 */
const CERTS_TIMEOUT_MS = 2500;

/** The certs endpoint's own `Cache-Control: max-age=14400`. */
const CERTS_MAX_AGE_MS = 4 * 60 * 60 * 1000;

/** A plain ASCII address: `toLowerCase` folds some non-ASCII letters into ASCII ones. */
const ASCII_EMAIL = /^[!-?A-~]+@[!-?A-~]+$/;

/**
 * jose's errors that mean the token itself is wrong. Anything else (a timeout,
 * a failed or malformed certs fetch) means it couldn't be checked.
 */
const INVALID_TOKEN_CODES = new Set([
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_EXPIRED',
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
]);

/**
 * Who a request is from: `verified` with an identity, `missing` when it
 * presents none, `invalid` when what it presents proves nothing, or
 * `unavailable` when it couldn't be checked (the team's signing keys couldn't
 * be fetched).
 */
export type AccessCheck =
  | { status: 'verified'; identity: CloudflareAccessIdentity }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'unavailable' };

const MISSING: AccessCheck = { status: 'missing' };
const INVALID: AccessCheck = { status: 'invalid' };
const UNAVAILABLE: AccessCheck = { status: 'unavailable' };

/**
 * The one place a request's identity comes from. Today it verifies the Access
 * JWT. A platform that verifies the token in front of the Worker could supply
 * its verified identity here instead, without changes to the app.
 */
export type AccessIdentitySource = (headers: Headers) => Promise<AccessCheck>;

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const logged = new Set<string>();

function logOnce(message: string): void {
  if (!logged.has(message)) {
    logged.add(message);
    console.error(`auth: ${message}`);
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The team domain as an origin, such as `https://your-team.cloudflareaccess.com`:
 * the exact `iss` of the team's tokens and where its signing keys live. A bare
 * host gets `https://`. Anything that can't be a token issuer throws, since
 * it would otherwise sign nobody in without a word: another scheme (`http:`
 * only for loopback, for local tests), credentials, a path, query or hash.
 */
export function normalizeTeamDomain(value: unknown): string {
  const trimmed = nonEmptyString(value);
  const example = 'such as https://your-team.cloudflareaccess.com';
  if (!trimmed) {
    throw new Error(`auth: cloudflareAccess() needs teamDomain, ${example}.`);
  }
  let url: URL | null = null;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    // Reported below.
  }
  const valid =
    url !== null &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '' &&
    !trimmed.endsWith('?') &&
    !trimmed.endsWith('#');
  if (!url || !valid) {
    throw new Error(
      `auth: cloudflareAccess() teamDomain must be an https origin with no path, ${example}. Received ${JSON.stringify(trimmed)}.`,
    );
  }
  return url.origin;
}

function normalizeAudiences(value: unknown): Array<string> {
  const values: Array<unknown> = Array.isArray(value) ? value : [value];
  return values.flatMap((entry) => {
    const audience = nonEmptyString(entry);
    return audience ? [audience] : [];
  });
}

const certsByTeam = new Map<string, JWTVerifyGetKey>();

/**
 * The team's signing keys from `/cdn-cgi/access/certs`, matched by `kid`.
 * One key set per team per isolate, so requests reuse fetched keys. jose
 * refetches them after `CERTS_MAX_AGE_MS` or for an unknown `kid`.
 */
function accessCerts(teamDomain: string): JWTVerifyGetKey {
  let keys = certsByTeam.get(teamDomain);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), {
      timeoutDuration: CERTS_TIMEOUT_MS,
      cacheMaxAge: CERTS_MAX_AGE_MS,
    });
    certsByTeam.set(teamDomain, keys);
  }
  return keys;
}

function identityFromClaims(payload: JWTPayload): CloudflareAccessIdentity | null {
  const email = nonEmptyString(payload.email);
  if (!email || !ASCII_EMAIL.test(email)) {
    return null;
  }
  const custom = payload.custom;
  const name =
    nonEmptyString(payload.name) ??
    (typeof custom === 'object' && custom !== null && 'name' in custom
      ? nonEmptyString(custom.name)
      : null);
  return { email: email.toLowerCase(), name };
}

/**
 * Verifies an Access application token: RS256 with one of the team's keys,
 * issued by the team, for one of the audiences, unexpired, not issued in the
 * future, and `type: "app"`. The identity comes only from the verified claims.
 */
export async function verifyAccessJwt(
  token: string,
  config: { teamDomain: string; audiences: Array<string> },
  keys: JWTVerifyGetKey,
  now: Date = new Date(),
): Promise<AccessCheck> {
  if (token.length > MAX_TOKEN_LENGTH) {
    return INVALID;
  }
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.teamDomain,
      audience: config.audiences,
      algorithms: ['RS256'],
      requiredClaims: ['iss', 'aud', 'exp', 'iat', 'type'],
      // Access tokens carry `nbf`, which jose checks before the `iat` check below.
      clockTolerance: MAX_IAT_SKEW_SECONDS,
      currentDate: now,
    });
    if (
      payload.type !== 'app' ||
      typeof payload.iat !== 'number' ||
      payload.iat > now.getTime() / 1000 + MAX_IAT_SKEW_SECONDS
    ) {
      return INVALID;
    }
    const identity = identityFromClaims(payload);
    return identity ? { status: 'verified', identity } : INVALID;
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
    return typeof code === 'string' && INVALID_TOKEN_CODES.has(code) ? INVALID : UNAVAILABLE;
  }
}

/**
 * Identity from `cf-access-jwt-assertion` once it verifies.
 * `cf-access-authenticated-user-email` is ignored: it isn't signed, so a
 * request that reaches the Worker another way could pick who it is.
 */
function accessJwtSource(teamDomain: string, audiences: Array<string>): AccessIdentitySource {
  return async (headers) => {
    const token = nonEmptyString(headers.get(ACCESS_JWT_HEADER));
    if (!token) {
      return MISSING;
    }
    return verifyAccessJwt(token, { teamDomain, audiences }, accessCerts(teamDomain));
  };
}

/** The Access visitor that Void platform dispatch verified for this request. */
export type AccessIdentity = {
  /** The email address from the visitor's verified Access token. */
  email: string;
  /** The `name` from the verified token, or `null` when it carries none. */
  name: string | null;
  /** The visitor's Access user ID (`sub`), or `null` when the token has none. */
  sub: string | null;
};

/**
 * Set on `globalThis` by the routing module that Void compiles for its dev server, from
 * `VOID_DEV_ACCESS_EMAIL`. Production builds never set it.
 */
export const DEV_ACCESS_EMAIL: unique symbol = Symbol.for('void.devAccessEmail.v1');

function decodeName(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    return nonEmptyString(decodeURIComponent(value));
  } catch {
    return null;
  }
}

/** What platform dispatch verified for a request to a host whose Access it manages. */
type DispatchAccess = { identity: AccessIdentity | null; audience: string | null };

/**
 * Platform dispatch's verdict for this request, or `undefined` when dispatch doesn't manage Access
 * for the request's host: outside the platform, behind an older dispatch, on a public project, or
 * on a host whose Access application the owner manages themselves.
 *
 * Dispatch sets `Void-Access-Project` on every request to a host whose Access it manages, and
 * rejects such a request when the token doesn't verify. Only a dispatch that deletes client copies
 * of these headers deploys the binding, so a request through any other path can't make them
 * count. The project check keeps an identity verified for another project's hostname out.
 */
function readDispatchAccess(headers: Headers): DispatchAccess | undefined {
  let env: Record<string, unknown>;
  try {
    env = getRawRuntimeEnv();
  } catch {
    return undefined;
  }
  const project = headers.get(ACCESS_PROJECT_HEADER);
  if (env[ACCESS_IDENTITY_BINDING] === undefined || project === null) {
    return undefined;
  }
  const audience = nonEmptyString(headers.get(ACCESS_AUDIENCE_HEADER));
  const email = nonEmptyString(headers.get(ACCESS_EMAIL_HEADER));
  if (!email || typeof env.__PROJECT_ID !== 'string' || project !== env.__PROJECT_ID) {
    return { identity: null, audience };
  }
  return {
    identity: {
      email,
      name: decodeName(headers.get(ACCESS_NAME_HEADER)),
      sub: nonEmptyString(headers.get(ACCESS_SUB_HEADER)),
    },
    audience,
  };
}

/**
 * Returns the visitor that Cloudflare Access signed in, as verified by Void platform dispatch for
 * this project. Returns `null` when the request carries no such identity: on a public project, on
 * a host whose Access application the platform doesn't manage, outside the Void platform, and for
 * anything else, so callers fail closed. On Void's dev server,
 * `VOID_DEV_ACCESS_EMAIL` supplies the identity instead.
 */
export function getAccessIdentity(request: Pick<Request, 'headers'>): AccessIdentity | null {
  const dispatched = readDispatchAccess(request.headers);
  if (dispatched !== undefined) {
    return dispatched.identity;
  }
  const devEmail = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof devEmail === 'string' ? { email: devEmail, name: null, sub: null } : null;
}

/** `cloudflareAccess()`'s view of the dispatch identity, with its own email rules. */
function dispatchCheck(identity: AccessIdentity | null): AccessCheck {
  if (!identity) {
    return MISSING;
  }
  return ASCII_EMAIL.test(identity.email)
    ? { status: 'verified', identity: { email: identity.email.toLowerCase(), name: identity.name } }
    : INVALID;
}

/**
 * The identity source for `options`. Throws for an unusable team domain. An
 * empty audience disables sign-in: every request is `invalid`, never
 * `missing`, so an override that holds no AUD tags fails closed and the dev
 * user doesn't stand in.
 */
export function resolveIdentitySource(options: AccessIdentityOptions): AccessIdentitySource {
  const teamDomain = normalizeTeamDomain(options.teamDomain);
  const audiences = normalizeAudiences(options.audience);
  if (audiences.length === 0) {
    logOnce(
      "cloudflareAccess() needs the Access application's audience (AUD) tag. Nobody can sign in until it is set.",
    );
    return async () => INVALID;
  }
  const jwtSource = accessJwtSource(teamDomain, audiences);
  // On a host whose Access the platform manages, dispatch has already verified the token for
  // this project. The audience still has to be one this app accepts. Every other request is
  // verified here.
  return async (headers) => {
    const dispatched = readDispatchAccess(headers);
    if (dispatched === undefined) {
      return jwtSource(headers);
    }
    return dispatched.audience !== null && audiences.includes(dispatched.audience)
      ? dispatchCheck(dispatched.identity)
      : INVALID;
  };
}
