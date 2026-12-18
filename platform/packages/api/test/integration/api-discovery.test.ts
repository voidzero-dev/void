import { PLATFORM_DISABLED_KEY } from '@void/platform';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import app from '../../src/index.ts';
import { clearTables, MemoryKVNamespace, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

// A sign-in imports login settings, which change what discovery publishes.
beforeEach(async () => {
  await clearTables(env.db);
});

/**
 * Routing KV of its own with the platform disabled. The API keeps its read of the flag per
 * routing binding for a few seconds, so a case that disables the platform must not share one.
 */
async function disabledRouting(): Promise<KVNamespace> {
  const routing = new MemoryKVNamespace();
  await routing.put(PLATFORM_DISABLED_KEY, 'disabled');
  return routing as unknown as KVNamespace;
}

describe('GET /.well-known/void-platform', () => {
  it('describes existing Void Cloud without exposing resource ids or credentials', async () => {
    const response = await app.fetch(
      new Request('https://api.void.cloud/.well-known/void-platform'),
      env,
    );
    expect(response.status).toBe(200);
    const document = await response.json<Record<string, unknown>>();
    expect(document).toMatchObject({
      apiUrl: 'https://api.void.cloud',
      applicationDomain: 'void.app',
      displayName: 'Void Cloud',
      proxyUrl: 'https://proxy.void.cloud',
      schemaVersion: 1,
      usageProtocolVersion: 2,
    });
    const serialized = JSON.stringify(document);
    expect(serialized).not.toMatch(/token|secret|accountId|zoneId|resource/i);
  });

  it('publishes a self-hosted installation identity and capability set', async () => {
    const selfHostedEnv = {
      ...env,
      PLATFORM_CAPABILITIES: JSON.stringify({
        ai: true,
        customDomains: false,
        email: false,
        githubActions: false,
        githubOAuth: true,
        googleOAuth: false,
        managedBuilds: false,
        sandbox: false,
      }),
      PLATFORM_DISPLAY_NAME: 'Developer Platform Experience',
      PLATFORM_INSTALLATION_ID: 'dpx-a1b2c3d4',
      PLATFORM_VERSION: '0.10.13',
      PROXY_URL: 'https://proxy.platform.example.com',
      SITE_DOMAIN: 'apps.example.com',
    };
    const response = await app.fetch(
      new Request('https://platform.example.com/.well-known/void-platform'),
      selfHostedEnv,
    );
    expect(await response.json()).toMatchObject({
      apiUrl: 'https://platform.example.com',
      applicationDomain: 'apps.example.com',
      authenticationProviders: ['github'],
      displayName: 'Developer Platform Experience',
      installationId: 'dpx-a1b2c3d4',
      platformVersion: '0.10.13',
      proxyUrl: 'https://proxy.platform.example.com',
      usageProtocolVersion: 2,
    });

    const google = await app.fetch(
      new Request(
        'https://platform.example.com/auth/login?redirect=http://localhost:8787/callback&provider=google',
      ),
      selfHostedEnv,
    );
    // The first sign-in imports the login settings, which enable only the configured providers.
    expect(google.status).toBe(404);
    expect(await google.json()).toMatchObject({ error: 'provider_unavailable' });

    const managedBuild = await app.fetch(
      new Request('https://platform.example.com/github/install-url'),
      selfHostedEnv,
    );
    expect(managedBuild.status).toBe(501);
    expect(await managedBuild.json()).toMatchObject({ capability: 'managedBuilds' });

    const webhookIngress = await app.fetch(
      new Request('https://platform.example.com/internal/github-webhook', { method: 'POST' }),
      selfHostedEnv,
    );
    expect(webhookIngress.status).toBe(501);
    expect(await webhookIngress.json()).toMatchObject({ capability: 'managedBuilds' });
  });

  it.each([
    ['void 1.18 status', {}, 'Platform disabled'],
    ['a versioned client', { 'X-Void-CLI-Version': '1.19.0' }, 'platform_disabled'],
  ])('reports disabled traffic to %s', async (_client, headers, error) => {
    const response = await app.fetch(
      new Request('https://api.void.cloud/.well-known/void-platform', { headers }),
      { ...env, ROUTING: await disabledRouting(), PLATFORM_INSTALLATION_ID: 'installation-id' },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error, message: expect.any(String) });
  });

  it('distinguishes maintenance from a disabled platform for unversioned status requests', async () => {
    const response = await app.fetch(
      new Request('https://api.void.cloud/.well-known/void-platform'),
      { ...env, PLATFORM_TRAFFIC_STATE: 'staging' },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: 'Platform disabled',
      reason: 'maintenance',
    });
  });

  it('admits installer discovery while public traffic is disabled', async () => {
    const response = await app.fetch(
      new Request('https://api.void.cloud/.well-known/void-platform', {
        headers: { 'X-Void-Platform-Probe': 'probe-token' },
      }),
      {
        ...env,
        ROUTING: await disabledRouting(),
        PLATFORM_HEALTH_PROBE_TOKEN: 'probe-token',
        PLATFORM_INSTALLATION_ID: 'installation-id',
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ schemaVersion: 1 });
  });

  it('rejects the legacy public installer header while disabled', async () => {
    const response = await app.fetch(
      new Request('https://api.void.cloud/.well-known/void-platform', {
        headers: { 'X-Health-Check': 'void-admin' },
      }),
      {
        ...env,
        ROUTING: await disabledRouting(),
        PLATFORM_HEALTH_PROBE_TOKEN: 'probe-token',
        PLATFORM_INSTALLATION_ID: 'installation-id',
      },
    );
    expect(response.status).toBe(503);
  });
});
