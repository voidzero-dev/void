import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  parsePlatformInstallationManifest,
  recordInstallationResource,
  PLATFORM_APPLICATION_KEY,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { note } from '../../src/cli/output.ts';
import type { PlatformCloudflareClient } from '../../src/cli/platform-cloudflare.ts';
import {
  activatePlatformDomain,
  applyPlatformDomain,
  platformDomainTarget,
  runPlatformDomainCommand,
} from '../../src/cli/platform-domain.ts';
import { resolveInstalledPlatformManifest } from '../../src/cli/platform-management.ts';
import type { PlatformInstallPlan } from '../../src/cli/platform-plan.ts';

vi.mock(import('../../src/cli/output.ts'), async (original) => ({
  ...(await original()),
  note: vi.fn(),
}));
vi.mock(import('../../src/cli/platform-auth.ts'), async (original) => ({
  ...(await original()),
  resolvePlatformCloudflareCredential: vi.fn(async () => ({
    token: 'token',
    source: 'environment' as const,
  })),
}));
vi.mock(import('../../src/cli/platform-management.ts'), async (original) => ({
  ...(await original()),
  resolveInstalledPlatformManifest: vi.fn(),
}));
vi.mock(import('../../src/cli/platform-cloudflare.ts'), async (original) => ({
  ...(await original()),
  // Only the planner's reads, for an account with nothing else on it.
  PlatformCloudflareClient: class {
    listAccounts = async () => [{ id: 'account', name: 'Account' }];
    getWorkersSubdomain = async () => 'test';
    hasActiveCertificateForHostname = async () => true;
    getKvValue = async () => null;
    findZone = async () => null;
    findZoneForHostname = async () => null;
    getR2Object = async () => null;
    getWorkerPlainTextBindings = async () => ({});
    listAiGateways = async () => [];
    listDnsRecords = async () => [];
    listKvNamespaces = async () => [];
    listR2Buckets = async () => [];
    listQueues = async () => [];
    listDispatchNamespaces = async () => [];
    listHyperdriveConfigs = async () => [];
    listWorkerNames = async () => [];
    listWorkerDomains = async () => [];
    listWorkerRoutes = async () => [];
  } as never,
}));

function fixture() {
  const application = {
    baseDomain: 'test.workers.dev',
    zoneName: '',
    dedicatedZone: false,
    workersDev: { installationId: 'team-123456abcdef', subdomain: 'test' },
  };
  const deployment = createPlatformDeploymentManifest({
    installationSlug: 'team',
    displayName: 'Team',
    application,
  });
  let manifest = createPlatformInstallationManifest({
    account: { id: 'account', name: 'Account' },
    createdAt: '2026-09-17T00:00:00Z',
    deployment,
    id: application.workersDev.installationId,
    ownershipNonce: 'test-nonce-123456789012345678901234567890',
    platformVersion: '1.0.0',
  });
  manifest = recordInstallationResource(
    { ...manifest, status: 'installed' },
    {
      key: 'routing-kv',
      id: 'routing',
      kind: 'kv-namespace',
      name: deployment.resources.routingKv,
      configHash: 'hash',
      ownership: 'created',
      state: 'ready',
    },
    manifest.updatedAt,
  );
  const zone = {
    id: 'zone',
    name: 'example.com',
    status: 'pending',
    nameServers: ['ns1.test', 'ns2.test'],
  };
  const target = platformDomainTarget(manifest, 'example.com', 'example.com', false);
  let current = manifest;
  const values = new Map<string, string>();
  const routes: Array<{ id: string; pattern: string; script: string }> = [];
  const client = {
    createZone: vi.fn(async () => zone),
    listDnsRecords: vi.fn(async () => []),
    createDnsRecord: vi.fn(async () => ({
      id: 'dns',
      name: '*.example.com',
      type: 'AAAA',
      content: '100::',
      proxied: true,
    })),
    publishWorkerRoutesSafely: vi.fn(
      async (_zone: string, script: string, patterns: Array<string>) => {
        for (const pattern of patterns) {
          if (!routes.some((route) => route.pattern === pattern)) {
            routes.push({ id: `route-${routes.length}`, pattern, script });
          }
        }
      },
    ),
    listWorkerRoutes: vi.fn(async () => routes),
    putKvValue: vi.fn(async (_account: string, _namespace: string, key: string, value: string) => {
      values.set(key, value);
    }),
  };
  const plan = {
    account: manifest.account,
    actions: [
      { key: 'zone', kind: 'zone', action: 'create', name: 'example.com', id: null },
      {
        key: 'application-dns',
        kind: 'dns-record',
        action: 'create',
        name: '*.example.com',
        id: null,
      },
    ],
    zone: null,
  } as unknown as PlatformInstallPlan;
  const dependencies = {
    checkpoint: vi.fn(async (next: PlatformInstallationManifest) => {
      current = parsePlatformInstallationManifest(next);
    }),
    verifyOwnership: vi.fn(async () => {}),
    verifyRuntimeToken: vi.fn(async () => {}),
    probe: vi.fn(async () => {}),
    activate: vi.fn(async (application: unknown) => {
      values.set(PLATFORM_APPLICATION_KEY, JSON.stringify(application));
      return true;
    }),
  };
  return { client, current: () => current, dependencies, manifest, plan, target, zone, values };
}

describe('platform domain activation', () => {
  it('resumes after DNS and TLS waits without changing the original application before verification', async () => {
    const f = fixture();
    const client = f.client as unknown as PlatformCloudflareClient;
    const pending = await applyPlatformDomain(client, f.manifest, f.target, f.plan, f.dependencies);
    expect(pending.waitingForDns).toBe(true);
    expect(f.current().deployment).toEqual(f.manifest.deployment);
    expect(f.client.createDnsRecord).not.toHaveBeenCalled();
    expect(f.dependencies.activate).not.toHaveBeenCalled();
    expect(f.values.has(PLATFORM_APPLICATION_KEY)).toBe(false);
    f.zone.status = 'active';
    const resumedPlan = {
      ...f.plan,
      zone: f.zone,
      actions: f.plan.actions.map((action) =>
        action.key === 'zone' ? { ...action, action: 'reuse' as const, id: f.zone.id } : action,
      ),
    };
    f.dependencies.probe.mockRejectedValueOnce(new Error('TLS pending'));
    await expect(
      applyPlatformDomain(client, f.current(), f.target, resumedPlan, f.dependencies),
    ).rejects.toThrow('TLS pending');
    // Project Zero Trust leaves only the platform health hostname outside Access.
    expect(f.dependencies.probe).toHaveBeenLastCalledWith(
      'void-platform-health.example.com',
      expect.anything(),
    );
    expect(f.values.has(PLATFORM_APPLICATION_KEY)).toBe(false);
    expect(f.current().deployment).toEqual(f.manifest.deployment);
    expect(f.dependencies.activate).not.toHaveBeenCalled();
    const finalPlan = {
      ...resumedPlan,
      actions: resumedPlan.actions.map((action) =>
        action.key === 'application-dns'
          ? { ...action, action: 'reuse' as const, id: 'dns' }
          : action,
      ),
    };
    const result = await applyPlatformDomain(
      client,
      f.current(),
      f.target,
      finalPlan,
      f.dependencies,
    );
    expect(result.waitingForDns).toBe(false);
    expect(result.manifest.pendingDomain).toBeUndefined();
    expect(result.manifest.endpoints).toEqual(f.manifest.endpoints);
    expect(result.manifest.deployment.application.baseDomain).toBe('example.com');
    expect(result.manifest.deployment.application.workersDev).toEqual(
      f.manifest.deployment.application.workersDev,
    );
    expect(f.client.createZone).toHaveBeenCalledTimes(1);
    expect(f.client.createDnsRecord).toHaveBeenCalledTimes(1);
    expect(f.client.putKvValue).not.toHaveBeenCalled();
  });
  it('retains the pending domain until the platform finishes protection', async () => {
    const f = fixture();
    f.zone.status = 'active';
    f.dependencies.activate.mockResolvedValueOnce(false);
    const result = await applyPlatformDomain(
      f.client as unknown as PlatformCloudflareClient,
      f.manifest,
      f.target,
      { ...f.plan, zone: f.zone },
      f.dependencies,
    );
    expect(result).toMatchObject({ waitingForDns: false, waitingForProtection: true });
    expect(result.manifest.pendingDomain).toEqual(f.target);
    expect(result.manifest.deployment.application).toEqual(f.manifest.deployment.application);
    expect(f.values.has(PLATFORM_APPLICATION_KEY)).toBe(false);
    expect(f.client.putKvValue).not.toHaveBeenCalled();
    expect(f.dependencies.activate).toHaveBeenCalledWith(
      { ...f.target, zoneId: f.zone.id },
      expect.objectContaining({ pendingDomain: f.target }),
    );
  });
  it('stops on ownership or credential errors before making the domain live', async () => {
    const f = fixture();
    f.dependencies.verifyOwnership.mockRejectedValueOnce(new Error('wrong owner'));
    await expect(
      applyPlatformDomain(
        f.client as unknown as PlatformCloudflareClient,
        f.manifest,
        f.target,
        f.plan,
        f.dependencies,
      ),
    ).rejects.toThrow('wrong owner');
    expect(f.dependencies.checkpoint).not.toHaveBeenCalled();
    f.zone.status = 'active';
    f.dependencies.verifyRuntimeToken.mockRejectedValueOnce(new Error('missing purge permission'));
    await expect(
      applyPlatformDomain(
        f.client as unknown as PlatformCloudflareClient,
        f.manifest,
        f.target,
        { ...f.plan, zone: f.zone },
        f.dependencies,
      ),
    ).rejects.toThrow('missing purge');
    expect(f.client.createDnsRecord).not.toHaveBeenCalled();
    expect(f.client.putKvValue).not.toHaveBeenCalled();
  });
  it('retains disablement and rejects a different domain during a pending operation', async () => {
    const f = fixture();
    f.zone.status = 'active';
    const disabled = {
      ...f.manifest,
      status: 'disabled' as const,
      desiredState: 'disabled' as const,
    };
    const result = await applyPlatformDomain(
      f.client as unknown as PlatformCloudflareClient,
      disabled,
      f.target,
      { ...f.plan, zone: f.zone },
      f.dependencies,
    );
    expect(result.manifest.status).toBe('disabled');
    expect(result.manifest.desiredState).toBe('disabled');
    expect(() =>
      platformDomainTarget(
        { ...f.manifest, pendingDomain: f.target },
        'other.com',
        'other.com',
        false,
      ),
    ).toThrow('pending setup');
  });
});

describe('platform domain activation handoff', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [
      'an older runtime without the handoff',
      new Response('<html>Not Found</html>', { status: 404 }),
    ],
    ['a non-JSON response', new Response('upstream unavailable', { status: 502 })],
  ])('asks for a runtime update after %s', async (_name, response) => {
    const f = fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );

    await expect(activatePlatformDomain(f.target, f.manifest)).rejects.toThrow(
      `void platform upgrade ${f.manifest.id}`,
    );
  });
});

describe('platform domain set plan', () => {
  async function planNote(controlPlane: Record<string, string>, domain: string, zone: string) {
    const { manifest } = fixture();
    vi.mocked(resolveInstalledPlatformManifest).mockResolvedValue({
      ...manifest,
      // A fresh account: the planner would otherwise look for the recorded routing namespace.
      resources: [],
      deployment: createPlatformDeploymentManifest({ ...manifest.deployment, controlPlane }),
    });
    vi.mocked(note).mockClear();
    await runPlatformDomainCommand({
      subcommand: 'domain',
      domain,
      selector: manifest.id,
      zone,
      dedicatedZone: false,
      plan: true,
      yes: false,
    });
    return vi.mocked(note).mock.calls.find(([, title]) => title === 'Application domain plan')![0];
  }

  it('warns when the new domain puts apps on the API or dashboard site', async () => {
    const api = { apiHostname: 'api.example.com' };
    expect(await planNote(api, 'example.org', 'example.org')).not.toContain('Warning');
    expect(await planNote(api, 'example.com', 'example.com')).toContain(
      "Warning: The API at api.example.com shares example.com with your apps. Apps can set cookies the platform receives, and browsers treat them as the same site. Move the platform to a domain apps don't use.",
    );
    // The API stays on workers.dev, where the apps' existing URLs keep working.
    expect(
      await planNote({ dashboardUrl: 'https://dash.example.com' }, 'example.com', 'example.com'),
    ).toMatch(
      /Warning: The API at \S+\.test\.workers\.dev shares test\.workers\.dev and the dashboard at dash\.example\.com shares example\.com with your apps\./,
    );
  });
});
