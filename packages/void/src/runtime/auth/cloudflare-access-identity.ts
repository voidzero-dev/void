import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';

export type CloudflareAccessIdentity = { email: string; name: string | null };

/** What `cloudflareAccess()` needs to verify tokens. */
export type AccessIdentityOptions = {
  teamDomain: string;
  audience: string | ReadonlyArray<string>;
};

const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';

/** Access tokens are a few kilobytes; anything far larger isn't one. */
const MAX_TOKEN_LENGTH = 32 * 1024;

/** How far in the future a token's `iat` may be, for clock skew. */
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

export const MISSING: AccessCheck = { status: 'missing' };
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

/**
 * `https://<team>.cloudflareaccess.com` without a trailing slash, the exact
 * `iss` of the team's tokens. A bare host gets `https://`.
 */
export function normalizeTeamDomain(value: unknown): string | null {
  const trimmed = nonEmptyString(value)?.replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === 'https:' || url.protocol === 'http:' ? withScheme : null;
  } catch {
    return null;
  }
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

/** The identity source for `options`, or `null` (nobody signs in) when they're incomplete. */
export function resolveIdentitySource(options: AccessIdentityOptions): AccessIdentitySource | null {
  const teamDomain = normalizeTeamDomain(options.teamDomain);
  if (!teamDomain) {
    logOnce(
      'cloudflareAccess() needs teamDomain, like https://your-team.cloudflareaccess.com. Nobody can sign in until it is set.',
    );
    return null;
  }
  const audiences = normalizeAudiences(options.audience);
  if (audiences.length === 0) {
    logOnce(
      "cloudflareAccess() needs the Access application's audience (AUD) tag. Nobody can sign in until it is set.",
    );
    return null;
  }
  return accessJwtSource(teamDomain, audiences);
}
