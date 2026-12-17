import {
  ACCESS_ASSERTION_PLACEHOLDER,
  ACCESS_AUDIENCE_HEADER,
  ACCESS_EMAIL_HEADER,
  ACCESS_NAME_HEADER,
  ACCESS_PROJECT_HEADER,
  ACCESS_SUB_HEADER,
} from '@void/edge';
import type { ProjectZeroTrustRouting } from '@void/edge';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { JWTPayload } from 'jose';

function matchesHostname(pattern: string, hostname: string): boolean {
  const expected = pattern.toLowerCase();
  const actual = hostname.toLowerCase();
  const wildcard = expected.indexOf('*');
  if (wildcard === -1) {
    return expected === actual;
  }
  // Managed destinations use one wildcard at the end of the first label.
  const prefix = expected.slice(0, wildcard);
  const suffix = expected.slice(wildcard + 1);
  if (prefix.includes('.') || !suffix.startsWith('.') || suffix.includes('*')) {
    return false;
  }
  if (!actual.startsWith(prefix) || !actual.endsWith(suffix)) {
    return false;
  }
  const label = actual.slice(0, -suffix.length);
  return label.length > 0 && !label.includes('.');
}

export function resolveAccessAudience(
  hostname: string,
  routing: ProjectZeroTrustRouting,
): string | null {
  const exact = routing.audiences.find(
    (entry) => !entry.hostname.includes('*') && matchesHostname(entry.hostname, hostname),
  );
  if (exact) {
    return exact.audience;
  }
  return (
    routing.audiences.find((entry) => matchesHostname(entry.hostname, hostname))?.audience ?? null
  );
}

/** Who a verified Access token belongs to. A field is null when the token lacks a usable value. */
export type ProjectAccessIdentity = Readonly<{
  /** The AUD tag the token was verified for. */
  audience: string;
  email: string | null;
  sub: string | null;
  name: string | null;
}>;

/** Printable ASCII without spaces, so it is a valid header value that names one thing. */
const HEADER_TOKEN = /^[!-~]{1,320}$/;

function headerValue(value: unknown): string | null {
  return typeof value === 'string' && HEADER_TOKEN.test(value) ? value : null;
}

/** The token's `name`, or the IdP's `name` among its custom claims, as the SDK reads it. */
function nameClaim(payload: JWTPayload): string | null {
  const custom = payload.custom;
  const value =
    typeof payload.name === 'string'
      ? payload.name
      : typeof custom === 'object' && custom !== null && 'name' in custom
        ? custom.name
        : null;
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length > 0 && name.length <= 256 ? name : null;
}

const ACCESS_COOKIE = 'CF_Authorization';

function withoutAccessCookie(cookie: string): string {
  return cookie
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair !== '' && pair.split('=', 1)[0].trim() !== ACCESS_COOKIE)
    .join('; ');
}

/**
 * Passes a verified Access identity on to the project with the project it was verified for. The
 * token, `Cf-Access-Token` and the `CF_Authorization` cookie are removed, since every project
 * behind the same Access application would accept them. Client copies of `Void-Access-*` never get
 * this far: dispatch strips every `Void-*` request header first.
 */
export function forwardProjectAccess(
  headers: Headers,
  identity: ProjectAccessIdentity,
  projectId: string,
): void {
  headers.set('Cf-Access-Jwt-Assertion', ACCESS_ASSERTION_PLACEHOLDER);
  headers.delete('Cf-Access-Token');
  const cookie = headers.get('Cookie');
  if (cookie !== null) {
    const kept = withoutAccessCookie(cookie);
    if (kept) {
      headers.set('Cookie', kept);
    } else {
      headers.delete('Cookie');
    }
  }
  headers.set(ACCESS_PROJECT_HEADER, projectId);
  headers.set(ACCESS_AUDIENCE_HEADER, identity.audience);
  if (identity.email) {
    headers.set(ACCESS_EMAIL_HEADER, identity.email);
  }
  if (identity.sub) {
    headers.set(ACCESS_SUB_HEADER, identity.sub);
  }
  if (identity.name) {
    headers.set(ACCESS_NAME_HEADER, encodeURIComponent(identity.name));
  }
}

export class ProjectAccessVerifier {
  private readonly keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(private readonly request: typeof fetch = (input, options) => fetch(input, options)) {}

  async verify(
    hostname: string,
    assertion: string | null,
    routing: ProjectZeroTrustRouting,
  ): Promise<ProjectAccessIdentity | null> {
    try {
      const audience = resolveAccessAudience(hostname, routing);
      if (!audience || !assertion || assertion.length > 32 * 1024) {
        return null;
      }
      const teamDomain = routing.teamDomain.replace(/\/+$/, '');
      const url = new URL(teamDomain);
      if (
        url.protocol !== 'https:' ||
        !url.hostname.endsWith('.cloudflareaccess.com') ||
        url.origin !== teamDomain
      ) {
        return null;
      }
      let keys = this.keys.get(teamDomain);
      if (!keys) {
        if (this.keys.size >= 16) {
          const oldest = this.keys.keys().next();
          if (!oldest.done) {
            this.keys.delete(oldest.value);
          }
        }
        keys = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), {
          timeoutDuration: 10_000,
          [customFetch]: async (input, init) => {
            const response = await this.request(input, { ...init, redirect: 'manual' });
            if (response.status >= 300 && response.status < 400) {
              await response.body?.cancel();
              throw new Error('Access key endpoint redirected.');
            }
            return response;
          },
        });
        this.keys.set(teamDomain, keys);
      }
      const { payload } = await jwtVerify(assertion, keys, {
        issuer: teamDomain,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['iss', 'aud', 'iat', 'exp', 'type'],
      });
      if (
        payload.type !== 'app' ||
        typeof payload.iat !== 'number' ||
        payload.iat > Date.now() / 1000 + 30
      ) {
        return null;
      }
      return {
        audience,
        email: headerValue(payload.email),
        sub: headerValue(payload.sub),
        name: nameClaim(payload),
      };
    } catch {
      return null;
    }
  }
}

export const projectAccessVerifier = new ProjectAccessVerifier();
