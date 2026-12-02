import { createHash } from 'node:crypto';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  recordInstallationStep,
} from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  assertCurrentDispatchAccessCredential,
  dispatchAccessCredential,
  dispatchAccessCredentialDigest,
  ensurePlatformAccessHealthChecks,
  verifyPlatformAccessHealthChecks,
  platformAccessHealthTargets,
} from '../../src/cli/platform-access-health.ts';
import type { PlatformAccessCheckpoint } from '../../src/cli/platform-access-provision.ts';
import { checkpointPlatformAccessResources } from '../../src/cli/platform-access-setup.ts';
import {
  PlatformCloudflareApiError,
  PlatformCloudflareClient,
} from '../../src/cli/platform-cloudflare.ts';
import type { PlatformInstallPlan } from '../../src/cli/platform-plan.ts';
import { platformAccessFixture } from '../fixtures/platform-access.ts';

function fixture(workersDev = false) {
  const env = platformAccessFixture();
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
        policies: [
          { decision: 'non_identity', include: [{ service_token: { token_id: 'token-1' } }] },
        ],
      },
    ]);
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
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
            decision: 'non_identity',
            precedence: 1,
            include: [{ service_token: { token_id: 'token-1' } }],
          },
        ],
      });
      expect(app).not.toHaveProperty('target_criteria');
      expect(env.tokens.size).toBe(1);
      expect(
        JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
          platformAccessHealthTargets(input.plan)[0].key
        ],
      ).toMatchObject({ id: app.id, pending: false });
      await ensurePlatformAccessHealthChecks(input);
      expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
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
      expect.objectContaining({ method: 'POST', path: 'service_tokens' }),
      expect.objectContaining({
        method: 'POST',
        path: 'apps',
        body: expect.objectContaining({ domain: 'void-platform-health.apps.example.com/health' }),
      }),
    ]);
  });

  it.each([false, true])(
    'repairs a recorded legacy dispatch app (policy removed: %s)',
    async (removed) => {
      const { env, input } = fixture(true);
      await ensurePlatformAccessHealthChecks(input);
      const { key, destination } = platformAccessHealthTargets(input.plan)[0];
      const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
      delete state.resources['health-service-token'];
      env.tokens.clear();
      const app = [...env.apps.values()][0];
      const policies = [
        {
          name: 'Void platform health check',
          decision: 'bypass',
          precedence: 1,
          include: [{ everyone: {} }],
        },
      ];
      state.resources[key].fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            type: 'self_hosted',
            domain: destination,
            destinations: app.destinations,
            policies,
          }),
        )
        .digest('hex');
      input.save(JSON.stringify(state));
      app.policies = removed ? [] : [{ ...policies[0], id: 'manual-reusable' }];
      env.calls.length = 0;
      await verifyPlatformAccessHealthChecks(input);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
      await ensurePlatformAccessHealthChecks(input);
      await ensurePlatformAccessHealthChecks(input);
      expect(app.policies).toMatchObject([
        {
          decision: 'non_identity',
          include: [{ service_token: { token_id: [...env.tokens.keys()][0] } }],
        },
      ]);
      expect(env.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
      expect(env.calls.some((call) => call.method === 'DELETE')).toBe(false);
      expect(env.apps.size).toBe(1);
    },
  );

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

  describe('saved dispatch credential freshness', () => {
    const encoded = (clientSecret: string) =>
      JSON.stringify({
        resources: {
          'health-service-token': { id: 'token-1', clientId: 'client-1', clientSecret },
        },
      });
    const digest = (clientSecret: string) =>
      dispatchAccessCredentialDigest(dispatchAccessCredential(encoded(clientSecret))!);
    const withCredentials = (...secrets: Array<string>) => {
      let { manifest } = fixture().input;
      for (const secret of secrets) {
        const completedAt = new Date().toISOString();
        manifest = recordInstallationStep(
          manifest,
          {
            key: `dispatch-health-credential:${manifest.steps.length}`,
            completedAt,
            resultHash: digest(secret),
          },
          completedAt,
        );
      }
      return manifest;
    };

    it('stops before uploading a secret another host already rotated', () => {
      expect(() =>
        assertCurrentDispatchAccessCredential(withCredentials('old', 'new'), encoded('old')),
      ).toThrow('older than the one deployed from another host');
    });

    it.each([
      { label: 'the current secret', steps: ['old', 'new'], saved: 'new' },
      { label: 'a first credential', steps: [], saved: 'new' },
      { label: 'a rotation not yet recorded', steps: ['old'], saved: 'new' },
    ])('accepts $label', ({ steps, saved }) => {
      expect(() =>
        assertCurrentDispatchAccessCredential(withCredentials(...steps), encoded(saved)),
      ).not.toThrow();
    });

    it('accepts an explicitly supplied credential', () => {
      vi.stubEnv('VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID', 'token-1');
      expect(() =>
        assertCurrentDispatchAccessCredential(withCredentials('old', 'new'), encoded('old')),
      ).not.toThrow();
    });
  });

  describe('dispatch health token replacement', () => {
    const tokenPolicy = (id: string) => [
      { decision: 'non_identity', include: [{ service_token: { token_id: id } }] },
    ];
    const savedToken = (checkpoint: Record<string, string>) =>
      (JSON.parse(checkpoint.accessHealthProvisioningJson) as PlatformAccessCheckpoint).resources[
        'health-service-token'
      ];

    it('replaces a deleted token that Void created and moves the health application to it', async () => {
      const { env, input } = fixture();
      await ensurePlatformAccessHealthChecks(input);
      const app = [...env.apps.values()][0];
      const original = savedToken(input.checkpoint);
      env.tokens.delete(original.id!);
      await expect(verifyPlatformAccessHealthChecks(input)).rejects.toThrow(
        'Run void platform repair to replace it',
      );

      await ensurePlatformAccessHealthChecks(input);

      const replacement = savedToken(input.checkpoint);
      expect(replacement).toMatchObject({ pending: false, clientSecret: 'service-secret' });
      expect(replacement.id).not.toBe(original.id);
      expect(replacement.adopted).toBeUndefined();
      expect(replacement.name).not.toBe(original.name);
      expect(app.policies).toMatchObject(tokenPolicy(replacement.id!));
      env.calls.length = 0;
      await ensurePlatformAccessHealthChecks(input);
      expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
    });

    it('finishes moving the health application after an interrupted replacement', async () => {
      const { env, input } = fixture();
      await ensurePlatformAccessHealthChecks(input);
      const app = [...env.apps.values()][0];
      const original = savedToken(input.checkpoint);
      const manifest = checkpointPlatformAccessResources(
        input.manifest,
        input.checkpoint.accessHealthProvisioningJson,
        new Date().toISOString(),
      );
      env.tokens.delete(original.id!);
      const request = env.transport.request;
      vi.spyOn(env.transport, 'request').mockImplementation(async (path, init) => {
        if (init?.method === 'PUT') {
          throw new Error('interrupted');
        }
        return request(path, init);
      });
      await expect(ensurePlatformAccessHealthChecks({ ...input, manifest })).rejects.toThrow(
        'interrupted',
      );
      vi.mocked(env.transport.request).mockRestore();

      await ensurePlatformAccessHealthChecks({ ...input, manifest });

      expect(app.policies).toMatchObject(tokenPolicy(savedToken(input.checkpoint).id!));
      expect(env.tokens.size).toBe(1);
    });

    it('asks for a replacement when a token Void did not create is missing', async () => {
      const { env, input } = fixture();
      await ensurePlatformAccessHealthChecks(input);
      const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
      state.resources['health-service-token'].adopted = true;
      input.save(JSON.stringify(state));
      env.tokens.clear();
      await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
        'missing. Supply a replacement with VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID',
      );
      expect(env.tokens.size).toBe(0);
    });

    it('moves the health application to an explicitly supplied token with a new ID', async () => {
      const { env, input } = fixture();
      await ensurePlatformAccessHealthChecks(input);
      const app = [...env.apps.values()][0];
      env.tokens.set('manual-token', {
        id: 'manual-token',
        name: 'Dispatch health',
        client_id: 'manual.access',
      });
      vi.stubEnv('VOID_PLATFORM_HEALTH_ACCESS_TOKEN_ID', 'manual-token');
      vi.stubEnv('VOID_PLATFORM_HEALTH_ACCESS_CLIENT_ID', 'manual.access');
      vi.stubEnv('VOID_PLATFORM_HEALTH_ACCESS_CLIENT_SECRET', 'manual-secret');

      await ensurePlatformAccessHealthChecks(input);

      expect(savedToken(input.checkpoint)).toMatchObject({
        id: 'manual-token',
        name: 'Dispatch health',
        clientSecret: 'manual-secret',
        adopted: true,
      });
      expect(app.policies).toMatchObject(tokenPolicy('manual-token'));
    });
  });

  it('migrates a legacy workers.dev Bypass after the platform adds an application domain', async () => {
    const { env, input } = fixture(true);
    await ensurePlatformAccessHealthChecks(input);
    const { key, destination } = platformAccessHealthTargets(input.plan)[0];
    const original = [...env.apps.values()][0];
    const policies = [
      {
        name: 'Void platform health check',
        decision: 'bypass',
        precedence: 1,
        include: [{ everyone: {} }],
      },
    ];
    const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
    state.resources[key].fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          type: 'self_hosted',
          domain: destination,
          destinations: original.destinations,
          policies,
        }),
      )
      .digest('hex');
    input.save(JSON.stringify(state));
    original.policies = [{ ...policies[0], id: 'legacy-bypass' }];
    const deployment = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      application: {
        baseDomain: 'apps.example.net',
        zoneName: 'example.net',
        workersDev: input.plan.deployment.application.workersDev,
      },
    });
    const domainInput = { ...input, plan: { ...input.plan, deployment } };
    await ensurePlatformAccessHealthChecks(domainInput);
    const tokenId = [...env.tokens.keys()][0];
    expect([...env.apps.values()]).toMatchObject([
      {
        domain: destination,
        policies: [
          { decision: 'non_identity', include: [{ service_token: { token_id: tokenId } }] },
        ],
      },
      {
        domain: 'void-platform-health.apps.example.net/health',
        policies: [
          { decision: 'non_identity', include: [{ service_token: { token_id: tokenId } }] },
        ],
      },
    ]);
    env.calls.length = 0;
    await ensurePlatformAccessHealthChecks(domainInput);
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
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
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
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
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
  });

  it('allows a new attempt after a definite authorization rejection', async () => {
    const { env, input } = fixture();
    const original = env.transport.request;
    const request = vi.spyOn(env.transport, 'request');
    request.mockImplementation(async (path, init) => {
      if (init?.method === 'POST' && path.endsWith('/apps')) {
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
      policies: [
        { decision: 'non_identity', include: [{ service_token: { token_id: 'token-1' } }] },
      ],
    });
    await ensurePlatformAccessHealthChecks(input);
    expect(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources).not.toHaveProperty(
      platformAccessHealthTargets(input.plan)[0].key,
    );
    expect(
      env.calls
        .filter((call) => call.path.startsWith('apps'))
        .every((call) => call.method === 'GET'),
    ).toBe(true);
  });

  it('does not create resources when the operator chose externally managed Access', async () => {
    const { env, input } = fixture();
    input.checkpoint.accessSetupSpecJson = JSON.stringify({ mode: 'existing' });
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow(
      'Supply a dedicated service token',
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
});
