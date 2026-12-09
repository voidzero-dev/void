import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  platformInstallerHealthAccessAppName,
  recordInstallationStep,
} from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { log } from '../../src/cli/interactive-prompts.ts';
import {
  ensurePlatformAccessHealthChecks,
  hasRecordedLegacyDispatchHealthApps,
  platformAccessHealthTargets,
} from '../../src/cli/platform-access-health.ts';
import {
  PlatformCloudflareApiError,
  PlatformCloudflareClient,
} from '../../src/cli/platform-cloudflare.ts';
import type { PlatformInstallPlan } from '../../src/cli/platform-plan.ts';
import { platformAccessFixture } from '../fixtures/platform-access.ts';

function fixture(workersDev = false, options?: { defaultDeny?: boolean }) {
  const env = platformAccessFixture(options);
  const deployment = createPlatformDeploymentManifest({
    installationSlug: 'team',
    displayName: 'Team',
    authentication: { providers: ['github'], configurable: true, accessProtection: true },
    application: workersDev
      ? {
          baseDomain: 'account.workers.dev',
          zoneName: '',
          workersDev: { subdomain: 'account', installationId: 'team-installation' },
        }
      : { baseDomain: 'apps.example.com', zoneName: 'example.com' },
  });
  const manifest = createPlatformInstallationManifest({
    account: { id: 'account', name: 'Account' },
    createdAt: new Date(0).toISOString(),
    deployment,
    id: 'team-installation',
    ownershipNonce: 'a'.repeat(43),
    platformVersion: '1.0.0',
  });
  const plan: PlatformInstallPlan = {
    account: manifest.account,
    actions: [],
    apiUrl: 'https://api.example.com',
    proxyUrl: 'https://proxy.example.com',
    installationId: manifest.id,
    deployment,
    workersSubdomain: 'account',
    zone: null,
  };
  const checkpoint: Record<string, string> = {
    accessSetupSpecJson: JSON.stringify({ mode: 'create' }),
  };
  const input = {
    plan,
    manifest,
    client: env.transport,
    checkpoint,
    save: (encoded: string) => {
      checkpoint.accessHealthProvisioningJson = encoded;
    },
  };
  return { env, input };
}

beforeEach(() => vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', ''));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('protected platform health checks', () => {
  it.each([false, true])(
    'does not reuse completed app setup credentials during maintenance (platform protection: %s)',
    async (protection) => {
      const { env, input } = fixture();
      const deployment = createPlatformDeploymentManifest({
        ...input.plan.deployment,
        appAccess: 'public',
        authentication: {
          providers: ['github'],
          ...(protection ? { accessProtection: true } : {}),
        },
      });
      const completedAt = new Date().toISOString();
      const manifest = recordInstallationStep(
        { ...input.manifest, deployment },
        { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
        completedAt,
      );
      const retiredToken = vi
        .spyOn(PlatformCloudflareClient.prototype, 'request')
        .mockRejectedValue(new PlatformCloudflareApiError('retired app setup token', 403));
      await ensurePlatformAccessHealthChecks({
        ...input,
        plan: { ...input.plan, deployment },
        manifest,
        checkpoint: {
          ...input.checkpoint,
          appAccessSetupJson: JSON.stringify({
            version: 1,
            accountId: 'account',
            mode: 'public',
            managed: true,
            apiToken: 'retired-app-token',
            identityProviderIds: [],
            policyIds: [],
          }),
        },
      });
      expect(retiredToken).not.toHaveBeenCalled();
      expect(env.apps.size).toBe(protection ? 1 : 0);
    },
  );

  it('uses app-management authority for scoped health access without platform Access protection', async () => {
    const { env, input } = fixture(true);
    const deployment = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      appAccess: 'public',
      authentication: { providers: ['github'] },
    });
    const appAccessSetupJson = JSON.stringify({
      version: 1,
      accountId: 'account',
      mode: 'public',
      managed: true,
      apiToken: 'app-management',
      identityProviderIds: [],
      policyIds: [],
    });
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      env.transport.request,
    );
    await ensurePlatformAccessHealthChecks({
      ...input,
      plan: { ...input.plan, deployment },
      manifest: { ...input.manifest, deployment },
      checkpoint: { appAccessSetupJson },
    });
    expect([...env.apps.values()]).toMatchObject([
      {
        domain: `${deployment.resources.dispatchWorker}.account.workers.dev/health`,
        policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
      },
    ]);
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });
  it.each([false, true])(
    'creates and reuses only the reserved health path (workers.dev: %s)',
    async (workersDev) => {
      const { env, input } = fixture(workersDev);
      const destination = workersDev
        ? `${input.plan.deployment.resources.dispatchWorker}.account.workers.dev/health`
        : 'void-platform-health.apps.example.com/health';
      await ensurePlatformAccessHealthChecks(input);
      const app = [...env.apps.values()][0];
      expect(app).toMatchObject({
        type: 'self_hosted',
        domain: destination,
        destinations: [{ type: 'public', uri: destination }],
        policies: [
          {
            name: 'Void platform health check',
            decision: 'bypass',
            precedence: 1,
            include: [{ everyone: {} }],
          },
        ],
      });
      expect(app).not.toHaveProperty('target_criteria');
      expect(env.tokens.size).toBe(0);
      expect(
        JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
          platformAccessHealthTargets(input.plan)[0].key
        ],
      ).toMatchObject({ id: app.id, pending: false });
      await ensurePlatformAccessHealthChecks(input);
      expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    },
  );

  it('leaves employee protection and unrelated applications untouched', async () => {
    const { env, input } = fixture();
    const employeeApp = {
      id: 'employee-app',
      name: 'Company gate',
      type: 'self_hosted',
      domain: '*.apps.example.com',
      policies: [{ id: 'employees' }],
    };
    env.apps.set(employeeApp.id, structuredClone(employeeApp));
    await ensurePlatformAccessHealthChecks(input);
    expect(env.apps.get(employeeApp.id)).toEqual(employeeApp);
    expect(env.calls.filter((call) => call.method !== 'GET')).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: 'apps',
        body: expect.objectContaining({ domain: 'void-platform-health.apps.example.com/health' }),
      }),
    ]);
  });

  it('retains the original exception when the platform adds an application domain', async () => {
    const { env, input } = fixture(true);
    await ensurePlatformAccessHealthChecks(input);
    const original = [...env.apps.values()][0];
    const deployment = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      application: { baseDomain: 'apps.example.net', zoneName: 'example.net' },
    });
    await ensurePlatformAccessHealthChecks({ ...input, plan: { ...input.plan, deployment } });
    expect(env.apps.get(String(original.id))).toEqual(original);
    expect([...env.apps.values()].map((app) => app.domain)).toEqual([
      `${input.plan.deployment.resources.dispatchWorker}.account.workers.dev/health`,
      'void-platform-health.apps.example.net/health',
    ]);
  });

  it('recovers an uncertain create by its recorded identity without creating a duplicate', async () => {
    const { env, input } = fixture();
    env.loseNextApplicationResponse();
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow('response lost');
    expect(
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
        platformAccessHealthTargets(input.plan)[0].key
      ],
    ).toMatchObject({ pending: true });
    await ensurePlatformAccessHealthChecks(input);
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
        platformAccessHealthTargets(input.plan)[0].key
      ],
    ).toMatchObject({ pending: false });
  });

  it('does not repeat an ambiguous create when the resource cannot be located', async () => {
    const { env, input } = fixture();
    env.loseNextApplicationResponse();
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow('response lost');
    env.apps.clear();
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow('uncertain outcome');
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('allows a new attempt after a definite authorization rejection', async () => {
    const { env, input } = fixture();
    const original = env.transport.request;
    const request = vi.spyOn(env.transport, 'request');
    request.mockImplementation(async (path, init) => {
      if (init?.method === 'POST') {
        throw new PlatformCloudflareApiError('denied', 403, path);
      }
      return original(path, init);
    });
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow('denied');
    expect(
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
        platformAccessHealthTargets(input.plan)[0].key
      ],
    ).toMatchObject({ pending: false });
    request.mockImplementation(original);
    await ensurePlatformAccessHealthChecks(input);
    expect(env.apps.size).toBe(1);
  });

  it.each(['hostname', 'worker', 'policy', 'identity', 'checkpoint'] as const)(
    'rejects changed exception %s without overwriting it',
    async (change) => {
      const { env, input } = fixture();
      await ensurePlatformAccessHealthChecks(input);
      const app = [...env.apps.values()][0];
      if (change === 'hostname') {
        app.domain = 'apps.example.com';
      }
      if (change === 'worker') {
        app.destinations = [{ type: 'worker', service: 'dispatch' }];
      }
      if (change === 'policy') {
        app.policies = [{ decision: 'allow', include: [{ everyone: {} }] }];
      }
      if (change === 'identity') {
        app.name = 'foreign-application';
      }
      if (change === 'checkpoint') {
        const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
        state.installationId = 'another-installation';
        input.checkpoint.accessHealthProvisioningJson = JSON.stringify(state);
      }
      env.calls.length = 0;
      await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
        /health|different installation/i,
      );
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
    },
  );

  it('verifies an existing project-managed exception without taking ownership', async () => {
    const { env, input } = fixture();
    const destination = platformAccessHealthTargets(input.plan)[0].destination;
    env.apps.set('project-health', {
      id: 'project-health',
      name: 'Project health',
      type: 'self_hosted',
      domain: destination,
      destinations: [{ type: 'public', uri: destination }],
      policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
    });
    await ensurePlatformAccessHealthChecks(input);
    expect(input.checkpoint.accessHealthProvisioningJson).toBeUndefined();
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('does not create resources when the operator chose externally managed Access', async () => {
    const { env, input } = fixture();
    input.checkpoint.accessSetupSpecJson = JSON.stringify({ mode: 'existing' });
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
      'Configure an Access exception limited to',
    );
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('does nothing when Access protection is disabled', async () => {
    const { env, input } = fixture();
    await ensurePlatformAccessHealthChecks({
      ...input,
      plan: {
        ...input.plan,
        deployment: { ...input.plan.deployment, authentication: { providers: ['github'] } },
      },
    });
    expect(env.calls).toEqual([]);
  });

  describe('public path overrides preview', () => {
    it('defers health override creation to Project Zero Trust when managed appAccess is active', async () => {
      vi.stubEnv('VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', '1');
      const { env, input } = fixture();
      const accessToken = 'managed-app-access-token';
      input.checkpoint.appAccessSetupJson = JSON.stringify({
        version: 1,
        accountId: 'account',
        mode: 'protected',
        managed: true,
        apiToken: accessToken,
        identityProviderIds: ['company-idp'],
        policyIds: ['employees'],
        healthAccessMode: 'public-path-override',
      });
      const requests: Array<string> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          requests.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
          return Response.json({ success: true, result: [] });
        }),
      );

      await ensurePlatformAccessHealthChecks(input);
      expect(requests).toEqual(['GET /client/v4/accounts/account/access/apps']);
      expect(env.apps.size).toBe(0);
      expect(input.checkpoint.accessHealthProvisioningJson).toBeUndefined();
    });

    it('verifies an external covering app override, retires CLI-owned legacy Bypass apps (including workers.dev), and re-probes', async () => {
      // 1. Seed legacy CLI-owned Bypass apps for both workers.dev and custom domain.
      const legacyWorkersDev = fixture(true);
      await ensurePlatformAccessHealthChecks(legacyWorkersDev.input);
      const { env, input } = fixture(false);
      // Carry forward the workers.dev legacy Bypass app under a distinct ID so fixture(false)'s ID counter does not collide.
      const workersDevState = JSON.parse(
        legacyWorkersDev.input.checkpoint.accessHealthProvisioningJson,
      ) as {
        version: number;
        resources: Record<string, { id?: string; name: string }>;
      };
      for (const entry of Object.values(workersDevState.resources)) {
        const original = legacyWorkersDev.env.apps.get(entry.id!);
        entry.id = 'legacy-workers-dev-app';
        env.apps.set('legacy-workers-dev-app', { ...original, id: 'legacy-workers-dev-app' });
      }
      input.checkpoint.accessHealthProvisioningJson = JSON.stringify(workersDevState);
      await ensurePlatformAccessHealthChecks(input);
      expect(env.apps.size).toBe(2);

      // 2. Add a covering app with exact /health public path override and enable preview mode.
      vi.stubEnv('VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', '1');
      env.apps.set('zt-parent', {
        id: 'zt-parent',
        name: 'void-team-project-zero-trust',
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          {
            type: 'public',
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/health' }],
          },
        ],
        policies: [{ id: 'employees', precedence: 1 }],
      });
      const probed: Array<string> = [];
      await ensurePlatformAccessHealthChecks({
        ...input,
        probeHealth: async (hostname) => {
          probed.push(hostname);
        },
      });
      expect(env.apps.size).toBe(1);
      expect(env.apps.has('zt-parent')).toBe(true);
      expect(probed).toEqual(['void-platform-health.apps.example.com']);
      expect(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources).toEqual({});
    });

    it('rejects a widened override on a covering app with manual Manage public paths instructions', async () => {
      vi.stubEnv('VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', '1');
      const { env, input } = fixture();
      input.checkpoint.accessSetupSpecJson = JSON.stringify({ mode: 'existing' });
      env.apps.set('operator-app', {
        id: 'operator-app',
        name: 'Company Apps',
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          {
            type: 'public',
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/health*' }],
          },
        ],
        policies: [{ id: 'employees', precedence: 1 }],
      });
      await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
        /only exact \/health[\s\S]*Manage public paths/,
      );
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
    });

    it('stops with guidance and creates no Bypass app when Default-Deny is on and no Project Zero Trust parent exists', async () => {
      vi.stubEnv('VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', '1');
      const { env, input } = fixture(false, { defaultDeny: true });
      await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
        /require a Project Zero Trust parent application[\s\S]*Existing Access protection was left unchanged/,
      );
      expect(env.apps.size).toBe(0);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
    });

    it('allows --access-protection with unmanaged public apps when Default-Deny is off and nothing covers the health host', async () => {
      vi.stubEnv('VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', '1');
      const { env, input } = fixture(false, { defaultDeny: false });
      input.checkpoint.appAccessSetupJson = JSON.stringify({
        version: 1,
        accountId: 'account',
        mode: 'public',
        managed: false,
        identityProviderIds: [],
        policyIds: [],
      });
      await ensurePlatformAccessHealthChecks(input);
      expect(env.apps.size).toBe(0);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);

      // If a wildcard app covers the health host without a /health override, fail closed even with Default-Deny off.
      env.apps.set('wildcard-no-override', {
        id: 'wildcard-no-override',
        name: 'Company Wildcard',
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [{ type: 'public', uri: '*.apps.example.com' }],
        policies: [{ id: 'employees', precedence: 1 }],
      });
      await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
        /require a Project Zero Trust parent application/,
      );
    });

    it('preserves server override mode during post-init upgrade/repair without VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', async () => {
      const { env, input } = fixture(false, { defaultDeny: true });
      const completedAt = new Date().toISOString();
      const manifest = recordInstallationStep(
        input.manifest,
        { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
        completedAt,
      );
      env.apps.set('zt-parent', {
        id: 'zt-parent',
        name: 'void-team-project-zero-trust',
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          {
            type: 'public',
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/health' }],
          },
        ],
        policies: [{ id: 'employees', precedence: 1 }],
      });

      await ensurePlatformAccessHealthChecks({
        ...input,
        manifest,
        serverZeroTrust: { active: true, healthAccessMode: 'public-path-override' },
      });
      expect(env.apps.size).toBe(1);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);

      // If the override was stripped on Cloudflare, fail closed instead of recreating a Bypass app.
      env.apps.set('zt-parent', {
        ...env.apps.get('zt-parent'),
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          { type: 'public', uri: 'void-platform-health.apps.example.com' },
        ],
      });
      await expect(
        ensurePlatformAccessHealthChecks({
          ...input,
          manifest,
          serverZeroTrust: { active: true, healthAccessMode: 'public-path-override' },
        }),
      ).rejects.toThrow(/only exact \/health/);
      expect(env.apps.size).toBe(1);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
    });

    it('allows legacy Project Zero Trust Bypass health app during post-init preview upgrade before server migration', async () => {
      vi.stubEnv('VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES', '1');
      const { env, input } = fixture(false, { defaultDeny: true });
      const completedAt = new Date().toISOString();
      const manifest = recordInstallationStep(
        input.manifest,
        { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
        completedAt,
      );
      const destination = platformAccessHealthTargets(input.plan)[0].destination;
      env.apps.set('legacy-health', {
        id: 'legacy-health',
        name: 'void-team-platform-health',
        type: 'self_hosted',
        domain: destination,
        destinations: [{ type: 'public', uri: destination }],
        policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
      });

      await ensurePlatformAccessHealthChecks({
        ...input,
        manifest,
        serverZeroTrust: { active: true, healthAccessMode: null },
      });
      expect(env.apps.size).toBe(1);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);

      // Once migrated on the server, a lone legacy Bypass app without an override must fail closed.
      await expect(
        ensurePlatformAccessHealthChecks({
          ...input,
          manifest,
          serverZeroTrust: { active: true, healthAccessMode: 'public-path-override' },
        }),
      ).rejects.toThrow(/require a Project Zero Trust parent application/);
    });

    it('retires recorded CLI legacy Bypass apps (including pending crash orphans) without --access-protection and warns gracefully on 403', async () => {
      const { env, input } = fixture(false, { defaultDeny: true });
      const deployment = createPlatformDeploymentManifest({
        ...input.plan.deployment,
        appAccess: 'custom',
        authentication: { providers: ['github'] },
      });
      const completedAt = new Date().toISOString();
      const manifest = recordInstallationStep(
        { ...input.manifest, deployment },
        { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
        completedAt,
      );
      const { key, destination } = platformAccessHealthTargets(input.plan)[0];
      const cliAppName = await platformInstallerHealthAccessAppName({
        installationId: manifest.id,
        ownershipNonce: manifest.ownershipNonce,
        destination,
      });
      // Seed the verified parent override app and a crashed `pending: true` legacy Bypass app
      // (no saved `id` in recovery checkpoint) on an install without `accessSetupSpecJson`.
      env.apps.set('zt-parent', {
        id: 'zt-parent',
        name: 'void-team-projects',
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          {
            type: 'public',
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/health' }],
          },
        ],
        policies: [{ id: 'employees', precedence: 1 }],
      });
      env.apps.set('orphan-legacy-health', {
        id: 'orphan-legacy-health',
        name: cliAppName,
        type: 'self_hosted',
        domain: destination,
        destinations: [{ type: 'public', uri: destination }],
        policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
      });
      const nonce = (await import('node:crypto'))
        .createHash('sha256')
        .update(`void-access-health:${manifest.ownershipNonce}`)
        .digest('hex')
        .slice(0, 32);
      const checkpoint: Record<string, string> = {
        accessHealthProvisioningJson: JSON.stringify({
          version: 1,
          accountId: 'account',
          installationId: manifest.id,
          nonce,
          resources: {
            [key]: { name: cliAppName, fingerprint: 'fp', pending: true },
          },
        }),
      };
      expect(hasRecordedLegacyDispatchHealthApps(checkpoint.accessHealthProvisioningJson)).toBe(
        true,
      );

      // In legacy mode (override not active), retirement-only must leave the Bypass app untouched.
      await ensurePlatformAccessHealthChecks({
        ...input,
        plan: { ...input.plan, deployment },
        manifest,
        checkpoint,
        save: (encoded) => {
          checkpoint.accessHealthProvisioningJson = encoded;
        },
        serverZeroTrust: { active: true, healthAccessMode: null },
      });
      expect(env.apps.has('orphan-legacy-health')).toBe(true);

      // In override mode without Access credentials (403), warn gracefully instead of blocking upgrade.
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
      await ensurePlatformAccessHealthChecks({
        ...input,
        plan: { ...input.plan, deployment },
        manifest,
        checkpoint,
        client: {
          request: async () => {
            throw new PlatformCloudflareApiError('Forbidden', 403);
          },
        },
        save: (encoded) => {
          checkpoint.accessHealthProvisioningJson = encoded;
        },
        serverZeroTrust: { active: true, healthAccessMode: 'public-path-override' },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(cliAppName));
      expect(env.apps.has('orphan-legacy-health')).toBe(true);

      // With valid Access authority, recover the `pending: true` app by name, delete it, prune
      // the checkpoint entry, and re-probe `/health`.
      const probed: Array<string> = [];
      await ensurePlatformAccessHealthChecks({
        ...input,
        plan: { ...input.plan, deployment },
        manifest,
        checkpoint,
        save: (encoded) => {
          checkpoint.accessHealthProvisioningJson = encoded;
        },
        serverZeroTrust: { active: true, healthAccessMode: 'public-path-override' },
        probeHealth: async (hostname) => {
          probed.push(hostname);
        },
      });
      expect(env.apps.has('orphan-legacy-health')).toBe(false);
      expect(probed).toEqual(['void-platform-health.apps.example.com']);
      expect(hasRecordedLegacyDispatchHealthApps(checkpoint.accessHealthProvisioningJson)).toBe(
        false,
      );
    });
  });
});
