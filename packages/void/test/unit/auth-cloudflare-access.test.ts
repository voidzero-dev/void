import {
  SignJWT,
  UnsecuredJWT,
  base64url,
  createLocalJWKSet,
  errors,
  exportJWK,
  generateKeyPair,
  importJWK,
} from 'jose';
import type { JWTPayload } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  normalizeTeamDomain,
  resolveIdentitySource,
  verifyAccessJwt,
} from '../../src/runtime/auth/cloudflare-access-identity.ts';
import { cloudflareAccess } from '../../src/runtime/auth/cloudflare-access.ts';
import { DEV_ACCESS_EMAIL } from '../../src/runtime/auth/dispatch-access.ts';
import { bindVoidAuthRequest } from '../../src/runtime/auth/request-plugins.ts';
import { envContext } from '../../src/runtime/env/raw.ts';
// The root `void` entry, where apps import it from.
import { getAccessIdentity } from '../../src/runtime/handler/index.ts';

const TEAM = 'https://example-team.cloudflareaccess.com';
const AUD = 'app-aud';
const CONFIG = { teamDomain: TEAM, audiences: [AUD] };
const NOW = new Date('2026-06-01T12:00:00Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);

// The team's key is published without an `alg`, so only the verifier's algorithm list pins RS256.
const TEAM_KEY = await generateKeyPair('RS256', { extractable: true });
const OTHER_KEY = await generateKeyPair('RS256');
const TEAM_PRIVATE_JWK = await exportJWK(TEAM_KEY.privateKey);
const PQ_KEY = await generateKeyPair('ML-DSA-44', { extractable: true });
const KEYS = createLocalJWKSet({
  keys: [
    { ...(await exportJWK(TEAM_KEY.publicKey)), kid: 'test-key', use: 'sig' },
    { ...(await exportJWK(PQ_KEY.publicKey)), kid: 'pq-key', use: 'sig' },
  ],
});

function claims(overrides: JWTPayload = {}): JWTPayload {
  return {
    iss: TEAM,
    aud: [AUD],
    email: 'Person@Example.com',
    name: 'Person Example',
    type: 'app',
    iat: NOW_SECONDS - 60,
    exp: NOW_SECONDS + 3600,
    ...overrides,
  };
}

function sign(payload: JWTPayload = claims()): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .sign(TEAM_KEY.privateKey);
}

async function signWithTeamKeyAs(alg: 'PS256' | 'RS384'): Promise<string> {
  const key = await importJWK(TEAM_PRIVATE_JWK, alg);
  return new SignJWT(claims()).setProtectedHeader({ alg, kid: 'test-key' }).sign(key);
}

function verify(token: string) {
  return verifyAccessJwt(token, CONFIG, KEYS, NOW);
}

const INVALID = { status: 'invalid' };
const UNAVAILABLE = { status: 'unavailable' };

describe('verifyAccessJwt', () => {
  it('returns the lowercased email and name from a valid token', async () => {
    expect(await verify(await sign())).toEqual({
      status: 'verified',
      identity: { email: 'person@example.com', name: 'Person Example' },
    });
  });

  it('accepts an ML-DSA-44 token from a key set that also holds RSA keys', async () => {
    const token = await new SignJWT(claims())
      .setProtectedHeader({ alg: 'ML-DSA-44', kid: 'pq-key' })
      .sign(PQ_KEY.privateKey);
    expect(await verify(token)).toMatchObject({ status: 'verified' });
  });

  it('takes the name from custom claims when the token has none', async () => {
    const token = await sign(claims({ name: undefined, custom: { name: 'Custom Name' } }));
    expect(await verify(token)).toMatchObject({ identity: { name: 'Custom Name' } });
  });

  it('accepts any of the configured audiences', async () => {
    const token = await sign(claims({ aud: ['other-aud'] }));
    expect(
      await verifyAccessJwt(token, { teamDomain: TEAM, audiences: [AUD, 'other-aud'] }, KEYS, NOW),
    ).toMatchObject({ status: 'verified' });
  });

  it.each([
    ['another audience', claims({ aud: ['another-app'] })],
    ['another issuer', claims({ iss: 'https://other-team.cloudflareaccess.com' })],
    ['an issuer with a trailing slash', claims({ iss: `${TEAM}/` })],
    // The same 30 seconds of clock skew apply to `exp`.
    ['an expired token', claims({ iat: NOW_SECONDS - 7200, exp: NOW_SECONDS - 31 })],
    ['no expiry', claims({ exp: undefined })],
    ['no iat', claims({ iat: undefined })],
    ['an iat more than 30 seconds ahead', claims({ iat: NOW_SECONDS + 31 })],
    ['no type', claims({ type: undefined })],
    ['an org token', claims({ type: 'org' })],
    ['no email, like a service token', claims({ email: undefined, common_name: 'client-id' })],
    // U+212A KELVIN SIGN lowercases to an ASCII "k".
    ['an email that lowercasing would fold', claims({ email: '\u212Aate@example.com' })],
  ])('rejects %s', async (_case, payload) => {
    expect(await verify(await sign(payload))).toEqual(INVALID);
  });

  it('allows an iat up to 30 seconds ahead, for clock skew', async () => {
    expect(await verify(await sign(claims({ iat: NOW_SECONDS + 30 })))).toMatchObject({
      status: 'verified',
    });
  });

  it('allows the same skew for nbf, which Access tokens carry', async () => {
    const ahead = await sign(claims({ iat: NOW_SECONDS + 20, nbf: NOW_SECONDS + 20 }));
    expect(await verify(ahead)).toMatchObject({ status: 'verified' });
    const tooFar = await sign(claims({ iat: NOW_SECONDS, nbf: NOW_SECONDS + 31 }));
    expect(await verify(tooFar)).toEqual(INVALID);
  });

  it('rejects claims swapped after signing', async () => {
    const [header, , signature] = (await sign()).split('.');
    const forged = base64url.encode(JSON.stringify(claims({ email: 'someone-else@example.com' })));
    expect(await verify(`${header}.${forged}.${signature}`)).toEqual(INVALID);
  });

  it("rejects a key the team doesn't publish", async () => {
    const token = await new SignJWT(claims())
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .sign(OTHER_KEY.privateKey);
    expect(await verify(token)).toEqual(INVALID);
  });

  it('rejects the team key used with another algorithm', async () => {
    expect(await verify(await signWithTeamKeyAs('PS256'))).toEqual(INVALID);
    expect(await verify(await signWithTeamKeyAs('RS384'))).toEqual(INVALID);
  });

  it('rejects unsigned and HS256 tokens', async () => {
    expect(await verify(new UnsecuredJWT(claims()).encode())).toEqual(INVALID);
    const hs256 = await new SignJWT(claims())
      .setProtectedHeader({ alg: 'HS256', kid: 'test-key' })
      .sign(new TextEncoder().encode('a shared secret anyone could guess'));
    expect(await verify(hs256)).toEqual(INVALID);
  });

  it('rejects something that is not a JWT, or one far too large', async () => {
    expect(await verify('not-a-token')).toEqual(INVALID);
    expect(await verify('a'.repeat(33 * 1024))).toEqual(INVALID);
  });

  it("says the token couldn't be checked when the certs can't be fetched", async () => {
    const token = await sign();
    const fail = (error: Error) => async (): Promise<never> => {
      throw error;
    };
    for (const error of [
      new errors.JWKSTimeout(),
      new TypeError('fetch failed'),
      new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response'),
    ]) {
      expect(await verifyAccessJwt(token, CONFIG, fail(error), NOW)).toEqual(UNAVAILABLE);
    }
    expect(
      await verifyAccessJwt(token, CONFIG, fail(new errors.JWKSMultipleMatchingKeys()), NOW),
    ).toEqual(INVALID);
  });
});

describe('cloudflareAccess() options', () => {
  it.each([
    ['example-team.cloudflareaccess.com', TEAM],
    [`${TEAM}/`, TEAM],
    ['https://Example-Team.CloudflareAccess.com', TEAM],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
    ['http://localhost:8787/', 'http://localhost:8787'],
  ])('reads the team domain %s as its origin', (value, origin) => {
    expect(normalizeTeamDomain(value)).toBe(origin);
  });

  it.each([
    ['blank', ' '],
    ['missing', undefined],
    ['http', 'http://example-team.cloudflareaccess.com'],
    ['another scheme', 'ftp://example-team.cloudflareaccess.com'],
    ['credentials', 'https://user:pw@example-team.cloudflareaccess.com'],
    ['a path', `${TEAM}/outage`],
    ['a query', `${TEAM}/?team=other`],
    ['an empty query', `${TEAM}?`],
    ['a hash', `${TEAM}#team`],
    ['not a URL', 'https://'],
  ])('throws for a team domain with %s', (_case, value) => {
    expect(() => normalizeTeamDomain(value)).toThrow(/cloudflareAccess\(\).*teamDomain/);
    expect(() => cloudflareAccess({ teamDomain: value as string, audience: AUD })).toThrow();
  });

  it('signs nobody in, and says so, when the audience is empty', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Invalid rather than missing, so a dev user doesn't stand in either.
      const withToken = new Headers({ 'cf-access-jwt-assertion': await sign() });
      for (const audience of ['', [], [' ', '']]) {
        const source = resolveIdentitySource({ teamDomain: TEAM, audience });
        expect(await source(withToken)).toEqual(INVALID);
        expect(await source(new Headers())).toEqual(INVALID);
      }
      expect(error).toHaveBeenCalledWith(expect.stringContaining('audience (AUD) tag'));
    } finally {
      error.mockRestore();
    }
  });

  it('binds a fresh plugin per request and leaves a shared one alone', () => {
    const plugin = cloudflareAccess({ teamDomain: TEAM, audience: AUD });
    const options = { plugins: [plugin] };
    const request = { request: new Request('https://app.test/'), dev: false };
    const bound = bindVoidAuthRequest(options, request);
    expect(bound).not.toBe(options);
    expect(bound.plugins?.[0]).not.toBe(plugin);
    expect(bound.plugins?.[0]).toMatchObject({ id: 'cloudflare-access' });
    expect(options.plugins[0]).toBe(plugin);
    const other = { plugins: [{ id: 'other' }] };
    expect(bindVoidAuthRequest(other, request)).toBe(other);
  });
});

describe('behind Void platform dispatch', () => {
  const platformEnv = { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' };
  const dispatched = new Headers({
    'void-access-email': 'Person@Example.com',
    'void-access-sub': 'person-id',
    'void-access-name': encodeURIComponent('Person Émile'),
    'void-access-project': 'project-a',
    'void-access-audience': AUD,
  });
  const identity = (env: Record<string, unknown>, headers: HeadersInit = dispatched) =>
    envContext.run(env, () => getAccessIdentity(new Request('https://app.test/', { headers })));

  it('getAccessIdentity() returns the identity dispatch verified', () => {
    expect(identity(platformEnv)).toEqual({
      email: 'Person@Example.com',
      name: 'Person Émile',
      sub: 'person-id',
    });
  });

  it('getAccessIdentity() returns a null name when the token carried none', () => {
    const headers = new Headers(dispatched);
    headers.delete('void-access-name');
    expect(identity(platformEnv, headers)).toMatchObject({ name: null });
  });

  it('getAccessIdentity() returns null on a public project', () => {
    expect(identity(platformEnv, {})).toBeNull();
  });

  it('getAccessIdentity() returns null for an identity verified for another project', () => {
    expect(identity({ ...platformEnv, __PROJECT_ID: 'project-b' })).toBeNull();
  });

  it('getAccessIdentity() ignores the headers where no dispatch owns them', () => {
    // A native deploy, the dev server, or a platform too old to own these headers.
    expect(identity({ __PROJECT_ID: 'project-a' })).toBeNull();
  });

  it('cloudflareAccess() signs in from the identity dispatch verified', async () => {
    const source = resolveIdentitySource({ teamDomain: TEAM, audience: AUD });
    expect(await envContext.run(platformEnv, () => source(dispatched))).toEqual({
      status: 'verified',
      identity: { email: 'person@example.com', name: 'Person Émile' },
    });
    expect(await envContext.run(platformEnv, () => source(new Headers()))).toEqual({
      status: 'missing',
    });
  });

  it('getAccessIdentity() returns null on a host whose Access the platform does not manage', () => {
    const headers = new Headers(dispatched);
    headers.delete('void-access-project');
    expect(identity(platformEnv, headers)).toBeNull();
  });

  it('cloudflareAccess() refuses an identity verified for an audience the app does not accept', async () => {
    const source = resolveIdentitySource({ teamDomain: TEAM, audience: 'other-aud' });
    expect(await envContext.run(platformEnv, () => source(dispatched))).toEqual({
      status: 'invalid',
    });
  });

  it('cloudflareAccess() still verifies the token itself elsewhere', async () => {
    const source = resolveIdentitySource({ teamDomain: TEAM, audience: AUD });
    // Dispatch headers alone prove nothing without the platform binding.
    expect(await envContext.run({}, () => source(dispatched))).toEqual({ status: 'missing' });
  });
});

describe('getAccessIdentity() on the dev server', () => {
  const dev = globalThis as { [DEV_ACCESS_EMAIL]?: string };

  afterEach(() => {
    delete dev[DEV_ACCESS_EMAIL];
  });

  it('returns the identity from VOID_DEV_ACCESS_EMAIL that the dev route module set', () => {
    dev[DEV_ACCESS_EMAIL] = 'dev@example.com';
    const identity = envContext.run({}, () => getAccessIdentity(new Request('https://app.test/')));
    expect(identity).toEqual({ email: 'dev@example.com', name: null, sub: null });
  });

  it('never replaces the platform identity', () => {
    dev[DEV_ACCESS_EMAIL] = 'dev@example.com';
    const platform = { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'p' };
    const request = (headers: Record<string, string>) =>
      envContext.run(platform, () =>
        getAccessIdentity(new Request('https://app.test/', { headers })),
      );
    expect(
      request({ 'void-access-project': 'p', 'void-access-email': 'person@example.com' }),
    ).toEqual({ email: 'person@example.com', name: null, sub: null });
    // A request dispatch rejected never reaches the app; one without an email has no identity.
    expect(request({ 'void-access-project': 'p' })).toBeNull();
  });
});
