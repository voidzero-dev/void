import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  recordInstallationStep,
} from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  ensurePlatformAccessHealthChecks,
  platformAccessHealthTargets,
  platformAccessWorkloadIdentityTargets,
  platformPublicAccessTargets,
  platformRetiredPublicAccess,
  verifyPlatformAccessHealthChecks,
} from '../../src/cli/platform-access-health.ts';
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

  it('leaves the health exception of a managed app setup to project Zero Trust', async () => {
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
    const appManagement = vi
      .spyOn(PlatformCloudflareClient.prototype, 'request')
      .mockImplementation(env.transport.request);
    await ensurePlatformAccessHealthChecks({
      ...input,
      plan: { ...input.plan, deployment },
      manifest: { ...input.manifest, deployment },
      checkpoint: { appAccessSetupJson },
    });
    // The shared application will open /health with a public path override.
    expect(appManagement).toHaveBeenCalled();
    expect(env.apps.size).toBe(0);
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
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
    expect(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources).toEqual({});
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

  it('retires its own bypass once an Access application has the /health public path override', async () => {
    const { env, input } = fixture();
    await ensurePlatformAccessHealthChecks(input);
    const [bypass] = env.apps.keys();
    const shared = {
      id: 'project-zero-trust',
      name: 'Project Zero Trust',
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
    };
    env.apps.set(shared.id, structuredClone(shared));

    await ensurePlatformAccessHealthChecks(input);
    expect([...env.apps.values()]).toEqual([shared]);
    expect(env.calls.filter((call) => call.method === 'DELETE')).toEqual([
      expect.objectContaining({ path: `apps/${bypass}` }),
    ]);
    expect(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources).toEqual({});

    env.calls.length = 0;
    await ensurePlatformAccessHealthChecks(input);
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('clears a missing legacy checkpoint when Default-Deny has a verified replacement', async () => {
    const { env, input } = fixture();
    await ensurePlatformAccessHealthChecks(input);
    const [id] = env.apps.keys();
    env.apps.delete(id);
    env.organization.deny_unmatched_requests = true;
    const hostname = 'void-platform-health.apps.example.com';
    const replacement = {
      id: 'shared',
      name: 'Shared',
      type: 'self_hosted',
      domain: hostname,
      destinations: [
        {
          type: 'public',
          uri: hostname,
          overrides: [{ behavior: 'public', path_pattern: '/health' }],
        },
      ],
    };
    env.apps.set(replacement.id, replacement);
    env.calls.length = 0;
    await ensurePlatformAccessHealthChecks(input);
    expect([...env.apps.values()]).toEqual([replacement]);
    expect(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources).toEqual({});
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('preserves an installer application converted in place to a health override', async () => {
    const { env, input } = fixture();
    await ensurePlatformAccessHealthChecks(input);
    const [original] = env.apps.values();
    const id = String(original.id);
    const hostname = 'void-platform-health.apps.example.com';
    const converted = {
      ...original,
      domain: hostname,
      destinations: [
        {
          type: 'public',
          uri: hostname,
          overrides: [{ behavior: 'public', path_pattern: '/health' }],
        },
      ],
      policies: [{ id: 'employees' }],
    };
    env.apps.set(id, converted);
    env.calls.length = 0;
    await ensurePlatformAccessHealthChecks(input);
    await ensurePlatformAccessHealthChecks(input);
    expect(env.apps.get(id)).toEqual(converted);
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('checks the recorded health policy before retiring it in favor of a different app', async () => {
    const { env, input } = fixture();
    await ensurePlatformAccessHealthChecks(input);
    const [original] = env.apps.values();
    original.policies = [
      { decision: 'allow', include: [{ email_domain: { domain: 'example.com' } }] },
    ];
    const hostname = 'void-platform-health.apps.example.com';
    env.apps.set('shared', {
      id: 'shared',
      type: 'self_hosted',
      domain: hostname,
      destinations: [
        {
          type: 'public',
          uri: hostname,
          overrides: [{ behavior: 'public', path_pattern: '/health' }],
        },
      ],
    });
    env.calls.length = 0;
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toThrow('Access policy');
    expect(env.apps.get(String(original.id))).toEqual(original);
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('opens only the workload identity issuer path on the protected API, and reuses it', async () => {
    const { env, input } = fixture();
    const deployment = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      capabilities: { ...input.plan.deployment.capabilities, workloadIdentity: true },
    });
    const enabled = { ...input, plan: { ...input.plan, deployment } };
    const [target] = platformAccessWorkloadIdentityTargets(enabled.plan);
    expect(target.destination).toBe('api.example.com/oidc/.well-known');

    await ensurePlatformAccessHealthChecks(enabled);
    const issuer = [...env.apps.values()].find((app) => app.domain === target.destination);
    expect(issuer).toMatchObject({
      type: 'self_hosted',
      destinations: [{ type: 'public', uri: 'api.example.com/oidc/.well-known' }],
      policies: [
        {
          name: 'Void workload identity issuer',
          decision: 'bypass',
          precedence: 1,
          include: [{ everyone: {} }],
        },
      ],
    });
    expect(
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[target.key],
    ).toMatchObject({ id: issuer?.id, pending: false });
    // The health exception plus the issuer exception, and nothing on resume.
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
    await ensurePlatformAccessHealthChecks(enabled);
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
  });

  it('needs no issuer exception without company protection or without the feature', () => {
    const { input } = fixture();
    expect(platformAccessWorkloadIdentityTargets(input.plan)).toEqual([]);
    const unprotected = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      authentication: { providers: ['github'] },
      capabilities: { ...input.plan.deployment.capabilities, workloadIdentity: true },
    });
    expect(
      platformAccessWorkloadIdentityTargets({ ...input.plan, deployment: unprotected }),
    ).toEqual([]);
  });

  it('asks the operator for the issuer exception when they manage Access themselves', async () => {
    const { env, input } = fixture();
    const deployment = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      capabilities: { ...input.plan.deployment.capabilities, workloadIdentity: true },
    });
    const destination = platformAccessHealthTargets(input.plan)[0].destination;
    env.apps.set('operator-health', {
      id: 'operator-health',
      name: 'Operator health',
      type: 'self_hosted',
      domain: destination,
      destinations: [{ type: 'public', uri: destination }],
      policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
    });
    input.checkpoint.accessSetupSpecJson = JSON.stringify({ mode: 'existing' });
    await expect(
      ensurePlatformAccessHealthChecks({ ...input, plan: { ...input.plan, deployment } }),
    ).rejects.toThrow('Configure an Access exception limited to api.example.com/oidc/.well-known');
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
});

describe('platform hostnames under account Default-Deny', () => {
  const managedPublicSetup = JSON.stringify({
    version: 1,
    accountId: 'account',
    mode: 'public',
    managed: true,
    apiToken: 'app-management',
    identityProviderIds: [],
    policyIds: [],
  });

  function publicInstall(options: { email?: boolean } = {}) {
    const { env, input } = fixture(true);
    env.organization.deny_unmatched_requests = true;
    const deployment = createPlatformDeploymentManifest({
      ...input.plan.deployment,
      appAccess: 'public',
      authentication: { providers: ['github'] },
      ...(options.email
        ? { capabilities: { ...input.plan.deployment.capabilities, email: true } }
        : {}),
    });
    const { apiWorker, proxyWorker, emailGatewayWorker } = deployment.resources;
    const plan: PlatformInstallPlan = {
      ...input.plan,
      apiUrl: `https://${apiWorker}.account.workers.dev`,
      proxyUrl: `https://${proxyWorker}.account.workers.dev`,
      actions: options.email
        ? [
            {
              action: 'create',
              id: null,
              key: 'email-gateway-worker',
              kind: 'worker',
              name: emailGatewayWorker,
              reason: 'missing',
            },
          ]
        : [],
      deployment,
    };
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      env.transport.request,
    );
    const checkpoint: Record<string, string> = { appAccessSetupJson: managedPublicSetup };
    return {
      env,
      plan,
      input: {
        ...input,
        plan,
        manifest: { ...input.manifest, deployment },
        checkpoint,
        save: (encoded: string) => {
          checkpoint.accessHealthProvisioningJson = encoded;
        },
      },
    };
  }

  const domains = (env: ReturnType<typeof platformAccessFixture>) =>
    [...env.apps.values()].map((app) => String(app.domain)).sort((a, b) => a.localeCompare(b));

  it('creates one public application per platform hostname and reuses it on resume', async () => {
    const { env, input, plan } = publicInstall({ email: true });
    const notices: Array<string> = [];
    await ensurePlatformAccessHealthChecks({ ...input, notify: (m) => notices.push(m) });
    const { apiWorker, proxyWorker, emailGatewayWorker } = plan.deployment.resources;
    expect(domains(env)).toEqual(
      [
        `${apiWorker}.account.workers.dev`,
        platformAccessHealthTargets(plan)[0].destination.split('/')[0],
        `${emailGatewayWorker}.account.workers.dev`,
        `${proxyWorker}.account.workers.dev`,
      ].sort((a, b) => a.localeCompare(b)),
    );
    const api = [...env.apps.values()].find(
      (app) => app.domain === `${apiWorker}.account.workers.dev`,
    );
    expect(api).toMatchObject({
      type: 'self_hosted',
      destinations: [{ type: 'public', uri: `${apiWorker}.account.workers.dev` }],
      policies: [
        {
          name: 'Void platform public access',
          decision: 'bypass',
          precedence: 1,
          include: [{ everyone: {} }],
        },
      ],
    });
    expect(String(api?.name)).toContain(input.manifest.id);
    expect(notices.join('\n')).toContain(`${apiWorker}.account.workers.dev`);
    const recorded = JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources;
    for (const target of platformPublicAccessTargets(plan)) {
      expect(recorded[target.key]).toMatchObject({ pending: false });
    }
    await ensurePlatformAccessHealthChecks(input);
    expect(env.calls.filter((call) => call.method === 'POST')).toHaveLength(4);
  });

  it('keeps the installer-owned override on resume when a shared project application exists', async () => {
    const { env, input, plan } = publicInstall();
    const { destination, key } = platformAccessHealthTargets(plan)[0];
    await ensurePlatformAccessHealthChecks(input);
    const recorded = JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
      key + '-override'
    ];
    expect(recorded?.id).toBeTruthy();
    const hostname = destination.slice(0, -'/health'.length);
    env.apps.set('shared', {
      id: 'shared',
      type: 'self_hosted',
      domain: '*.account.workers.dev',
      destinations: [{ type: 'public', uri: '*.account.workers.dev' }],
    });
    await ensurePlatformAccessHealthChecks(input);
    expect(env.apps.get(recorded.id)).toMatchObject({
      domain: hostname,
      destinations: [
        {
          type: 'public',
          uri: hostname,
          overrides: [{ behavior: 'public', path_pattern: '/health' }],
        },
      ],
      policies: [{ decision: 'deny' }],
    });
    expect(
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[key + '-override'].id,
    ).toBe(recorded.id);
  });

  it('creates the platform applications concurrently and records each one', async () => {
    const { env, input } = publicInstall({ email: true });
    let inFlight = 0;
    let peak = 0;
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      async (path, init) => {
        if (init?.method !== 'POST') {
          return env.transport.request(path, init);
        }
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        try {
          return await env.transport.request(path, init);
        } finally {
          inFlight--;
        }
      },
    );
    await ensurePlatformAccessHealthChecks(input);
    expect(peak).toBe(4);
    const recorded = JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources as Record<
      string,
      { pending?: boolean }
    >;
    expect(Object.values(recorded)).toHaveLength(4);
    expect(Object.values(recorded).every((entry) => !entry.pending)).toBe(true);
  });

  it('keeps account-wide production Worker Access in charge of platform hostnames', async () => {
    const { env, input } = publicInstall();
    env.apps.set('all', { id: 'all', destinations: [{ type: 'all_workers' }] });
    await ensurePlatformAccessHealthChecks(input);
    expect([...env.apps.values()].flatMap((app) => (app.id === 'all' ? [] : [app.domain]))).toEqual(
      [platformAccessHealthTargets(input.plan)[0].destination.split('/')[0]],
    );
  });

  it('respects the current Worker policy when a recorded hostname application was removed', async () => {
    const { env, input, plan } = publicInstall();
    await ensurePlatformAccessHealthChecks(input);
    const hostname = new URL(plan.apiUrl).hostname;
    const app = [...env.apps.values()].find((entry) => entry.domain === hostname);
    expect(app).toBeDefined();
    env.apps.delete(String(app!.id));
    env.apps.set('all', { id: 'all', destinations: [{ type: 'all_workers' }] });
    await ensurePlatformAccessHealthChecks(input);
    expect([...env.apps.values()].some((entry) => entry.domain === hostname)).toBe(false);
  });

  it('resolves a production Worker Access destination by immutable ID and ignores preview-only rules', async () => {
    const { env, input, plan } = publicInstall();
    const { apiWorker, proxyWorker } = plan.deployment.resources;
    env.apps.set('api', { id: 'api', destinations: [{ type: 'worker', worker_id: 'api-id' }] });
    env.apps.set('preview', { id: 'preview', destinations: [{ type: 'all_preview_workers' }] });
    const client = {
      async request<T>(path: string): Promise<T> {
        if (path === '/accounts/account/workers/workers/' + apiWorker) {
          return { id: 'api-id' } as T;
        }
        if (path === '/accounts/account/workers/workers/' + proxyWorker) {
          return { id: 'proxy-id' } as T;
        }
        throw new Error('Unexpected Worker lookup ' + path);
      },
    };
    await ensurePlatformAccessHealthChecks({ ...input, client });
    expect([...env.apps.values()].some((app) => app.domain === new URL(plan.apiUrl).hostname)).toBe(
      false,
    );
    expect(
      [...env.apps.values()].some((app) => app.domain === new URL(plan.proxyUrl).hostname),
    ).toBe(true);
  });

  it('stops before creating applications if Worker-level coverage cannot be determined', async () => {
    const { env, input } = publicInstall();
    env.apps.set('worker', {
      id: 'worker',
      destinations: [{ type: 'worker', worker_id: 'opaque-id' }],
    });
    await expect(ensurePlatformAccessHealthChecks({ ...input, client: {} })).rejects.toThrow(
      'Worker-level Access',
    );
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('leaves hostnames in exempted zones and existing applications alone', async () => {
    const { env, input, plan } = publicInstall();
    env.organization.deny_unmatched_requests_exempted_zone_names = ['example.com'];
    const manual = {
      id: 'manual-proxy',
      name: 'Proxy bypass',
      type: 'self_hosted',
      domain: new URL(plan.proxyUrl).hostname,
      policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
    };
    env.apps.set(manual.id, structuredClone(manual));
    await ensurePlatformAccessHealthChecks({
      ...input,
      plan: { ...plan, apiUrl: 'https://platform.example.com' },
    });
    expect(env.apps.get(manual.id)).toEqual(manual);
    expect(domains(env)).toEqual(
      [manual.domain, platformAccessHealthTargets(plan)[0].destination.split('/')[0]].sort((a, b) =>
        a.localeCompare(b),
      ),
    );
  });

  it('creates no platform applications without Default-Deny or with platform Access protection', async () => {
    const off = publicInstall();
    delete off.env.organization.deny_unmatched_requests;
    await ensurePlatformAccessHealthChecks(off.input);
    expect(domains(off.env)).toEqual([]);

    const { env, input } = fixture(true);
    env.organization.deny_unmatched_requests = true;
    await ensurePlatformAccessHealthChecks(input);
    expect(domains(env)).toEqual([
      `${input.plan.deployment.resources.dispatchWorker}.account.workers.dev/health`,
    ]);
  });

  function upgrade(token?: string) {
    const { env, input, plan } = publicInstall();
    const completedAt = new Date().toISOString();
    const ready = (key: string, name: string) => ({
      configHash: 'hash',
      id: name,
      key,
      kind: 'worker' as const,
      name,
      ownership: 'created' as const,
      state: 'ready' as const,
    });
    const manifest = recordInstallationStep(
      {
        ...input.manifest,
        resources: [ready('api-worker', plan.deployment.resources.apiWorker)],
        endpoints: { apiUrl: plan.apiUrl, proxyUrl: plan.proxyUrl, dashboardUrl: null },
      },
      { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
      completedAt,
    );
    if (token) {
      vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', token);
    }
    return {
      env,
      input: { ...input, manifest, plan: { ...plan, apiUrl: 'https://platform.example.com' } },
    };
  }

  it('stops an upgrade that adds a blocked hostname until an app-access token is supplied', async () => {
    const { env, input } = upgrade();
    const error = await verifyPlatformAccessHealthChecks(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('platform.example.com (platform API)');
    expect(String(error)).toContain('VOID_PLATFORM_APP_ACCESS_TOKEN');
    expect(String(error)).toContain('Access: Apps and Policies Edit');
    expect(String(error)).toContain('Bypass');
    // Upgrades read only the environment variable and reject --auth-config.
    expect(String(error)).not.toContain('--auth-config');
    expect(String(error)).not.toContain('tokenEnv');
    expect(env.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('creates only the added hostname during an upgrade with an app-access token', async () => {
    const { env, input } = upgrade('app-management');
    await ensurePlatformAccessHealthChecks(input);
    expect(domains(env)).toEqual(['platform.example.com']);
  });

  it('keeps an upgrade unchanged when the operator token cannot read Access', async () => {
    const { env, input } = upgrade();
    const original = env.transport.request;
    vi.spyOn(env.transport, 'request').mockImplementation(async (path, init) => {
      if (path.endsWith('/organizations')) {
        throw new PlatformCloudflareApiError('denied', 403, path);
      }
      return original(path, init);
    });
    await ensurePlatformAccessHealthChecks(input);
    expect(env.apps.size).toBe(0);
  });

  it.each(['bookmark', 'saas'])(
    'creates the public application when only a %s app points at the hostname',
    async (type) => {
      const { env, input, plan } = publicInstall();
      const apiHost = new URL(plan.apiUrl).hostname;
      const link = { id: 'link', name: 'Platform API', type, domain: apiHost };
      env.apps.set(link.id, link);
      // A bookmark or SaaS app only links to the hostname, so it holds no hostname.
      vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
        async (path, init) => {
          if (init?.method !== 'POST') {
            return env.transport.request(path, init);
          }
          env.apps.delete(link.id);
          try {
            return await env.transport.request(path, init);
          } finally {
            env.apps.set(link.id, link);
          }
        },
      );
      await ensurePlatformAccessHealthChecks(input);
      // Resuming must not count the link as a second application on the hostname.
      await ensurePlatformAccessHealthChecks(input);
      expect(
        [...env.apps.values()]
          .flatMap((app) => (app.domain === apiHost ? [String(app.type)] : []))
          .sort(),
      ).toEqual([type, 'self_hosted'].sort());
    },
  );

  it('leaves a hostname alone when an application of another type holds it', async () => {
    const { env, input, plan } = publicInstall();
    const apiHost = new URL(plan.apiUrl).hostname;
    env.apps.set('ssh', { id: 'ssh', name: 'Platform SSH', type: 'ssh', domain: apiHost });
    await ensurePlatformAccessHealthChecks(input);
    expect([...env.apps.values()].filter((app) => app.domain === apiHost)).toHaveLength(1);
  });

  it('reports every platform application that could not be created', async () => {
    const { env, input } = publicInstall({ email: true });
    const failing = [input.plan.apiUrl, input.plan.proxyUrl].map((url) => new URL(url).hostname);
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      async (path, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { domain?: string }) : {};
        if (init?.method === 'POST' && failing.includes(String(body.domain))) {
          throw new PlatformCloudflareApiError(`Cloudflare API error: ${body.domain}`, 500);
        }
        return env.transport.request(path, init);
      },
    );
    const error = await ensurePlatformAccessHealthChecks(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    // The CLI prints the message, so it must name each failure.
    expect((error as Error).message).toBe(
      [
        'platform: Access reconciliation failed:',
        ...failing.map((hostname) => `- Cloudflare API error: ${hostname}`),
      ].join('\n'),
    );
    expect((error as AggregateError).errors.map((entry: Error) => entry.message).sort()).toEqual(
      failing.map((hostname) => `Cloudflare API error: ${hostname}`).sort(),
    );
  });

  it('reports one rejected credential once, as the original error', async () => {
    const { env, input } = publicInstall({ email: true });
    const denied = new PlatformCloudflareApiError('Cloudflare API error: denied', 403);
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      async (path, init) => {
        if (init?.method === 'POST') {
          throw denied;
        }
        return env.transport.request(path, init);
      },
    );
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toBe(denied);
  });

  it('reports a rejected credential as itself alongside other failures', async () => {
    const { env, input } = publicInstall({ email: true });
    const apiHost = new URL(input.plan.apiUrl).hostname;
    const denied = new PlatformCloudflareApiError('Cloudflare API error: denied', 403);
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      async (path, init) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { domain?: string };
          throw body.domain === apiHost
            ? denied
            : new PlatformCloudflareApiError(`Cloudflare API error: ${body.domain}`, 500);
        }
        return env.transport.request(path, init);
      },
    );
    await expect(ensurePlatformAccessHealthChecks(input)).rejects.toBe(denied);
  });

  /**
   * An installed public platform whose upgrade moves the API to a domain. The
   * moving upgrade itself runs against the old recorded endpoints; `after` is
   * the next run, once the installation recorded the new endpoints.
   */
  async function moving() {
    const { env, input, plan } = publicInstall();
    await ensurePlatformAccessHealthChecks(input);
    const completedAt = new Date().toISOString();
    const manifest = recordInstallationStep(
      {
        ...input.manifest,
        resources: [
          {
            configHash: 'hash',
            id: plan.deployment.resources.apiWorker,
            key: 'api-worker',
            kind: 'worker' as const,
            name: plan.deployment.resources.apiWorker,
            ownership: 'created' as const,
            state: 'ready' as const,
          },
        ],
        endpoints: { apiUrl: plan.apiUrl, proxyUrl: plan.proxyUrl, dashboardUrl: null },
      },
      { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
      completedAt,
    );
    const key = platformPublicAccessTargets(plan).find((target) => target.label === 'API')!.key;
    const recorded = () =>
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[key] as
        | { id: string; name: string; fingerprint: string }
        | undefined;
    const app = env.apps.get(recorded()!.id)!;
    const moved = { ...plan, apiUrl: 'https://platform.example.com' };
    const during = { ...input, manifest, plan: moved };
    const after = {
      ...during,
      manifest: { ...manifest, endpoints: { ...manifest.endpoints, apiUrl: moved.apiUrl } },
    };
    return { env, input, during, after, key, recorded, app };
  }

  it('removes the old hostname application only after the platform moved off it', async () => {
    const { env, during, after, recorded, app } = await moving();
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks(during);
    expect(domains(env)).toContain('platform.example.com');
    expect(env.apps.has(String(app.id))).toBe(true);
    await ensurePlatformAccessHealthChecks(after);
    expect(env.apps.has(String(app.id))).toBe(false);
    expect(recorded()).toBeUndefined();
  });

  it('removes the old hostname application when the upgrade is rerun with a token', async () => {
    const { env, during, after, recorded, app } = await moving();
    // The new domain is exempt, so the moving upgrade needed no token.
    env.organization.deny_unmatched_requests_exempted_zone_names = ['example.com'];
    await ensurePlatformAccessHealthChecks(during);
    expect(platformRetiredPublicAccess(after)).toEqual([[expect.any(String), recorded()]]);
    const notices: Array<string> = [];
    env.calls.length = 0;
    await ensurePlatformAccessHealthChecks({ ...after, notify: (m) => notices.push(m) });
    expect(notices).toEqual([
      `Void could not remove its public Access applications for hostnames the platform no longer uses: ${String(app.name)} (${String(app.id)}). Set VOID_PLATFORM_APP_ACCESS_TOKEN and rerun the upgrade so Void removes them.`,
    ]);
    expect(env.calls).toEqual([]);
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks(after);
    expect(env.apps.has(String(app.id))).toBe(false);
    expect(recorded()).toBeUndefined();
  });

  it.each(['id', 'name', 'fingerprint', 'policy'] as const)(
    'leaves a retired public application in place when its %s changed',
    async (change) => {
      const { env, input, after, key, recorded, app } = await moving();
      const id = String(app.id);
      if (change === 'id') {
        const original = env.transport.request;
        vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
          async (path, init) => {
            const result = await original(path, init);
            return path.endsWith(`/apps/${id}`) && !init?.method
              ? { ...(result as object), id: 'replacement' }
              : result;
          },
        );
      }
      if (change === 'name') {
        app.name = 'Operator renamed';
      }
      if (change === 'fingerprint') {
        const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
        state.resources[key].fingerprint = 'other';
        input.checkpoint.accessHealthProvisioningJson = JSON.stringify(state);
      }
      if (change === 'policy') {
        app.policies = [{ decision: 'allow', include: [{ everyone: {} }] }];
      }
      vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
      env.calls.length = 0;
      await expect(ensurePlatformAccessHealthChecks(after)).rejects.toThrow(
        change === 'policy'
          ? 'does not match the single Bypass policy for Everyone'
          : `changed since Void created it`,
      );
      expect(env.apps.has(id)).toBe(true);
      expect(env.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
      expect(recorded()?.id).toBe(id);
    },
  );

  it('forgets a retired application that was already deleted', async () => {
    const { env, input, after, recorded, app } = await moving();
    env.apps.delete(String(app.id));
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks(after);
    expect(recorded()).toBeUndefined();
    expect(input.checkpoint.accessHealthProvisioningJson).not.toContain(String(app.id));
  });

  it('removes a retired application whose create outcome was never recorded', async () => {
    const { env, input, after, key, recorded, app } = await moving();
    const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
    state.resources[key] = { ...state.resources[key], pending: true, id: undefined };
    input.checkpoint.accessHealthProvisioningJson = JSON.stringify(state);
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks(after);
    expect(env.apps.has(String(app.id))).toBe(false);
    expect(recorded()).toBeUndefined();
  });

  it('stops when several applications carry a retired create name', async () => {
    const { env, input, after, key, recorded, app } = await moving();
    const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
    state.resources[key] = { ...state.resources[key], pending: true, id: undefined };
    input.checkpoint.accessHealthProvisioningJson = JSON.stringify(state);
    env.apps.set('twin', { ...structuredClone(app), id: 'twin', domain: 'other.example.com' });
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    env.calls.length = 0;
    await expect(ensurePlatformAccessHealthChecks(after)).rejects.toThrow(
      `Several Access applications are named ${String(app.name)}`,
    );
    expect(env.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
    expect(recorded()).toMatchObject({ pending: true });
  });

  it('keeps the record of a retired application whose deletion failed', async () => {
    const { env, after, recorded, app } = await moving();
    env.failDelete(String(app.id), 500);
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await expect(ensurePlatformAccessHealthChecks(after)).rejects.toThrow(
      'Cloudflare API error: delete failed',
    );
    expect(recorded()?.id).toBe(app.id);
  });
});
