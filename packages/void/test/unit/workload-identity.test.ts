import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { envContext } from '../../src/runtime/env/raw.ts';
import {
  clearWorkloadIdentityKeySets,
  getWorkloadToken,
  verifyWorkloadToken,
} from '../../src/runtime/workload-identity/index.ts';

const ISSUER = 'https://api.example.com/oidc';
const RECEIVER = 'proj_receiver0000';
let privateKey: CryptoKey;
let jwks: { keys: Array<Record<string, unknown>> };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
});
afterEach(() => {
  clearWorkloadIdentityKeySets();
  vi.unstubAllGlobals();
});

function sign(claims: Record<string, unknown> = {}, key: CryptoKey = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    sub: 'project:proj_caller000000',
    aud: `project:${RECEIVER}`,
    iat: now,
    nbf: now,
    exp: now + 300,
    jti: crypto.randomUUID(),
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .sign(key);
}

function serveJwks() {
  const fetch = vi.fn(async (input: string | URL | Request) => {
    expect(String(input instanceof Request ? input.url : input)).toBe(
      `${ISSUER}/.well-known/jwks.json`,
    );
    return Response.json(jwks);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const platform = { __VOID_IDENTITY_ISSUER: ISSUER, __PROJECT_ID: RECEIVER };

function verify(authorization?: string, env: Record<string, unknown> = platform) {
  const headers = new Headers(authorization ? { Authorization: authorization } : {});
  return envContext.run(env, () => verifyWorkloadToken({ headers }));
}

describe('getWorkloadToken', () => {
  it('mints through the platform binding with the caller’s audience and lifetime', async () => {
    const token = vi.fn(async () => ({ token: 'jwt', expiresAt: 1 }));
    const result = await envContext.run({ __VOID_IDENTITY: { token } }, () =>
      getWorkloadToken({ audience: 'sts.example.com', lifetimeSeconds: 120 }),
    );
    expect(result).toEqual({ token: 'jwt', expiresAt: 1 });
    expect(token).toHaveBeenCalledWith({ audience: 'sts.example.com', lifetimeSeconds: 120 });
  });

  it('names the requirement without the platform binding', async () => {
    await expect(
      envContext.run({}, () => getWorkloadToken({ audience: 'sts.example.com' })),
    ).rejects.toThrow('void platform upgrade --workload-identity');
  });
});

describe('verifyWorkloadToken', () => {
  it('returns the calling project for a token addressed to this project', async () => {
    const fetch = serveJwks();
    expect(await verify(`Bearer ${await sign()}`)).toEqual({ projectId: 'proj_caller000000' });
    expect(await verify(`Bearer ${await sign()}`)).toEqual({ projectId: 'proj_caller000000' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another project', { aud: 'project:proj_other0000000' }],
    ['another issuer', { iss: 'https://api.other.example/oidc' }],
    ['an expired token', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['a subject that is not a project', { sub: 'user:someone' }],
  ])('rejects a token for %s', async (_name, claims) => {
    serveJwks();
    expect(await verify(`Bearer ${await sign(claims)}`)).toBeNull();
  });

  it('rejects a token signed with a key outside the JWKS', async () => {
    serveJwks();
    const other = await generateKeyPair('RS256');
    expect(await verify(`Bearer ${await sign({}, other.privateKey)}`)).toBeNull();
  });

  it('returns null without a bearer token', async () => {
    const fetch = serveJwks();
    expect(await verify()).toBeNull();
    expect(await verify('Basic abc')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('verifies against the platform’s current issuer, not the one recorded at deploy', async () => {
    const moved = 'https://platform.example.com/oidc';
    const fetch = vi.fn(async (input: string | URL | Request) => {
      expect(String(input instanceof Request ? input.url : input)).toBe(
        `${moved}/.well-known/jwks.json`,
      );
      return Response.json(jwks);
    });
    vi.stubGlobal('fetch', fetch);
    const issuer = vi.fn(async () => moved);
    const env = { ...platform, __VOID_IDENTITY: { token: vi.fn(), issuer } };
    expect(await verify(`Bearer ${await sign({ iss: moved })}`, env)).toEqual({
      projectId: 'proj_caller000000',
    });
    // A token from before the change names the old issuer and is refused.
    expect(await verify(`Bearer ${await sign()}`, env)).toBeNull();
  });

  it('falls back to the recorded issuer when the platform cannot report one', async () => {
    serveJwks();
    const issuer = vi.fn(async () => {
      throw new Error('method not found');
    });
    const env = { ...platform, __VOID_IDENTITY: { token: vi.fn(), issuer } };
    expect(await verify(`Bearer ${await sign()}`, env)).toEqual({ projectId: 'proj_caller000000' });
  });

  it('names the requirement without the issuer binding', async () => {
    await expect(verify('Bearer x', { __PROJECT_ID: RECEIVER })).rejects.toThrow(
      'void platform upgrade --workload-identity',
    );
  });
});
