import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  clearWorkloadIdentityKeyCache,
  isWorkloadIdentityAudience,
  isWorkloadIdentityDiscoveryRequest,
  parseWorkloadIdentityKeys,
  signWorkloadToken,
  workloadIdentityBindingIssuer,
  workloadIdentityIssuer,
  workloadIdentityJwks,
  workloadIdentityLifetime,
  WorkloadIdentityConfigError,
} from '../../src/workload-identity.ts';

const ALGORITHM = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

async function privateJwk(): Promise<JsonWebKey> {
  const pair = await crypto.subtle.generateKey(
    { ...ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['sign', 'verify'],
  );
  return crypto.subtle.exportKey('jwk', pair.privateKey);
}

function decode(part: string): Record<string, unknown> {
  const normalized = part.replaceAll('-', '+').replaceAll('_', '/');
  const value: unknown = JSON.parse(
    atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')),
  );
  return value as Record<string, unknown>;
}

function bytes(part: string): Uint8Array<ArrayBuffer> {
  const normalized = part.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

afterEach(() => clearWorkloadIdentityKeyCache());

describe('parseWorkloadIdentityKeys', () => {
  it('returns null when the feature is not configured', () => {
    expect(parseWorkloadIdentityKeys({})).toBeNull();
  });

  it('requires both secrets together', () => {
    expect(() => parseWorkloadIdentityKeys({ WORKLOAD_IDENTITY_ACTIVE_KID: 'k1' })).toThrow(
      WorkloadIdentityConfigError,
    );
    expect(() => parseWorkloadIdentityKeys({ WORKLOAD_IDENTITY_KEYS_JSON: '{}' })).toThrow(
      WorkloadIdentityConfigError,
    );
  });

  it('rejects an active key that is not in the set', async () => {
    const jwk = await privateJwk();
    expect(() =>
      parseWorkloadIdentityKeys({
        WORKLOAD_IDENTITY_KEYS_JSON: JSON.stringify({ k1: jwk }),
        WORKLOAD_IDENTITY_ACTIVE_KID: 'k2',
      }),
    ).toThrow(/missing from WORKLOAD_IDENTITY_KEYS_JSON/);
  });

  it('rejects a public key, so the proxy cannot be configured without signing material', async () => {
    const { n, e } = await privateJwk();
    expect(() =>
      parseWorkloadIdentityKeys({
        WORKLOAD_IDENTITY_KEYS_JSON: JSON.stringify({ k1: { kty: 'RSA', n, e } }),
        WORKLOAD_IDENTITY_ACTIVE_KID: 'k1',
      }),
    ).toThrow(/private RSA JWK/);
  });

  it('rejects malformed JSON and key IDs', () => {
    expect(() =>
      parseWorkloadIdentityKeys({
        WORKLOAD_IDENTITY_KEYS_JSON: 'not json',
        WORKLOAD_IDENTITY_ACTIVE_KID: 'k1',
      }),
    ).toThrow(/valid JSON/);
    expect(() =>
      parseWorkloadIdentityKeys({
        WORKLOAD_IDENTITY_KEYS_JSON: JSON.stringify({ 'bad kid': {} }),
        WORKLOAD_IDENTITY_ACTIVE_KID: 'bad kid',
      }),
    ).toThrow(/not valid/);
  });
});

describe('workloadIdentityJwks', () => {
  it('publishes only the public half of every retained key', async () => {
    const keys = parseWorkloadIdentityKeys({
      WORKLOAD_IDENTITY_KEYS_JSON: JSON.stringify({
        old: await privateJwk(),
        new: await privateJwk(),
      }),
      WORKLOAD_IDENTITY_ACTIVE_KID: 'new',
    })!;
    const jwks = workloadIdentityJwks(keys);
    expect(jwks.keys.map((key) => key.kid).sort()).toEqual(['new', 'old']);
    for (const key of jwks.keys) {
      expect(Object.keys(key).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
    }
  });
});

describe('signWorkloadToken', () => {
  it('signs the 0104 claims with the active key, verifiable from the JWKS', async () => {
    const keys = parseWorkloadIdentityKeys({
      WORKLOAD_IDENTITY_KEYS_JSON: JSON.stringify({
        old: await privateJwk(),
        k2: await privateJwk(),
      }),
      WORKLOAD_IDENTITY_ACTIVE_KID: 'k2',
    })!;
    const { token, expiresAt } = await signWorkloadToken(keys, {
      issuer: 'https://api.example.com/oidc',
      projectId: 'proj_abc123def456',
      audience: 'sts.example.com',
      lifetimeSeconds: 300,
      now: 1000,
      jti: 'jti-1',
    });
    const [header, payload, signature] = token.split('.');
    expect(decode(header ?? '')).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'k2' });
    expect(decode(payload ?? '')).toEqual({
      iss: 'https://api.example.com/oidc',
      sub: 'project:proj_abc123def456',
      aud: 'sts.example.com',
      iat: 1000,
      nbf: 1000,
      exp: 1300,
      jti: 'jti-1',
    });
    expect(expiresAt).toBe(1300);

    const publicJwk = workloadIdentityJwks(keys).keys.find((key) => key.kid === 'k2')!;
    const verifier = await crypto.subtle.importKey('jwk', publicJwk, ALGORITHM, false, ['verify']);
    const valid = await crypto.subtle.verify(
      ALGORITHM,
      verifier,
      bytes(signature ?? ''),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    expect(valid).toBe(true);
  });

  it('verifies with an independent JOSE implementation', async () => {
    const keys = parseWorkloadIdentityKeys({
      WORKLOAD_IDENTITY_KEYS_JSON: JSON.stringify({ k1: await privateJwk() }),
      WORKLOAD_IDENTITY_ACTIVE_KID: 'k1',
    })!;
    const now = Math.floor(Date.now() / 1000);
    const { token } = await signWorkloadToken(keys, {
      issuer: 'https://api.example.com/oidc',
      projectId: 'proj_abc123def456',
      audience: 'project:proj_receiver0000',
      lifetimeSeconds: 300,
      now,
      jti: 'jti-2',
    });
    const { payload } = await jwtVerify(
      token,
      createLocalJWKSet({ keys: [...workloadIdentityJwks(keys).keys] }),
      {
        issuer: 'https://api.example.com/oidc',
        audience: 'project:proj_receiver0000',
        algorithms: ['RS256'],
      },
    );
    expect(payload.sub).toBe('project:proj_abc123def456');
  });
});

describe('request validation', () => {
  it('accepts audiences of 1 to 256 printable ASCII characters', () => {
    expect(isWorkloadIdentityAudience('project:proj_abc123def456')).toBe(true);
    expect(isWorkloadIdentityAudience('a'.repeat(256))).toBe(true);
    expect(isWorkloadIdentityAudience('')).toBe(false);
    expect(isWorkloadIdentityAudience('a'.repeat(257))).toBe(false);
    expect(isWorkloadIdentityAudience('has space')).toBe(false);
    expect(isWorkloadIdentityAudience(['a'])).toBe(false);
  });

  it('defaults the lifetime to 300 and bounds it to 60..900 whole seconds', () => {
    expect(workloadIdentityLifetime(undefined)).toBe(300);
    expect(workloadIdentityLifetime(60)).toBe(60);
    expect(workloadIdentityLifetime(900)).toBe(900);
    expect(workloadIdentityLifetime(59)).toBeNull();
    expect(workloadIdentityLifetime(901)).toBeNull();
    expect(workloadIdentityLifetime(120.5)).toBeNull();
    expect(workloadIdentityLifetime('300')).toBeNull();
  });

  it('exempts only GET and HEAD of the two discovery documents', () => {
    expect(
      isWorkloadIdentityDiscoveryRequest('GET', '/oidc/.well-known/openid-configuration'),
    ).toBe(true);
    expect(isWorkloadIdentityDiscoveryRequest('HEAD', '/oidc/.well-known/jwks.json')).toBe(true);
    expect(isWorkloadIdentityDiscoveryRequest('POST', '/oidc/.well-known/jwks.json')).toBe(false);
    expect(isWorkloadIdentityDiscoveryRequest('GET', '/oidc/.well-known/other')).toBe(false);
    expect(isWorkloadIdentityDiscoveryRequest('GET', '/oidc/.well-known/jwks.json/')).toBe(false);
  });

  it('binds the issuer only when the keys are usable', async () => {
    const keys = JSON.stringify({ k1: await privateJwk() });
    const issuer = 'https://api.example.com/oidc';
    expect(workloadIdentityBindingIssuer({})).toBeUndefined();
    expect(workloadIdentityBindingIssuer({ WORKLOAD_IDENTITY_ISSUER: issuer })).toBeUndefined();
    expect(
      workloadIdentityBindingIssuer({
        WORKLOAD_IDENTITY_ISSUER: issuer,
        WORKLOAD_IDENTITY_KEYS_JSON: keys,
        WORKLOAD_IDENTITY_ACTIVE_KID: 'k1',
      }),
    ).toBe(issuer);
    expect(
      workloadIdentityBindingIssuer({
        WORKLOAD_IDENTITY_ISSUER: issuer,
        WORKLOAD_IDENTITY_KEYS_JSON: keys,
        WORKLOAD_IDENTITY_ACTIVE_KID: 'missing',
      }),
    ).toBeUndefined();
  });

  it('derives the issuer from the API origin', () => {
    expect(workloadIdentityIssuer('https://api.example.com/some/path')).toBe(
      'https://api.example.com/oidc',
    );
  });
});
