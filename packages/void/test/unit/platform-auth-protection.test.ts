import { createHash, createHmac } from 'node:crypto';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  platformProtectionProofMessage,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { PlatformKey } from '@void/platform/platform-key';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { platformAccessNonce } from '../../src/cli/platform-access-provision.ts';
import {
  runPlatformProtectionConfig,
  verifyProtectionWorkerOrigins,
} from '../../src/cli/platform-auth-protection.ts';
import type { PlatformCloudflareClient } from '../../src/cli/platform-cloudflare.ts';
import { parsePlatformConfigArgs } from '../../src/cli/platform-config-args.ts';
import { writePendingInstallationSecrets } from '../../src/cli/platform-registry.ts';
import { platformAccessFixture } from '../fixtures/platform-access.ts';

type OperatorRequest = import('../../src/cli/operator-client.ts').OperatorClient['request'];
type PrepareAccess =
  typeof import('../../src/cli/platform-access-setup.ts').preparePlatformAccessSetup;

const state = vi.hoisted(() => ({
  /** Routes Cloudflare Access API requests to a fixture when set. */
  access: undefined as ReturnType<typeof platformAccessFixture>['transport'] | undefined,
  currentLifecycleVersion: 'lifecycle-v1',
  /** Access recovery data checkpointed into the manifest, in order. */
  checkpointedAccess: [] as Array<string | undefined>,
  databaseReleases: 0,
  events: [] as Array<string>,
  expectedProtection: undefined as unknown,
  manifest: undefined as unknown,
  operatorRequest:
    vi.fn<
      (
        path: string,
        options: NonNullable<Parameters<OperatorRequest>[1]>,
      ) => ReturnType<OperatorRequest>
    >(),
  originVerificationRuns: 0,
  prepareAccess:
    vi.fn<
      (
        input: Parameters<PrepareAccess>[0],
      ) => Promise<Pick<NonNullable<Awaited<ReturnType<PrepareAccess>>>, 'protection'>>
    >(),
  previewOpen: false,
  raceArmed: false,
  realPrepareAccess: undefined as PrepareAccess | undefined,
  recovery: {} as Record<string, string>,
  revision: 1,
}));

vi.mock('../../src/cli/cf-access.ts', () => ({
  ensurePlatformAccessToken: vi.fn(),
}));

vi.mock('../../src/cli/operator-auth.ts', () => ({
  readOperatorToken: vi.fn(() => 'operator-token'),
  resolveOperatorOrigin: vi.fn(() => 'https://api.example.com'),
}));

vi.mock('../../src/cli/operator-client.ts', () => ({
  OperatorClient: class {
    request(path: string, options?: Parameters<OperatorRequest>[1]) {
      return state.operatorRequest(path, options ?? {});
    }
  },
}));

vi.mock('../../src/cli/platform-access-setup.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-access-setup.ts')>();
  state.realPrepareAccess = actual.preparePlatformAccessSetup;
  return {
    ...actual,
    checkpointPlatformAccessResources: (
      current: PlatformInstallationManifest,
      encoded: string | undefined,
      updatedAt: string,
    ) => {
      state.checkpointedAccess.push(encoded);
      return { ...current, updatedAt };
    },
    preparePlatformAccessSetup: (input: Parameters<PrepareAccess>[0]) => state.prepareAccess(input),
  };
});

vi.mock('../../src/cli/platform-auth.ts', () => ({
  platformOperatorCredentialLabel: () => ({ role: 'management' }),
  resolvePlatformCloudflareCredential: vi.fn(async () => ({ token: 'cloudflare-token' })),
}));

vi.mock('../../src/cli/platform-cloudflare.ts', async (importOriginal) => ({
  PlatformCloudflareApiError: (
    await importOriginal<typeof import('../../src/cli/platform-cloudflare.ts')>()
  ).PlatformCloudflareApiError,
  PlatformCloudflareClient: class {
    async request(path: string, init?: RequestInit) {
      if (state.access && path.startsWith('/accounts/account/access/')) {
        return state.access.request(path, init);
      }
      state.events.push(`cloudflare:${init?.method ?? 'GET'}:${path}`);
      if (init?.method === 'POST') {
        state.previewOpen = false;
      }
      return { enabled: false, previews_enabled: state.previewOpen };
    }

    async listWorkerDomains() {
      state.originVerificationRuns += 1;
      state.events.push(`verify-origins:${state.originVerificationRuns}`);
      return [];
    }

    async listWorkerServiceRoutes(_accountId: string, worker: string) {
      const current = state.manifest as PlatformInstallationManifest;
      const isProxy = worker === current.deployment.resources.proxyWorker;
      if (state.raceArmed && state.originVerificationRuns === 2 && isProxy) {
        state.raceArmed = false;
        state.currentLifecycleVersion = 'lifecycle-v3-maintenance';
        state.previewOpen = true;
        state.events.push('maintenance-reopened-preview');
      }
      return [
        {
          pattern: `${isProxy ? 'proxy' : 'api'}.example.com/*`,
          zoneName: 'example.com',
        },
      ];
    }
  },
}));

vi.mock('../../src/cli/platform-installer.ts', () => ({
  acquirePlatformDatabaseLifecycleLock: vi.fn(async () => {
    const release = Object.assign(
      async () => {
        state.databaseReleases += 1;
        if (state.databaseReleases === 1) {
          state.currentLifecycleVersion = 'lifecycle-v2-checkpoint';
        }
        state.events.push('database-lock-released');
      },
      {
        authoritativeManifest: state.manifest,
        checkpoint: vi.fn(async () => {}),
      },
    );
    return release;
  }),
}));

vi.mock('../../src/cli/platform-lifecycle.ts', () => ({
  resolvePlatformInstallDatabaseUrl: vi.fn(() => 'postgres://database'),
}));

vi.mock('../../src/cli/platform-management.ts', () => ({
  selectAuthoritativePlatformManifest: (
    local: PlatformInstallationManifest,
    authoritative: PlatformInstallationManifest | null | undefined,
  ) => authoritative ?? local,
  verifyPlatformInstallationOwnership: vi.fn(async () => {}),
}));

vi.mock('../../src/cli/platform-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-registry.ts')>();
  return {
    ...actual,
    acquirePlatformLifecycleLock: vi.fn(() => () => state.events.push('local-lock-released')),
    promoteInstallationSecrets: vi.fn(),
    readInstallationRecoverySecrets: vi.fn(() => ({
      databaseUrl: 'postgres://database',
      jwtSecret: 'installation-recovery-secret',
      ...state.recovery,
    })),
    resolveInstallationManifest: vi.fn(() => state.manifest),
    writeInstallationManifest: vi.fn(),
    writePendingInstallationSecrets: vi.fn(),
  };
});

const manifest = createPlatformInstallationManifest({
  account: { id: 'account', name: 'Account' },
  createdAt: '2026-09-18T00:00:00.000Z',
  deployment: createPlatformDeploymentManifest({
    application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
    displayName: 'Example',
    installationSlug: 'example',
  }),
  id: 'example-a1b2c3d4',
  ownershipNonce: '0123456789abcdef0123456789abcdef',
  platformVersion: '1.0.0',
});
const origins = ['https://api.example.com', 'https://proxy.example.com'];
const protection = {
  teamDomain: 'https://company.cloudflareaccess.com',
  applications: origins.map((origin) => ({ origin, audience: 'company-audience' })),
};

beforeEach(() => {
  vi.clearAllMocks();
  state.access = undefined;
  state.checkpointedAccess.length = 0;
  state.currentLifecycleVersion = 'lifecycle-v1';
  state.expectedProtection = protection;
  state.recovery = {};
  state.databaseReleases = 0;
  state.events.length = 0;
  state.manifest = {
    ...manifest,
    endpoints: {
      apiUrl: origins[0],
      dashboardUrl: 'https://dashboard.example.com',
      proxyUrl: origins[1],
    },
    status: 'installed',
  } satisfies PlatformInstallationManifest;
  state.originVerificationRuns = 0;
  state.previewOpen = false;
  state.raceArmed = false;
  state.revision = 1;
  state.prepareAccess.mockReset().mockImplementation(async (input) => {
    input.save({ accessProvisioningJson: '{"version":1}' });
    process.env.VOID_ACCESS_CREDENTIALS = JSON.stringify({
      [origins[0]]: {
        CF_ACCESS_CLIENT_ID: 'machine-client',
        CF_ACCESS_CLIENT_SECRET: 'machine-secret',
      },
    });
    return { protection };
  });
  state.operatorRequest.mockReset().mockImplementation(async (path, options) => {
    if (path !== '/config/auth/protection') {
      throw new Error(`Unexpected operator path ${path}`);
    }
    if (options.method !== 'POST') {
      state.events.push(`context:${state.currentLifecycleVersion}`);
      return {
        installationId: manifest.id,
        lifecycleVersion: state.currentLifecycleVersion,
        origins,
        protection: null,
        revision: state.revision,
        sessionId: 'human-session',
        userId: 'human-user',
      };
    }
    const body = options.body as Record<string, unknown>;
    expect(body.protection).toEqual(state.expectedProtection);
    state.events.push(
      `post:${String(body.lifecycleVersion)}:${body.dryRun === true ? 'dry-run' : 'apply'}`,
    );
    const proofMessage = platformProtectionProofMessage({
      installationId: manifest.id,
      origin: origins[0],
      userId: 'human-user',
      sessionId: 'human-session',
      revision: body.revision as number,
      lifecycleVersion: body.lifecycleVersion as string,
      protection: body.protection as typeof protection,
      expiresAt: body.expiresAt as string,
    });
    // The proof is signed with the protection-authority key derived from the root, never the root.
    expect(
      await PlatformKey.verify(
        'installation-recovery-secret',
        'protection-authority',
        proofMessage,
        String(body.signature),
      ),
    ).toBe(true);
    expect(body.signature).not.toBe(
      createHmac('sha256', 'installation-recovery-secret').update(proofMessage).digest('base64url'),
    );
    if (body.revision !== state.revision) {
      throw new Error('revision_conflict: authentication settings changed');
    }
    if (body.lifecycleVersion !== state.currentLifecycleVersion) {
      throw new Error('revision_conflict: installation lifecycle changed');
    }
    if (body.dryRun === true) {
      return { dryRun: true, revision: state.revision + 1 };
    }
    state.revision += 1;
    return { revision: state.revision };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function client(
  options: {
    preview?: boolean;
    workersDev?: boolean;
    extraDomain?: boolean;
    wildcard?: boolean;
  } = {},
) {
  const states = new Map<string, { enabled: boolean; previews_enabled: boolean }>();
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      states.set(path, JSON.parse(init.body as string));
    }
    return (
      states.get(path) ?? {
        enabled: options.workersDev ?? false,
        previews_enabled: options.preview ?? false,
      }
    );
  });
  return {
    request: request as unknown as PlatformCloudflareClient['request'],
    listWorkerDomains: vi.fn(async () =>
      options.extraDomain
        ? [
            {
              id: 'extra',
              hostname: 'unprotected.example.com',
              service: manifest.deployment.resources.apiWorker,
            },
          ]
        : [],
    ),
    listWorkerServiceRoutes: vi.fn(async () => [
      {
        pattern: options.wildcard ? '*.example.com/*' : 'api.example.com/*',
        zoneName: 'example.com',
      },
    ]),
    calls: request,
  };
}
const publicAccessPolicy = {
  name: 'Void platform public access',
  decision: 'bypass',
  precedence: 1,
  include: [{ everyone: {} }],
};

/**
 * The public Bypass applications `void platform install` creates and records for
 * platform hostnames when the account uses Access Default-Deny.
 */
function seedPublicAccess(env: ReturnType<typeof platformAccessFixture>): void {
  const nonce = createHash('sha256')
    .update(`void-access-health:${manifest.ownershipNonce}`)
    .digest('hex')
    .slice(0, 32);
  const resources: Record<string, unknown> = {};
  for (const [label, hostname] of [
    ['api', 'api.example.com'],
    ['proxy', 'proxy.example.com'],
    ['email-gateway', `${manifest.deployment.resources.emailGatewayWorker}.account.workers.dev`],
  ]) {
    const key = `public-${label}-${createHash('sha256').update(hostname).digest('hex').slice(0, 12)}`;
    const name = `void-${manifest.id}-${key}`.slice(0, 90) + '-' + nonce.slice(0, 16);
    const id = `bypass-${label}`;
    const bypass = {
      type: 'self_hosted',
      domain: hostname,
      destinations: [{ type: 'public', uri: hostname }],
      policies: [publicAccessPolicy],
    };
    env.apps.set(id, { id, name, ...bypass });
    resources[key] = {
      id,
      name,
      fingerprint: createHash('sha256').update(JSON.stringify(bypass)).digest('hex'),
      pending: false,
    };
  }
  state.access = env.transport;
  state.recovery = {
    accessSetupSpecJson: JSON.stringify({
      mode: 'create',
      identityProviderIds: ['company-idp'],
      policyIds: ['employees'],
    }),
    accessHealthProvisioningJson: JSON.stringify({
      version: 1,
      accountId: 'account',
      installationId: manifest.id,
      nonce,
      resources,
    }),
  };
  state.prepareAccess.mockImplementation(async (input) => {
    const result = await state.realPrepareAccess!(input);
    if (!result) {
      throw new Error('Access setup did not run.');
    }
    return result;
  });
}

function enableProtection(): Promise<void> {
  return runPlatformProtectionConfig(
    parsePlatformConfigArgs([
      'auth',
      'protection',
      'enable',
      '--installation',
      manifest.id,
      '--yes',
    ]),
  );
}

function appsByDomain(env: ReturnType<typeof platformAccessFixture>): Map<unknown, unknown> {
  return new Map([...env.apps.values()].map((app) => [app.domain, app.name]));
}

function savedPublicAccess(): Record<string, { id?: string; name: string }> {
  const saved = vi.mocked(writePendingInstallationSecrets).mock.calls.at(-1)?.[1];
  return (
    JSON.parse(saved?.accessHealthProvisioningJson ?? '{}') as {
      resources: Record<string, { id?: string; name: string }>;
    }
  ).resources;
}

describe('platform protection configuration', () => {
  it('captures lifecycle state before final origin verification and requires a fresh retry after maintenance', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const humanCredentials = JSON.stringify({
      [origins[0]]: { CF_ACCESS_TOKEN: 'human-access-token' },
    });
    vi.stubEnv('VOID_ACCESS_CREDENTIALS', humanCredentials);
    state.raceArmed = true;
    const args = parsePlatformConfigArgs([
      'auth',
      'protection',
      'enable',
      '--installation',
      manifest.id,
      '--yes',
    ]);

    await expect(runPlatformProtectionConfig(args)).rejects.toThrow(
      'revision_conflict: installation lifecycle changed',
    );

    const captured = state.events.indexOf('context:lifecycle-v2-checkpoint');
    const finalVerification = state.events.indexOf('verify-origins:2');
    const maintenance = state.events.indexOf('maintenance-reopened-preview');
    const rejectedProof = state.events.indexOf('post:lifecycle-v2-checkpoint:dry-run');
    expect(captured).toBeGreaterThan(-1);
    expect(captured).toBeLessThan(finalVerification);
    expect(finalVerification).toBeLessThan(maintenance);
    expect(maintenance).toBeLessThan(rejectedProof);
    expect(state.originVerificationRuns).toBe(2);
    expect(state.previewOpen).toBe(true);
    expect(process.env.VOID_ACCESS_CREDENTIALS).toBe(humanCredentials);

    await expect(runPlatformProtectionConfig(args)).resolves.toBeUndefined();

    expect(state.originVerificationRuns).toBe(4);
    expect(state.events).toContain('post:lifecycle-v3-maintenance:dry-run');
    expect(state.events).toContain('post:lifecycle-v3-maintenance:apply');
    expect(state.previewOpen).toBe(false);
    expect(process.env.VOID_ACCESS_CREDENTIALS).toBe(humanCredentials);
  });

  it('shows that creating protection may replace public Access applications in the plan', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runPlatformProtectionConfig(
      parsePlatformConfigArgs([
        'auth',
        'protection',
        'enable',
        '--installation',
        manifest.id,
        '--plan',
      ]),
    );
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      dryRun: true,
      mayReplacePublicAccessApplications: true,
    });
  });

  it('replaces the public Access applications Void created for Default-Deny with the protection application', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    vi.stubEnv(
      'VOID_ACCESS_CREDENTIALS',
      JSON.stringify({ [origins[0]]: { CF_ACCESS_TOKEN: 'human-access-token' } }),
    );
    const env = platformAccessFixture();
    seedPublicAccess(env);
    state.expectedProtection = expect.objectContaining({ teamDomain: protection.teamDomain });

    await runPlatformProtectionConfig(
      parsePlatformConfigArgs([
        'auth',
        'protection',
        'enable',
        '--installation',
        manifest.id,
        '--yes',
      ]),
    );

    expect(JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]))).toMatchObject({
      retainedAccessApplications: false,
      replacedPublicAccessHostnames: ['api.example.com', 'proxy.example.com'],
    });
    const beforeFirstDelete = env.calls.slice(
      0,
      env.calls.findIndex((call) => call.method === 'DELETE'),
    );
    for (const id of ['bypass-api', 'bypass-proxy']) {
      expect(beforeFirstDelete).toContainEqual({ method: 'GET', path: `apps/${id}/policies` });
    }
    const remaining = [...env.apps.values()];
    expect(remaining.map((app) => app.domain)).toEqual([
      `${manifest.deployment.resources.emailGatewayWorker}.account.workers.dev`,
      'api.example.com',
    ]);
    expect(remaining[1]?.destinations).toEqual([
      { type: 'public', uri: 'api.example.com' },
      { type: 'public', uri: 'proxy.example.com' },
    ]);
    expect(Object.keys(savedPublicAccess())).toEqual([
      expect.stringMatching(/^public-email-gateway-/),
    ]);
    expect(state.events).toContain(`post:${state.currentLifecycleVersion}:apply`);
  });

  it('reports only this run’s replacements when resuming after a lost Access create response', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    vi.stubEnv(
      'VOID_ACCESS_CREDENTIALS',
      JSON.stringify({ [origins[0]]: { CF_ACCESS_TOKEN: 'human-access-token' } }),
    );
    const env = platformAccessFixture();
    seedPublicAccess(env);
    state.expectedProtection = expect.objectContaining({ teamDomain: protection.teamDomain });
    env.loseNextApplicationResponse();
    await expect(enableProtection()).rejects.toThrow('response lost');
    expect(env.apps.has('bypass-api')).toBe(false);
    expect(env.apps.has('bypass-proxy')).toBe(false);
    Object.assign(state.recovery, vi.mocked(writePendingInstallationSecrets).mock.lastCall![1]);

    await enableProtection();
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(result.replacedPublicAccessHostnames).toEqual([]);
    expect(result).not.toHaveProperty('retainedAccessApplications');
  });

  it('checks the original hostname of each recorded public Access application before preparing any changes', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    const env = platformAccessFixture();
    seedPublicAccess(env);
    for (const [id, hostname] of [
      ['bypass-api', 'proxy.example.com'],
      ['bypass-proxy', 'api.example.com'],
    ]) {
      const app = env.apps.get(id)!;
      app.domain = hostname;
      app.destinations = [{ type: 'public', uri: hostname }];
    }
    state.access = {
      request(path, init) {
        if (init?.method && init.method !== 'GET') {
          throw new Error('Read-only inventory');
        }
        return env.transport.request(path, init);
      },
    };
    await expect(enableProtection()).rejects.toThrow(/overlap.*bypass-api.*bypass-proxy/);
  });

  it('restores public Access applications and can retry the original command after a definite rejection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    vi.stubEnv(
      'VOID_ACCESS_CREDENTIALS',
      JSON.stringify({ [origins[0]]: { CF_ACCESS_TOKEN: 'human-access-token' } }),
    );
    const env = platformAccessFixture();
    seedPublicAccess(env);
    const before = new Map([...env.apps.values()].map((app) => [app.domain, app.name]));
    env.rejectNextApplication(400);

    await expect(
      runPlatformProtectionConfig(
        parsePlatformConfigArgs([
          'auth',
          'protection',
          'enable',
          '--installation',
          manifest.id,
          '--yes',
        ]),
      ),
    ).rejects.toThrow('Cloudflare API error: rejected');

    const restored = [...env.apps.values()];
    expect(new Map(restored.map((app) => [app.domain, app.name]))).toEqual(before);
    expect(
      restored.every(
        (app) => JSON.stringify(app.policies) === JSON.stringify([publicAccessPolicy]),
      ),
    ).toBe(true);
    const saved = savedPublicAccess();
    expect(new Set(Object.values(saved).map((resource) => resource.id))).toEqual(
      new Set(restored.map((app) => app.id)),
    );
    expect(state.events.some((event) => event.startsWith('post:'))).toBe(false);

    Object.assign(state.recovery, vi.mocked(writePendingInstallationSecrets).mock.lastCall![1]);
    state.expectedProtection = expect.objectContaining({ teamDomain: protection.teamDomain });
    await enableProtection();
    expect(state.events).toContain(`post:${state.currentLifecycleVersion}:apply`);
  });
  it('restores the removed public Access application when a later removal fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    const env = platformAccessFixture();
    seedPublicAccess(env);
    const before = appsByDomain(env);
    env.failDelete('bypass-proxy', 500);

    await expect(enableProtection()).rejects.toThrow('Cloudflare API error: delete failed');

    expect(appsByDomain(env)).toEqual(before);
    expect(env.apps.has('bypass-api')).toBe(false);
    expect(env.apps.has('bypass-proxy')).toBe(true);
    expect(env.calls.filter((call) => call.method === 'POST' && call.path === 'apps')).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ domain: 'api.example.com' }) }),
    ]);
    const saved = savedPublicAccess();
    expect(new Set(Object.values(saved).map((resource) => resource.id))).toEqual(
      new Set(env.apps.keys()),
    );
    expect(state.checkpointedAccess.at(-1)).toContain(`"id":"${[...env.apps.keys()].at(-1)}"`);
  });

  it('restores public Access applications after a hostname conflict on the protection application', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    const env = platformAccessFixture();
    seedPublicAccess(env);
    const proxyName = env.apps.get('bypass-proxy')?.name;
    // Someone adds an application for the API hostname after Void read the inventory.
    env.beforeNextApplication(() =>
      env.apps.set('foreign', {
        id: 'foreign',
        name: 'Company API',
        type: 'self_hosted',
        domain: 'api.example.com',
      }),
    );

    await expect(enableProtection()).rejects.toThrow('application_already_exists');

    expect(appsByDomain(env)).toEqual(
      new Map([
        ['api.example.com', 'Company API'],
        [
          `${manifest.deployment.resources.emailGatewayWorker}.account.workers.dev`,
          expect.any(String),
        ],
        ['proxy.example.com', proxyName],
      ]),
    );
    const saved = savedPublicAccess();
    expect(Object.keys(saved)).toHaveLength(2);
    const proxy = Object.entries(saved).find(([key]) => key.startsWith('public-proxy-'))?.[1];
    expect(proxy?.name).toBe(proxyName);
    expect(proxy?.id).not.toBe('bypass-proxy');
    expect(env.apps.get(proxy?.id ?? '')?.name).toBe(proxyName);
    const access = JSON.parse(
      vi.mocked(writePendingInstallationSecrets).mock.calls.at(-1)?.[1].accessProvisioningJson ??
        '{}',
    ) as { resources: Record<string, { pending: boolean }> };
    expect(access.resources.protection?.pending).toBe(false);
  });

  it('keeps the public Access applications when an earlier protection create has an uncertain outcome', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('VOID_PLATFORM_ACCESS_SETUP_TOKEN', '');
    const env = platformAccessFixture();
    seedPublicAccess(env);
    state.recovery.accessProvisioningJson = JSON.stringify({
      version: 1,
      accountId: 'account',
      installationId: manifest.id,
      nonce: platformAccessNonce(manifest.ownershipNonce),
      resources: {
        protection: {
          name: `void-${manifest.id}-protection-unconfirmed`,
          fingerprint: 'earlier',
          pending: true,
        },
      },
    });
    const before = new Map(env.apps);

    await expect(enableProtection()).rejects.toThrow('uncertain outcome');

    expect(env.apps).toEqual(before);
    expect(env.calls.some((call) => call.method === 'DELETE')).toBe(false);
  });

  it('parses independent protection and owner recovery actions with no secret-bearing flags', () => {
    expect(
      parsePlatformConfigArgs([
        'auth',
        'protection',
        'enable',
        '--installation',
        'example',
        '--file',
        'access.json',
        '--yes',
      ]),
    ).toMatchObject({
      action: 'protection',
      target: 'enable',
      installation: 'example',
      file: 'access.json',
      yes: true,
    });
    expect(
      parsePlatformConfigArgs([
        'auth',
        'recover',
        'company',
        '--installation',
        'example',
        '--file',
        'recovery.json',
        '--client-secret-env',
        'OIDC_SECRET',
      ]),
    ).toMatchObject({ action: 'recover', target: 'company', installation: 'example' });
    expect(() => parsePlatformConfigArgs(['auth', 'protection', 'github'])).toThrow();
    expect(() => parsePlatformConfigArgs(['auth', 'list', '--installation', 'example'])).toThrow();
    expect(() =>
      parsePlatformConfigArgs(['auth', 'protection', 'enable', '--client-secret', 'plaintext']),
    ).toThrow();
  });
  it('rejects uncovered alternate and wildcard origins before performing any change', async () => {
    for (const options of [{ extraDomain: true }, { wildcard: true }]) {
      const fixture = client({ preview: true, ...options });
      await expect(verifyProtectionWorkerOrigins(fixture, manifest, origins, true)).rejects.toThrow(
        /additional|wildcard/,
      );
      expect(fixture.calls.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
    }
  });
  it('disables unprotected workers.dev and previews then verifies the resulting configuration', async () => {
    const fixture = client({ preview: true, workersDev: true });
    await verifyProtectionWorkerOrigins(fixture, manifest, origins, true);
    const changes = fixture.calls.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(changes).toHaveLength(2);
    expect(changes.map(([, init]): unknown => JSON.parse(init!.body as string))).toEqual([
      { enabled: false, previews_enabled: false },
      { enabled: false, previews_enabled: false },
    ]);
  });
  it('preserves explicitly protected workers.dev main origins while disabling preview URLs', async () => {
    const fixture = client({ preview: true, workersDev: true });
    fixture.listWorkerServiceRoutes.mockResolvedValue([]);
    const protectedOrigins = [
      manifest.deployment.resources.apiWorker,
      manifest.deployment.resources.proxyWorker,
    ].map((worker) => `https://${worker}.account.workers.dev`);
    await verifyProtectionWorkerOrigins(fixture, manifest, protectedOrigins, true);
    expect(
      fixture.calls.mock.calls
        .filter(([, init]) => init?.method === 'POST')
        .map(([, init]): unknown => JSON.parse(init!.body as string)),
    ).toEqual([
      { enabled: true, previews_enabled: false },
      { enabled: true, previews_enabled: false },
    ]);
  });
  it('fails closed on unverifiable or concurrently reenabled previews', async () => {
    const fixture = client();
    fixture.calls.mockImplementation(async () => ({ enabled: true, previews_enabled: true }));
    await expect(verifyProtectionWorkerOrigins(fixture, manifest, origins, true)).rejects.toThrow(
      'changed',
    );
    fixture.calls.mockImplementation(async () => ({ enabled: false }) as never);
    await expect(verifyProtectionWorkerOrigins(fixture, manifest, origins, false)).rejects.toThrow(
      'Cannot verify',
    );
  });
});
