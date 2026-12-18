import { clearWorkloadIdentityKeyCache } from '@voidcloud/api/workload-identity';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '../../src/platform-lifecycle.ts';
import type { Env } from '../../src/types.ts';
import {
  mintWorkloadToken,
  WORKLOAD_IDENTITY_UNAVAILABLE,
  workloadIdentityIssuer,
} from '../../src/workload-identity.ts';

const PROJECT_ID = 'proj_abc123def456';
const ISSUER = 'https://api.example.com/oidc';

async function keysJson(): Promise<string> {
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
  return JSON.stringify({
    k1: await crypto.subtle.exportKey('jwk', (pair as CryptoKeyPair).privateKey),
  });
}

async function createEnv(
  options: {
    configured?: boolean;
    kv?: Record<string, string>;
    issuer?: boolean;
    limited?: boolean;
  } = {},
) {
  const kv = new Map(Object.entries(options.kv ?? {}));
  const configured = options.configured ?? true;
  return {
    ROUTING: { get: vi.fn(async (key: string) => kv.get(key) ?? null) },
    PLATFORM_INSTALLATION_ID: 'installation',
    ...(configured
      ? { WORKLOAD_IDENTITY_KEYS_JSON: await keysJson(), WORKLOAD_IDENTITY_ACTIVE_KID: 'k1' }
      : {}),
    ...(options.issuer === false ? {} : { WORKLOAD_IDENTITY_ISSUER: ISSUER }),
    WORKLOAD_IDENTITY_RATE_LIMIT: {
      limit: vi.fn(async ({ key }: { key: string }) => ({
        success: !options.limited || key !== PROJECT_ID,
      })),
    },
  } as unknown as Env;
}

function claims(token: string): Record<string, unknown> {
  const part = (token.split('.')[1] ?? '').replaceAll('-', '+').replaceAll('_', '/');
  const value: unknown = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
  return value as Record<string, unknown>;
}

afterEach(() => clearWorkloadIdentityKeyCache());

describe('mintWorkloadToken', () => {
  it('signs for the project named by the binding props', async () => {
    const { token, expiresAt } = await mintWorkloadToken(
      await createEnv(),
      PROJECT_ID,
      { audience: 'project:proj_other0000000', lifetimeSeconds: 120 },
      () => 5000,
    );
    expect(claims(token)).toMatchObject({
      iss: ISSUER,
      sub: `project:${PROJECT_ID}`,
      aud: 'project:proj_other0000000',
      exp: 5120,
    });
    expect(expiresAt).toBe(5120);
  });

  it('ignores a project ID passed in the options', async () => {
    const { token } = await mintWorkloadToken(await createEnv(), PROJECT_ID, {
      audience: 'aud',
      projectId: 'proj_attacker00000',
    });
    expect(claims(token).sub).toBe(`project:${PROJECT_ID}`);
  });

  it('gives every token its own jti', async () => {
    const env = await createEnv();
    const first = await mintWorkloadToken(env, PROJECT_ID, { audience: 'aud' });
    const second = await mintWorkloadToken(env, PROJECT_ID, { audience: 'aud' });
    expect(claims(first.token).jti).not.toBe(claims(second.token).jti);
  });

  it('refuses a binding without a valid project identity', async () => {
    await expect(
      mintWorkloadToken(await createEnv(), undefined, { audience: 'aud' }),
    ).rejects.toThrow(/no valid project identity/);
    await expect(
      mintWorkloadToken(await createEnv(), 'not-a-project', { audience: 'aud' }),
    ).rejects.toThrow(/no valid project identity/);
  });

  it('refuses while the feature is off', async () => {
    await expect(
      mintWorkloadToken(await createEnv({ configured: false }), PROJECT_ID, { audience: 'aud' }),
    ).rejects.toThrow(WORKLOAD_IDENTITY_UNAVAILABLE);
    await expect(
      mintWorkloadToken(await createEnv({ issuer: false }), PROJECT_ID, { audience: 'aud' }),
    ).rejects.toThrow(WORKLOAD_IDENTITY_UNAVAILABLE);
  });

  it('refuses a suspended project', async () => {
    const env = await createEnv({ kv: { [`project-suspended:${PROJECT_ID}`]: 'admin' } });
    await expect(mintWorkloadToken(env, PROJECT_ID, { audience: 'aud' })).rejects.toThrow(
      /suspended/,
    );
  });

  it('refuses while the platform is disabled', async () => {
    const env = await createEnv({ kv: { [PLATFORM_DISABLED_KEY]: PLATFORM_DISABLED_VALUE } });
    await expect(mintWorkloadToken(env, PROJECT_ID, { audience: 'aud' })).rejects.toThrow(
      'Platform disabled',
    );
  });

  it('refuses a project over its mint rate limit', async () => {
    const env = await createEnv({ limited: true });
    await expect(mintWorkloadToken(env, PROJECT_ID, { audience: 'aud' })).rejects.toThrow(
      /rate limit/,
    );
    expect(env.WORKLOAD_IDENTITY_RATE_LIMIT?.limit).toHaveBeenCalledWith({ key: PROJECT_ID });
  });

  it('validates the audience and lifetime', async () => {
    const env = await createEnv();
    await expect(mintWorkloadToken(env, PROJECT_ID, {})).rejects.toThrow(/audience/);
    await expect(mintWorkloadToken(env, PROJECT_ID, { audience: 'has space' })).rejects.toThrow(
      /audience/,
    );
    await expect(
      mintWorkloadToken(env, PROJECT_ID, { audience: 'aud', lifetimeSeconds: 901 }),
    ).rejects.toThrow(/lifetimeSeconds/);
  });
});

describe('workloadIdentityIssuer', () => {
  it('returns the issuer the proxy signs with now', async () => {
    expect(workloadIdentityIssuer(await createEnv())).toBe(ISSUER);
  });

  it('refuses while the feature is off', async () => {
    expect(() => workloadIdentityIssuer({} as Env)).toThrow(WORKLOAD_IDENTITY_UNAVAILABLE);
  });
});
