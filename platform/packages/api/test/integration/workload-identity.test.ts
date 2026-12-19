import { createLocalJWKSet, jwtVerify } from 'jose';
import type { JSONWebKeySet } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import app from '../../src/index.ts';
import { platformAuthSettings } from '../../src/schema.ts';
import { parseWorkloadIdentityKeys, signWorkloadToken } from '../../src/workload-identity.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const origin = 'https://api.example.com';
const issuer = `${origin}/oidc`;
type Bindings = TestEnv &
  Partial<
    Record<
      | 'WORKLOAD_IDENTITY_ISSUER'
      | 'WORKLOAD_IDENTITY_KEYS_JSON'
      | 'WORKLOAD_IDENTITY_ACTIVE_KID'
      | 'PLATFORM_AUTH_DATABASE_UNCACHED',
      string
    >
  >;
let env: TestEnv;
let keysJson: string;

beforeAll(async () => {
  env = await setupEnv();
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ['sign', 'verify'],
  );
  keysJson = JSON.stringify({ k1: await crypto.subtle.exportKey('jwk', pair.privateKey) });
});
afterAll(teardownEnv);
beforeEach(() => clearTables(env.db));

function enabled(): Bindings {
  return {
    ...env,
    WORKLOAD_IDENTITY_ISSUER: issuer,
    WORKLOAD_IDENTITY_KEYS_JSON: keysJson,
    WORKLOAD_IDENTITY_ACTIVE_KID: 'k1',
  };
}

function get(path: string, bindings: Bindings, init?: RequestInit) {
  return app.fetch(new Request(`${origin}${path}`, init), bindings);
}

describe('workload identity issuer', () => {
  it('is not found while the feature is off', async () => {
    expect((await get('/oidc/.well-known/openid-configuration', env)).status).toBe(404);
    expect((await get('/oidc/.well-known/jwks.json', env)).status).toBe(404);
  });

  it('publishes discovery and a JWKS that verifies the proxy’s tokens', async () => {
    const bindings = enabled();
    const discovery = await get('/oidc/.well-known/openid-configuration', bindings);
    expect(discovery.status).toBe(200);
    expect(discovery.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(await discovery.json()).toEqual({
      issuer,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      response_types_supported: ['id_token'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      claims_supported: ['iss', 'sub', 'aud', 'iat', 'nbf', 'exp', 'jti'],
    });

    const jwks = await get('/oidc/.well-known/jwks.json', bindings);
    expect(jwks.status).toBe(200);
    const body = await jwks.json<JSONWebKeySet>();
    expect(JSON.stringify(body)).not.toMatch(/"(d|p|q|dp|dq|qi)"/);

    const { token } = await signWorkloadToken(parseWorkloadIdentityKeys(bindings)!, {
      issuer,
      projectId: 'proj_abc123def456',
      audience: 'sts.example.com',
      lifetimeSeconds: 300,
      now: Math.floor(Date.now() / 1000),
      jti: 'jti-1',
    });
    const { payload } = await jwtVerify(token, createLocalJWKSet(body), {
      issuer,
      audience: 'sts.example.com',
    });
    expect(payload.sub).toBe('project:proj_abc123def456');
  });

  it('reports a broken key configuration without exposing it', async () => {
    const response = await get('/oidc/.well-known/jwks.json', {
      ...enabled(),
      WORKLOAD_IDENTITY_ACTIVE_KID: 'missing',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'workload_identity_unavailable' });
  });

  it('stays reachable without an Access assertion when company protection is on', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({
      protection: {
        teamDomain: 'https://company.cloudflareaccess.com',
        applications: [{ origin, audience: 'api-aud' }],
      },
      admission: { mode: 'company', access: true, connections: [] },
    });
    const bindings = { ...enabled(), PLATFORM_AUTH_DATABASE_UNCACHED: 'true' };
    expect((await get('/oidc/.well-known/openid-configuration', bindings)).status).toBe(200);
    expect((await get('/oidc/.well-known/jwks.json', bindings)).status).toBe(200);
    // Only the two documents are exempt.
    expect((await get('/oidc/.well-known/other', bindings)).status).toBe(403);
    expect((await get('/oidc/.well-known/jwks.json', bindings, { method: 'POST' })).status).toBe(
      403,
    );
  });
});
