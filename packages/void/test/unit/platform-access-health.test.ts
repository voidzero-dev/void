import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  recordInstallationStep,
} from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  ensurePlatformAccessHealthChecks,
  platformAccessHealthTargets,
  platformPublicAccessTargets,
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

  it('creates the public application when only a bookmark points at the hostname', async () => {
    const { env, input, plan } = publicInstall();
    const apiHost = new URL(plan.apiUrl).hostname;
    const bookmark = { id: 'bookmark', name: 'Platform API', type: 'bookmark', domain: apiHost };
    env.apps.set(bookmark.id, bookmark);
    // A bookmark only links from the App Launcher, so it holds no hostname.
    vi.spyOn(PlatformCloudflareClient.prototype, 'request').mockImplementation(
      async (path, init) => {
        if (init?.method !== 'POST') {
          return env.transport.request(path, init);
        }
        env.apps.delete(bookmark.id);
        try {
          return await env.transport.request(path, init);
        } finally {
          env.apps.set(bookmark.id, bookmark);
        }
      },
    );
    await ensurePlatformAccessHealthChecks(input);
    expect(
      [...env.apps.values()]
        .flatMap((app) => (app.domain === apiHost ? [String(app.type)] : []))
        .sort(),
    ).toEqual(['bookmark', 'self_hosted']);
  });

  function installed(options: { email?: boolean } = {}) {
    const { env, input, plan } = publicInstall(options);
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
    const { apiWorker, emailGatewayWorker } = plan.deployment.resources;
    const manifest = recordInstallationStep(
      {
        ...input.manifest,
        resources: [
          ready('api-worker', apiWorker),
          ...(options.email ? [ready('email-gateway-worker', emailGatewayWorker)] : []),
        ],
        endpoints: { apiUrl: plan.apiUrl, proxyUrl: plan.proxyUrl, dashboardUrl: null },
      },
      { key: 'app-access-initialized:v1', completedAt, resultHash: 'setup-complete' },
      completedAt,
    );
    return { env, input, plan, manifest };
  }

  it('removes the public application of a hostname the platform no longer uses', async () => {
    const { env, input, plan, manifest } = installed();
    await ensurePlatformAccessHealthChecks(input);
    const oldHost = new URL(plan.apiUrl).hostname;
    const old = [...env.apps.values()].find((app) => app.domain === oldHost);
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks({
      ...input,
      manifest,
      plan: { ...plan, apiUrl: 'https://platform.example.com' },
    });
    expect(env.apps.has(String(old?.id))).toBe(false);
    expect(domains(env)).toContain('platform.example.com');
    expect(
      Object.keys(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources),
    ).toEqual(
      expect.not.arrayContaining([
        platformPublicAccessTargets(plan).find((target) => target.label === 'API')?.key,
      ]),
    );
  });

  it('removes the email gateway public application once email is turned off', async () => {
    const { env, input, plan, manifest } = installed({ email: true });
    await ensurePlatformAccessHealthChecks(input);
    const gateway = `${plan.deployment.resources.emailGatewayWorker}.account.workers.dev`;
    expect(domains(env)).toContain(gateway);
    const deployment = createPlatformDeploymentManifest({
      ...plan.deployment,
      capabilities: { ...plan.deployment.capabilities, email: false },
    });
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks({
      ...input,
      manifest: { ...manifest, deployment },
      plan: { ...plan, actions: [], deployment },
    });
    expect(domains(env)).not.toContain(gateway);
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

  async function retiring() {
    const { env, input, plan, manifest } = installed();
    await ensurePlatformAccessHealthChecks(input);
    const key = platformPublicAccessTargets(plan).find((target) => target.label === 'API')!.key;
    const recorded = () =>
      JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[key] as
        | { id: string; name: string; fingerprint: string }
        | undefined;
    const app = env.apps.get(recorded()!.id)!;
    const moved = { ...input, manifest, plan: { ...plan, apiUrl: 'https://platform.example.com' } };
    return { env, input, moved, key, recorded, app };
  }

  it.each(['id', 'name', 'fingerprint', 'policy'] as const)(
    'leaves a retired public application in place when its %s changed',
    async (change) => {
      const { env, input, moved, key, recorded, app } = await retiring();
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
      await expect(ensurePlatformAccessHealthChecks(moved)).rejects.toThrow(
        change === 'policy'
          ? 'does not match the single Bypass policy for Everyone'
          : `changed since Void created it`,
      );
      expect(env.apps.has(id)).toBe(true);
      expect(env.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
      expect(recorded()?.id).toBe(id);
    },
  );

  it('warns and continues when no app-access token can remove a retired application', async () => {
    const { env, input, plan, manifest } = installed({ email: true });
    await ensurePlatformAccessHealthChecks(input);
    const gateway = platformPublicAccessTargets(plan).find(
      (target) => target.label === 'email gateway',
    )!;
    const recorded = JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[
      gateway.key
    ];
    const deployment = createPlatformDeploymentManifest({
      ...plan.deployment,
      capabilities: { ...plan.deployment.capabilities, email: false },
    });
    const notices: Array<string> = [];
    env.calls.length = 0;
    await ensurePlatformAccessHealthChecks({
      ...input,
      manifest: { ...manifest, deployment },
      plan: { ...plan, actions: [], deployment },
      notify: (message) => notices.push(message),
    });
    expect(notices).toEqual([
      `Void could not remove its public Access applications for hostnames the platform no longer uses: ${recorded.name} (${recorded.id}). Set VOID_PLATFORM_APP_ACCESS_TOKEN and rerun the upgrade so Void removes them.`,
    ]);
    expect(env.calls).toEqual([]);
    expect(env.apps.has(recorded.id)).toBe(true);
  });

  it('forgets a retired application that was already deleted', async () => {
    const { env, input, moved, recorded, app } = await retiring();
    env.apps.delete(String(app.id));
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks(moved);
    expect(recorded()).toBeUndefined();
    expect(domains(env)).toContain('platform.example.com');
    expect(input.checkpoint.accessHealthProvisioningJson).not.toContain(String(app.id));
  });

  it('removes a retired application whose create outcome was never recorded', async () => {
    const { env, input, moved, key, recorded, app } = await retiring();
    const state = JSON.parse(input.checkpoint.accessHealthProvisioningJson);
    state.resources[key] = { ...state.resources[key], pending: true, id: undefined };
    input.checkpoint.accessHealthProvisioningJson = JSON.stringify(state);
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await ensurePlatformAccessHealthChecks(moved);
    expect(env.apps.has(String(app.id))).toBe(false);
    expect(recorded()).toBeUndefined();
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

  it('gives a hostname that moves to another platform role its own application', async () => {
    const { env, input, plan, manifest } = installed();
    await ensurePlatformAccessHealthChecks(input);
    const apiHost = new URL(plan.apiUrl).hostname;
    const outgoing = [...env.apps.values()].find((app) => app.domain === apiHost)!;
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    const moved = { ...plan, apiUrl: 'https://platform.example.com', proxyUrl: plan.apiUrl };
    await ensurePlatformAccessHealthChecks({ ...input, manifest, plan: moved });
    const incoming = [...env.apps.values()].find((app) => app.domain === apiHost);
    expect(incoming?.id).not.toBe(outgoing.id);
    expect(domains(env)).toEqual(
      [
        apiHost,
        'platform.example.com',
        platformAccessHealthTargets(plan)[0].destination.split('/')[0],
      ].sort((a, b) => a.localeCompare(b)),
    );
    const proxy = platformPublicAccessTargets(moved).find((target) => target.label === 'proxy')!;
    expect(JSON.parse(input.checkpoint.accessHealthProvisioningJson).resources[proxy.key].id).toBe(
      incoming?.id,
    );
  });

  it('keeps the record of a retired application whose deletion failed', async () => {
    const { env, moved, recorded, app } = await retiring();
    env.failDelete(String(app.id), 500);
    vi.stubEnv('VOID_PLATFORM_APP_ACCESS_TOKEN', 'app-management');
    await expect(ensurePlatformAccessHealthChecks(moved)).rejects.toThrow(
      'Cloudflare API error: delete failed',
    );
    expect(recorded()?.id).toBe(app.id);
    expect(domains(env)).toContain('platform.example.com');
  });
});
