import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  parsePlatformInstallationManifest,
  recordInstallationResource,
  PLATFORM_APPLICATION_KEY,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { PlatformCloudflareClient } from '../../src/cli/platform-cloudflare.ts';
import {
  activatePlatformDomain,
  applyPlatformDomain,
  platformDomainTarget,
  preparePlatformDomainHealthAccess,
  probePlatformDomain,
} from '../../src/cli/platform-domain.ts';
import { PlatformAccessBlockedError } from '../../src/cli/platform-installer-health.ts';
import type { PlatformInstallPlan } from '../../src/cli/platform-plan.ts';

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

  it('prepares domain health access via /internal/platform/domain-health-prepare and fails closed on 404', async () => {
    const f = fixture();
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return Response.json({
          ok: true,
          installationId: f.manifest.id,
          prepared: true,
          healthAccessMode: 'public-path-override',
        });
      }),
    );

    const prepared = await preparePlatformDomainHealthAccess(f.target, f.manifest);
    expect(prepared).toEqual({ prepared: true, healthAccessMode: 'public-path-override' });
    expect(calls).toEqual([
      {
        url: `${f.manifest.endpoints.apiUrl}/internal/platform/domain-health-prepare`,
        body: { application: f.target },
      },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404 })),
    );
    await expect(preparePlatformDomainHealthAccess(f.target, f.manifest)).rejects.toThrow(
      `void platform upgrade ${f.manifest.id}`,
    );
  });

  it('treats 302 Cloudflare Access login redirects as PlatformAccessBlockedError', async () => {
    const f = fixture();
    const pending = { ...f.manifest, pendingDomain: f.target };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://company.cloudflareaccess.com/cdn-cgi/access/login' },
          }),
      ),
    );
    await expect(
      probePlatformDomain('void-platform-health.example.com', pending, {
        publicPathOverrides: true,
      }),
    ).rejects.toThrow(/Manage public paths/);
  });

  it('prepares domain health access, re-probes before and after activation, and preserves guidance when Zero Trust is off', async () => {
    const f = fixture();
    f.zone.status = 'active';
    let probes = 0;
    const probeOptions: Array<boolean | undefined> = [];
    const prepared: Array<string> = [];
    const result = await applyPlatformDomain(
      f.client as unknown as PlatformCloudflareClient,
      f.manifest,
      f.target,
      { ...f.plan, zone: f.zone },
      {
        ...f.dependencies,
        probe: async (hostname, _manifest, options) => {
          probes += 1;
          probeOptions.push(options?.publicPathOverrides);
          if (probes === 1) {
            throw new PlatformAccessBlockedError(`https://${hostname}/health`, {
              accountName: f.manifest.account.name,
              accessProtected: true,
              publicPathOverrides: true,
              workers: [f.manifest.deployment.resources.dispatchWorker],
            });
          }
        },
        prepareHealth: async (application) => {
          prepared.push(application.baseDomain);
          return { prepared: true, healthAccessMode: 'public-path-override' };
        },
      },
    );
    // Initial blocked probe, post-prepare probe, and post-activation probe.
    expect(probes).toBe(3);
    expect(probeOptions).toEqual([undefined, true, true]);
    expect(prepared).toEqual([f.target.baseDomain]);
    expect(result.waitingForProtection).toBe(false);

    // When Project Zero Trust is disabled, preserve the original blocked guidance with override mode.
    const disabledFixture = fixture();
    disabledFixture.zone.status = 'active';
    await expect(
      applyPlatformDomain(
        disabledFixture.client as unknown as PlatformCloudflareClient,
        disabledFixture.manifest,
        disabledFixture.target,
        { ...disabledFixture.plan, zone: disabledFixture.zone },
        {
          ...disabledFixture.dependencies,
          probe: async (hostname) => {
            throw new PlatformAccessBlockedError(`https://${hostname}/health`, {
              accountName: disabledFixture.manifest.account.name,
              accessProtected: true,
              workers: [disabledFixture.manifest.deployment.resources.dispatchWorker],
            });
          },
          prepareHealth: async () => ({
            prepared: false,
            healthAccessMode: 'public-path-override',
          }),
        },
      ),
    ).rejects.toThrow(/Manage public paths/);
  });
});
