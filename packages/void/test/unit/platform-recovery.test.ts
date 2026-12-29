import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  recordInstallationResource,
  recordInstallationStep,
  setInstallationEndpoints,
  transitionInstallation,
} from '@void/platform';
import type { InstallationResourceKind, PlatformInstallationManifest } from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { hyperdriveOriginConfigHash } from '../../src/cli/platform-cloudflare.ts';
import { REMOTE_INSTALLATION_MANIFEST_KEY } from '../../src/cli/platform-installer.ts';
import { runPlatformLifecycleCommand } from '../../src/cli/platform-lifecycle.ts';
import {
  createPlatformInstallPlan,
  platformProvisionIntentHash,
} from '../../src/cli/platform-plan.ts';
import {
  recoverPlatformInstallations,
  verifyInstallationEndpoint,
} from '../../src/cli/platform-recovery.ts';
import {
  listInstallationManifests,
  listPlatformConnections,
  platformCredentialAccount,
  writeInstallationManifest,
} from '../../src/cli/platform-registry.ts';
import { ownershipMarker } from '../helpers/platform-installation.ts';

const accessMocks = vi.hoisted(() => ({
  client: undefined as object | undefined,
  cloudflared: vi.fn(),
  keychain: new Map<string, string>(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: accessMocks.cloudflared,
}));
vi.mock('../../src/cli/keyring.ts', () => ({
  readKeyringPassword: (_service: string, account: string) =>
    accessMocks.keychain.get(account) ?? null,
  writeKeyringPassword: (_service: string, account: string, token: string) => {
    accessMocks.keychain.set(account, token);
    return true;
  },
}));
vi.mock('../../src/cli/platform-auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/platform-auth.ts')>()),
  resolvePlatformCloudflareCredential: async () => ({
    source: 'environment',
    token: 'cloudflare-token',
  }),
}));
vi.mock('../../src/cli/platform-cloudflare.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/platform-cloudflare.ts')>()),
  PlatformCloudflareClient: class {
    constructor() {
      return accessMocks.client!;
    }
  },
}));

const directories: Array<string> = [];

afterEach(async () => {
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  delete process.env.CF_ACCESS_CLIENT_ID;
  delete process.env.CF_ACCESS_CLIENT_SECRET;
  delete process.env.VOID_ACCESS_ORIGIN;
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

function remoteManifest(workersSubdomain = 'example-workers') {
  const deployment = createPlatformDeploymentManifest({
    application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
    displayName: 'Example',
    installationSlug: 'example',
  });
  let manifest = createPlatformInstallationManifest({
    account: { id: 'account', name: 'Account' },
    createdAt: '2026-09-14T00:00:00.000Z',
    deployment,
    id: 'example-a1b2c3d4',
    ownershipNonce: '0123456789abcdef0123456789abcdef',
    platformVersion: '1.0.0',
  });
  const resources: Array<[string, InstallationResourceKind, string, string]> = [
    ['zone', 'zone', 'zone-id', 'example.com'],
    ['application-dns', 'dns-record', 'dns-id', '*.apps.example.com'],
    ['ai-gateway', 'ai-gateway', deployment.resources.aiGateway, deployment.resources.aiGateway],
    ['routing-kv', 'kv-namespace', 'routing-id', deployment.resources.routingKv],
    ['isr-cache-kv', 'kv-namespace', 'isr-id', deployment.resources.isrCacheKv],
    ['legacy-assets-kv', 'kv-namespace', 'legacy-id', deployment.resources.legacyAssetsKv],
    [
      'assets-bucket',
      'r2-bucket',
      deployment.resources.assetsBucket,
      deployment.resources.assetsBucket,
    ],
    ['usage-queue', 'queue', 'usage-id', deployment.resources.usageQueue],
    ['cron-queue', 'queue', 'cron-id', deployment.resources.cronQueue],
    [
      'dispatch-namespace',
      'dispatch-namespace',
      'dispatch-id',
      deployment.resources.dispatchNamespace,
    ],
    ['hyperdrive', 'hyperdrive', 'hyperdrive-id', deployment.resources.hyperdrive],
    ['api-worker', 'worker', deployment.resources.apiWorker, deployment.resources.apiWorker],
    ['proxy-worker', 'worker', deployment.resources.proxyWorker, deployment.resources.proxyWorker],
    [
      'email-gateway-worker',
      'worker',
      deployment.resources.emailGatewayWorker,
      deployment.resources.emailGatewayWorker,
    ],
    ['tail-worker', 'worker', deployment.resources.tailWorker, deployment.resources.tailWorker],
    [
      'dispatch-worker',
      'worker',
      deployment.resources.dispatchWorker,
      deployment.resources.dispatchWorker,
    ],
  ];
  for (const [key, kind, id, name] of resources) {
    manifest = recordInstallationResource(
      manifest,
      {
        configHash:
          kind === 'dns-record'
            ? createHash('sha256')
                .update(
                  JSON.stringify({
                    content: '100::',
                    kind,
                    name,
                    proxied: true,
                    type: 'AAAA',
                  }),
                )
                .digest('hex')
            : kind === 'hyperdrive'
              ? hyperdriveOriginConfigHash({
                  database: 'void',
                  host: 'db.example.com',
                  port: 5432,
                  scheme: 'postgresql',
                  user: 'user',
                })
              : kind === 'r2-bucket'
                ? createHash('sha256')
                    .update(
                      JSON.stringify({
                        fingerprint: '2026-09-14T00:00:00.000Z',
                        kind: 'r2-bucket',
                        name,
                      }),
                    )
                    .digest('hex')
                : 'hash',
        id,
        key,
        kind,
        name,
        ownership: 'created',
        state: 'ready',
      },
      '2026-09-14T00:00:01.000Z',
    );
  }
  for (const status of [
    'planned',
    'provisioning',
    'deploying',
    'verifying',
    'installed',
  ] as const) {
    manifest = transitionInstallation(manifest, status, '2026-09-14T00:00:02.000Z');
  }
  return setInstallationEndpoints(
    manifest,
    {
      apiUrl: `https://void-example-api.${workersSubdomain}.workers.dev`,
      dashboardUrl: null,
      proxyUrl: `https://void-example-proxy.${workersSubdomain}.workers.dev`,
    },
    '2026-09-14T00:00:03.000Z',
  );
}

async function useRegistryDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'void-platform-recovery-test-'));
  directories.push(directory);
  process.env.VOID_PLATFORM_REGISTRY_DIR = directory;
  return directory;
}

function client(manifest = remoteManifest(), workersSubdomain = 'example-workers') {
  const byName = new Map(manifest.resources.map((resource) => [resource.name, resource]));
  return {
    deleteKvValue: async () => {},
    deleteResource: async () => {},
    deleteR2Object: async () => {},
    emptyR2Bucket: async () => {},
    listAccounts: async () => [{ id: 'account', name: 'Account' }],
    getWorkersSubdomain: async () => workersSubdomain,
    hasActiveCertificateForHostname: async () => true,
    listAiGateways: async () => [
      {
        id: manifest.deployment.resources.aiGateway,
        name: manifest.deployment.resources.aiGateway,
      },
    ],
    findZone: async () => ({
      id: 'zone-id',
      name: 'example.com',
      nameServers: [],
      status: 'active',
    }),
    findZoneForHostname: async () => null,
    listDnsRecords: async () => [
      {
        content: '100::',
        id: 'dns-id',
        name: '*.apps.example.com',
        proxied: true,
        type: 'AAAA',
      },
    ],
    listKvNamespaces: async (_account: string, title?: string) => {
      if (!title) {
        return [{ id: 'routing-id', name: manifest.deployment.resources.routingKv }];
      }
      const resource = byName.get(title);
      return resource?.kind === 'kv-namespace' ? [{ id: resource.id, name: resource.name }] : [];
    },
    getKvValue: async (_account: string, namespace: string, key: string) =>
      namespace === 'routing-id' && key === REMOTE_INSTALLATION_MANIFEST_KEY
        ? JSON.stringify(manifest)
        : null,
    putKvValue: async (_account: string, _namespace: string, _key: string, _value: string) => {},
    getR2Object: async () => {
      const resource = manifest.resources.find((entry) => entry.kind === 'r2-bucket')!;
      return ownershipMarker(manifest, resource);
    },
    getWorkerPlainTextBindings: async (_account: string, name: string) => {
      const resource = manifest.resources.find(
        (entry) => entry.kind === 'worker' && entry.name === name,
      )!;
      return { PLATFORM_OWNERSHIP_MARKER: ownershipMarker(manifest, resource) };
    },
    listR2Buckets: async () => [
      {
        fingerprint: '2026-09-14T00:00:00.000Z',
        id: manifest.deployment.resources.assetsBucket,
        name: manifest.deployment.resources.assetsBucket,
      },
    ],
    listQueues: async (_account: string, name: string) => {
      const resource = byName.get(name);
      return resource?.kind === 'queue' ? [{ id: resource.id, name: resource.name }] : [];
    },
    listDispatchNamespaces: async () => [
      { id: 'dispatch-id', name: manifest.deployment.resources.dispatchNamespace },
    ],
    listHyperdriveConfigs: async () => [
      { id: 'hyperdrive-id', name: manifest.deployment.resources.hyperdrive },
    ],
    getHyperdriveConfig: async () => ({
      id: 'hyperdrive-id',
      name: manifest.deployment.resources.hyperdrive,
      origin: {
        database: 'void',
        host: 'db.example.com',
        port: 5432,
        scheme: 'postgresql' as const,
        user: 'user',
      },
    }),
    listWorkerNames: async () => [
      manifest.deployment.resources.apiWorker,
      manifest.deployment.resources.proxyWorker,
      manifest.deployment.resources.emailGatewayWorker,
      manifest.deployment.resources.tailWorker,
      manifest.deployment.resources.dispatchWorker,
    ],
    listWorkerDomains: async () => [],
    listWorkerRoutes: async () => [],
  };
}

describe('platform recovery', () => {
  it('authenticates endpoint verification with explicitly scoped Access proof', async () => {
    process.env.CF_ACCESS_CLIENT_ID = 'service-id';
    process.env.CF_ACCESS_CLIENT_SECRET = 'service-secret';
    process.env.VOID_ACCESS_ORIGIN = 'https://api.staging.void.cloud';
    const manifest = {
      ...remoteManifest(),
      endpoints: {
        ...remoteManifest().endpoints,
        apiUrl: 'https://api.staging.void.cloud',
      },
    };
    let headers = new Headers();
    let redirect: RequestRedirect | undefined;

    await verifyInstallationEndpoint(manifest, async (_input, init) => {
      headers = new Headers(init?.headers);
      redirect = init?.redirect;
      return Response.json({ installationId: manifest.id });
    });

    expect(headers.get('CF-Access-Client-Id')).toBe('service-id');
    expect(headers.get('CF-Access-Client-Secret')).toBe('service-secret');
    expect(redirect).toBe('manual');
  });

  it('limits shared-account discovery before verifying unrelated endpoints', async () => {
    let verified = false;
    await expect(
      recoverPlatformInstallations(
        client(),
        'account',
        async () => {
          verified = true;
          throw new Error('must not verify an unrelated installation');
        },
        'different-installation',
      ),
    ).resolves.toEqual([]);
    expect(verified).toBe(false);
  });

  it('recovers a fully verified remote ownership manifest', async () => {
    const directory = await useRegistryDir();
    const verified: Array<string> = [];
    const recovered = await recoverPlatformInstallations(client(), 'account', async (manifest) => {
      verified.push(manifest.id);
    });
    expect(recovered).toHaveLength(1);
    expect(verified).toEqual(['example-a1b2c3d4']);
    expect(listInstallationManifests(directory)).toEqual(recovered);
    expect(listPlatformConnections(directory)[0]).toMatchObject({
      installationId: 'example-a1b2c3d4',
      kind: 'installed',
    });
  });

  it('recovers a Workers VPC Hyperdrive by origin identity even when caching is enabled', async () => {
    const directory = await useRegistryDir();
    const remote = remoteManifest();
    const resource = remote.resources.find((entry) => entry.key === 'hyperdrive')!;
    const manifest = recordInstallationResource(
      remote,
      {
        ...resource,
        ownership: 'adopted',
        configHash: 'fa8ba14273c6fe1dce2e7b58bfac73a3049b0a8a7e30e37d59f47544cc1702f2',
      },
      remote.updatedAt,
    );
    const live = {
      id: resource.id,
      name: resource.name,
      cachingDisabled: true,
      origin: {
        database: 'void',
        scheme: 'postgresql' as const,
        serviceId: 'f537187c-73f7-4ad8-bcb6-38e3e3ac1177',
        user: 'user',
      },
    };
    const fake = client(manifest);
    await expect(
      recoverPlatformInstallations(
        {
          ...fake,
          getHyperdriveConfig: async () => ({
            ...live,
            origin: { ...live.origin, serviceId: live.origin.serviceId.toUpperCase() },
          }),
        },
        'account',
        async () => {},
      ),
    ).resolves.toHaveLength(1);
    expect(listInstallationManifests(directory)[0]?.id).toBe(remote.id);
    await expect(
      recoverPlatformInstallations(
        {
          ...fake,
          getHyperdriveConfig: async () => ({
            ...live,
            origin: { ...live.origin, serviceId: 'different-service' },
          }),
        },
        'account',
        async () => {},
      ),
    ).rejects.toThrow('changed configuration');
    await expect(
      recoverPlatformInstallations(
        { ...fake, getHyperdriveConfig: async () => ({ ...live, cachingDisabled: false }) },
        'account',
        async () => {},
      ),
    ).resolves.toHaveLength(1);
  });

  it('recovers a verified installation with a missing owned Worker so repair can recreate it', async () => {
    const directory = await useRegistryDir();
    const remote = remoteManifest();
    const missingWorker = remote.deployment.resources.apiWorker;
    const fake = client(remote);
    fake.listWorkerNames = async () =>
      remote.resources
        .filter((resource) => resource.kind === 'worker' && resource.name !== missingWorker)
        .map((resource) => resource.name);
    let endpointChecks = 0;

    const recovered = await recoverPlatformInstallations(fake, 'account', async () => {
      endpointChecks++;
    });

    expect(recovered).toHaveLength(1);
    expect(listInstallationManifests(directory)).toEqual(recovered);
    expect(endpointChecks).toBe(0);
    const manifest = recovered[0];
    const repairPlan = await createPlatformInstallPlan(
      fake,
      {
        accountId: manifest.account.id,
        applicationDomain: manifest.deployment.application.baseDomain,
        controlPlaneDomain: manifest.deployment.controlPlane.apiHostname ?? '',
        dedicatedZone: manifest.deployment.application.dedicatedZone,
        displayName: manifest.deployment.displayName,
        installationSlug: manifest.deployment.installationSlug,
        zoneName: manifest.deployment.application.zoneName,
      },
      manifest,
      { repairMissing: true },
    );
    expect(repairPlan.actions.find((action) => action.key === 'api-worker')).toMatchObject({
      action: 'create',
      id: null,
      name: missingWorker,
    });
  });

  it('rejects discovery when a surviving Worker belongs to another installation', async () => {
    const directory = await useRegistryDir();
    const remote = remoteManifest();
    const fake = client(remote);
    const conflicting = {
      ...remote,
      ownershipNonce: 'fedcba9876543210fedcba9876543210',
    };
    fake.getWorkerPlainTextBindings = async (_account, name) => {
      const resource = remote.resources.find(
        (entry) => entry.kind === 'worker' && entry.name === name,
      )!;
      return {
        PLATFORM_OWNERSHIP_MARKER:
          name === remote.deployment.resources.apiWorker
            ? ownershipMarker(conflicting, resource)
            : ownershipMarker(remote, resource),
      };
    };

    await expect(recoverPlatformInstallations(fake, 'account', async () => {})).rejects.toThrow(
      'belongs to another installation',
    );
    expect(listInstallationManifests(directory)).toEqual([]);
  });

  it('discovers a routing namespace created under a retry name', async () => {
    const directory = await useRegistryDir();
    const base = remoteManifest();
    const retryName = `${base.deployment.resources.routingKv}-retry-0123456789`;
    const manifest = {
      ...base,
      deployment: {
        ...base.deployment,
        resources: { ...base.deployment.resources, routingKv: retryName },
      },
      resources: base.resources.map((resource) =>
        resource.key === 'routing-kv' ? { ...resource, name: retryName } : resource,
      ),
    };

    await expect(
      recoverPlatformInstallations(client(manifest), 'account', async () => {}),
    ).resolves.toHaveLength(1);
    expect(listInstallationManifests(directory)[0]?.resources).toContainEqual(
      expect.objectContaining({ key: 'routing-kv', name: retryName }),
    );
  });

  it('refuses ownership metadata from a different routing namespace', async () => {
    const directory = await useRegistryDir();
    const manifest = remoteManifest();
    const tampered = {
      ...manifest,
      resources: manifest.resources.map((resource) =>
        resource.key === 'routing-kv' ? { ...resource, id: 'different-id' } : resource,
      ),
    };
    await expect(
      recoverPlatformInstallations(client(tampered), 'account', async () => {}),
    ).rejects.toThrow('does not match');
    expect(listInstallationManifests(directory)).toEqual([]);
  });

  it('recovers a disabled installation without probing its private endpoint', async () => {
    await useRegistryDir();
    const installed = remoteManifest();
    const disabled = {
      ...installed,
      desiredState: 'disabled' as const,
      status: 'disabled' as const,
    };
    let endpointChecks = 0;
    const recovered = await recoverPlatformInstallations(client(disabled), 'account', async () => {
      endpointChecks++;
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ desiredState: 'disabled', status: 'disabled' });
    expect(endpointChecks).toBe(0);
  });

  it('recovers an interrupted uninstall without probing its removed endpoint', async () => {
    await useRegistryDir();
    const interrupted = { ...remoteManifest(), status: 'uninstalling' as const };
    let endpointChecks = 0;

    const recovered = await recoverPlatformInstallations(
      client(interrupted),
      'account',
      async () => {
        endpointChecks++;
      },
    );

    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe('uninstalling');
    expect(endpointChecks).toBe(0);
  });

  it('recovers an interrupted install before endpoints were checkpointed', async () => {
    const directory = await useRegistryDir();
    const interrupted = {
      ...remoteManifest(),
      endpoints: { apiUrl: null, dashboardUrl: null, proxyUrl: null },
      status: 'deploying' as const,
    };
    let endpointChecks = 0;

    const recovered = await recoverPlatformInstallations(
      client(interrupted),
      'account',
      async () => {
        endpointChecks++;
      },
    );

    expect(recovered).toEqual([interrupted]);
    expect(listInstallationManifests(directory)).toEqual([interrupted]);
    expect(listPlatformConnections(directory)).toEqual([]);
    expect(endpointChecks).toBe(0);
  });

  it('recovers a Worker deployed before its resource checkpoint', async () => {
    await useRegistryDir();
    const base = remoteManifest();
    const installationId = 'example-a1b2c3d4e5f6';
    const workerName = 'void-example-a1b2c3d4e5f6-api';
    let interrupted: PlatformInstallationManifest = {
      ...base,
      deployment: {
        ...base.deployment,
        resources: { ...base.deployment.resources, apiWorker: workerName },
      },
      endpoints: { apiUrl: null, dashboardUrl: null, proxyUrl: null },
      id: installationId,
      resources: base.resources.filter((resource) => resource.key !== 'api-worker'),
      status: 'deploying' as const,
    };
    interrupted = recordInstallationStep(
      interrupted,
      {
        completedAt: '2026-09-14T00:00:04.000Z',
        key: 'provision-intent:api-worker',
        resultHash: platformProvisionIntentHash(interrupted, 'api-worker', 'worker', workerName),
      },
      '2026-09-14T00:00:04.000Z',
    );
    const fake = client(interrupted);
    const workerResource = {
      configHash: 'hash',
      id: workerName,
      key: 'api-worker',
      kind: 'worker' as const,
      name: workerName,
      ownership: 'created' as const,
      state: 'ready' as const,
    };
    fake.getWorkerPlainTextBindings = async (_account, name) => {
      const resource =
        name === workerName
          ? workerResource
          : interrupted.resources.find((entry) => entry.kind === 'worker' && entry.name === name)!;
      return { PLATFORM_OWNERSHIP_MARKER: ownershipMarker(interrupted, resource) };
    };

    const [recovered] = await recoverPlatformInstallations(fake, 'account', async () => {});
    expect(recovered?.resources.find((resource) => resource.key === 'api-worker')).toMatchObject({
      id: workerName,
      key: 'api-worker',
      kind: 'worker',
      name: workerName,
      ownership: 'created',
      state: 'ready',
    });
  });

  it('keeps locally advanced lifecycle progress during discovery', async () => {
    await useRegistryDir();
    const remote = remoteManifest();
    const local = {
      ...remote,
      status: 'failed' as const,
      updatedAt: '2026-09-14T00:00:04.000Z',
    };
    writeInstallationManifest(local);

    await expect(
      recoverPlatformInstallations(client(remote), 'account', async () => {}),
    ).resolves.toEqual([local]);
    expect(listInstallationManifests()).toEqual([local]);
  });

  it('rejects a locally advanced manifest with a different proxy origin', async () => {
    await useRegistryDir();
    const remote = remoteManifest();
    const local = {
      ...remote,
      endpoints: { ...remote.endpoints, proxyUrl: 'https://attacker.example' },
      status: 'failed' as const,
      updatedAt: '2026-09-14T00:00:04.000Z',
    };
    writeInstallationManifest(local);

    await expect(
      recoverPlatformInstallations(client(remote), 'account', async () => {}),
    ).rejects.toThrow('inconsistent proxy metadata');
    expect(listPlatformConnections()).toEqual([]);
    expect(listInstallationManifests()).toEqual([local]);
  });

  it('accepts a deterministic endpoint advancement from a local checkpoint', async () => {
    await useRegistryDir();
    const complete = remoteManifest();
    const remote = {
      ...complete,
      endpoints: { apiUrl: null, dashboardUrl: null, proxyUrl: null },
      status: 'deploying' as const,
    };
    const local = {
      ...remote,
      endpoints: complete.endpoints,
      updatedAt: '2026-09-14T00:00:04.000Z',
    };
    writeInstallationManifest(local);

    await expect(
      recoverPlatformInstallations(client(remote), 'account', async () => {}),
    ).resolves.toEqual([local]);
    expect(listPlatformConnections()).toHaveLength(1);
  });
});

describe('discovery behind Cloudflare Access', () => {
  const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;
  const jwt = (expiry: number) =>
    `e30.${Buffer.from(JSON.stringify({ exp: expiry })).toString('base64url')}.signature`;
  const accepted = jwt(inSeconds(900));
  const loginUrl = 'https://team.cloudflareaccess.com/cdn-cgi/access/login/platform';
  const terminals = (['stdin', 'stdout', 'stderr'] as const).map(
    (name) => [name, process[name].isTTY] as const,
  );
  let installations = 0;
  let directory = '';

  beforeEach(async () => {
    directory = await useRegistryDir();
    accessMocks.cloudflared.mockReset().mockReturnValue({ status: 1, stdout: '' });
    accessMocks.keychain.clear();
    for (const name of [
      'CF_ACCESS_CLIENT_ID',
      'CF_ACCESS_CLIENT_SECRET',
      'CF_ACCESS_TOKEN',
      'VOID_ACCESS_CREDENTIALS',
      'VOID_ACCESS_ORIGIN',
    ]) {
      vi.stubEnv(name, '');
    }
    setTerminal(false);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const [name, value] of terminals) {
      Object.defineProperty(process[name], 'isTTY', { configurable: true, value });
    }
  });

  /** Standard output stays redirected, so progress prints as plain lines. */
  function setTerminal(interactive: boolean) {
    for (const [name, value] of [
      ['stdin', interactive],
      ['stdout', false],
      ['stderr', interactive],
    ] as const) {
      Object.defineProperty(process[name], 'isTTY', { configurable: true, value });
    }
  }

  /** `cloudflared` prints the token that a sign-in in the browser gives. */
  function signInWithBrowser(token: string) {
    let signedIn = false;
    accessMocks.cloudflared.mockImplementation((_command: string, args: Array<string>) => {
      if (args[1] === 'login') {
        signedIn = true;
        return { status: 0, stdout: '' };
      }
      return signedIn ? { status: 0, stdout: token } : { status: 1, stdout: '' };
    });
  }

  /** One installation in the account, and what its API answers. */
  async function simulatePlatformApi(
    answer?: (headers: Headers, installationId: string) => Response | undefined,
  ) {
    // Sign-ins are remembered per origin while the process runs, so each test has its own origin.
    const subdomain = `access-${++installations}`;
    const manifest = remoteManifest(subdomain);
    const requests: Array<{ url: string; headers: Headers; redirect?: RequestRedirect }> = [];
    accessMocks.client = client(manifest, subdomain);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({ url, headers, redirect: init?.redirect });
      const passed =
        headers.get('cf-access-token') === accepted ||
        headers.get('CF-Access-Client-Secret') === 'accepted-secret';
      return (
        answer?.(headers, manifest.id) ??
        (passed
          ? Response.json({ installationId: manifest.id })
          : new Response(null, { status: 302, headers: { Location: loginUrl } }))
      );
    });
    const apiUrl = manifest.endpoints.apiUrl!;
    return {
      apiUrl,
      requests,
      saveSignIn: (token: string, origin = apiUrl) =>
        accessMocks.keychain.set(platformCredentialAccount(origin), token),
      savedSignIn: () => accessMocks.keychain.get(platformCredentialAccount(apiUrl)),
      discovered: () => listInstallationManifests(directory).map(({ id }) => id),
    };
  }

  const discover = () =>
    runPlatformLifecycleCommand({ subcommand: 'discover', account: 'account', selector: '' });

  const tokensSent = (requests: ReadonlyArray<{ headers: Headers }>) =>
    requests.map(({ headers }) => headers.get('cf-access-token'));

  it('uses the saved sign-in', async () => {
    const api = await simulatePlatformApi();
    api.saveSignIn(accepted);

    await discover();

    expect(api.discovered()).toEqual(['example-a1b2c3d4']);
    expect(tokensSent(api.requests)).toEqual([accepted]);
    expect(accessMocks.cloudflared).not.toHaveBeenCalled();
  });

  it.each([
    ['has expired', jwt(1), [null, accepted]],
    ['is rejected before it expires', jwt(inSeconds(600)), [jwt(inSeconds(600)), accepted]],
    ['is missing', null, [null, accepted]],
  ])('signs in with the browser when the saved sign-in %s', async (_case, saved, sent) => {
    const api = await simulatePlatformApi();
    if (saved) {
      api.saveSignIn(saved);
    }
    setTerminal(true);
    signInWithBrowser(accepted);

    await discover();

    expect(api.discovered()).toEqual(['example-a1b2c3d4']);
    expect(tokensSent(api.requests)).toEqual(sent);
    // Never the redirect target, and never followed with the credentials attached.
    expect(new Set(api.requests.map(({ url }) => url))).toEqual(
      new Set([`${api.apiUrl}/.well-known/void-platform`]),
    );
    expect(api.requests.every(({ redirect }) => redirect === 'manual')).toBe(true);
    expect(accessMocks.cloudflared).toHaveBeenCalledWith(
      'cloudflared',
      ['access', 'login', '--quiet', api.apiUrl],
      expect.anything(),
    );
    expect(api.savedSignIn()).toBe(accepted);
  });

  it.each([
    ['has expired', jwt(1)],
    ['is missing', null],
  ])(
    'says which credentials to set without a terminal when the saved sign-in %s',
    async (_case, saved) => {
      const api = await simulatePlatformApi();
      if (saved) {
        api.saveSignIn(saved);
      }

      await expect(discover()).rejects.toThrow(
        `set VOID_ACCESS_CREDENTIALS with an entry for ${api.apiUrl}. See https://void.cloud/guide/platform/installation/maintenance#company-access`,
      );

      expect(api.discovered()).toEqual([]);
      expect(
        accessMocks.cloudflared.mock.calls.some(
          ([, args]) => (args as Array<string>)[1] === 'login',
        ),
      ).toBe(false);
    },
  );

  describe('with a sign-in in the cache of cloudflared', () => {
    const cached = jwt(inSeconds(700));
    const logins = () =>
      accessMocks.cloudflared.mock.calls.filter(
        ([, args]) => (args as Array<string>)[1] === 'login',
      );
    /** `cloudflared access token` prints the cached token until a sign-in in the browser. */
    function cacheSignIn(inCache: string, fromBrowser: string) {
      let printed = inCache;
      accessMocks.cloudflared.mockImplementation((_command: string, args: Array<string>) => {
        if (args[1] === 'login') {
          printed = fromBrowser;
          return { status: 0, stdout: '' };
        }
        return { status: 0, stdout: printed };
      });
    }

    it.each([
      ['has expired', jwt(1), [null, accepted]],
      ['is rejected', jwt(inSeconds(600)), [jwt(inSeconds(600)), accepted]],
      ['is missing', null, [null, accepted]],
    ])('uses it without the browser when the saved one %s', async (_case, saved, sent) => {
      const api = await simulatePlatformApi();
      if (saved) {
        api.saveSignIn(saved);
      }
      cacheSignIn(accepted, accepted);

      await discover();

      expect(tokensSent(api.requests)).toEqual(sent);
      expect(logins()).toEqual([]);
      expect(api.savedSignIn()).toBe(accepted);
    });

    it.each([
      ['has expired', jwt(1), [null, cached, accepted]],
      ['is rejected', jwt(inSeconds(600)), [jwt(inSeconds(600)), cached, accepted]],
      ['is missing', null, [null, cached, accepted]],
    ])(
      'opens the browser once when Access rejects it and the saved one %s',
      async (_case, saved, sent) => {
        const api = await simulatePlatformApi();
        if (saved) {
          api.saveSignIn(saved);
        }
        setTerminal(true);
        cacheSignIn(cached, accepted);

        await discover();

        expect(api.discovered()).toEqual(['example-a1b2c3d4']);
        expect(tokensSent(api.requests)).toEqual(sent);
        expect(logins()).toHaveLength(1);
        expect(api.savedSignIn()).toBe(accepted);
      },
    );

    it('fails when Access also rejects the sign-in from the browser', async () => {
      const api = await simulatePlatformApi();
      const fromBrowser = jwt(inSeconds(800));
      setTerminal(true);
      cacheSignIn(cached, fromBrowser);

      await expect(discover()).rejects.toThrow(
        `Cloudflare Access rejected the new sign-in for ${api.apiUrl}.`,
      );

      expect(tokensSent(api.requests)).toEqual([null, cached, fromBrowser]);
      expect(logins()).toHaveLength(1);
    });

    it('does not open a browser without a terminal when Access rejects it', async () => {
      const api = await simulatePlatformApi();
      cacheSignIn(cached, accepted);

      await expect(discover()).rejects.toThrow(
        `Cloudflare Access rejected the saved sign-in for ${api.apiUrl}. Run this command in a terminal to sign in`,
      );

      expect(tokensSent(api.requests)).toEqual([null, cached]);
      expect(logins()).toEqual([]);
    });
  });

  it('sends the service token from the environment instead of the saved sign-in', async () => {
    const api = await simulatePlatformApi();
    api.saveSignIn(accepted);
    vi.stubEnv('VOID_ACCESS_ORIGIN', api.apiUrl);
    vi.stubEnv('CF_ACCESS_CLIENT_ID', 'service-id');
    vi.stubEnv('CF_ACCESS_CLIENT_SECRET', 'accepted-secret');

    await discover();

    expect(api.discovered()).toEqual(['example-a1b2c3d4']);
    expect(tokensSent(api.requests)).toEqual([null]);
    expect(api.requests[0].headers.get('CF-Access-Client-Id')).toBe('service-id');
  });

  it.each([
    [302, undefined, 'Cloudflare Access rejected the service token in CF_ACCESS_CLIENT_ID for'],
    [
      401,
      () => new Response('Unauthorized', { status: 401 }),
      'returned HTTP 401 to the service token in CF_ACCESS_CLIENT_ID',
    ],
    [
      403,
      () => new Response('Forbidden', { status: 403 }),
      'returned HTTP 403 to the service token in CF_ACCESS_CLIENT_ID',
    ],
  ])('says that the API rejected the service token with %s', async (_status, answer, message) => {
    const api = await simulatePlatformApi(answer);
    vi.stubEnv('VOID_ACCESS_ORIGIN', api.apiUrl);
    vi.stubEnv('CF_ACCESS_CLIENT_ID', 'service-id');
    vi.stubEnv('CF_ACCESS_CLIENT_SECRET', 'old-secret');
    setTerminal(true);
    signInWithBrowser(accepted);

    await expect(discover()).rejects.toThrow(message);

    expect(api.requests).toHaveLength(1);
    expect(accessMocks.cloudflared).not.toHaveBeenCalled();
  });

  it('does not sign in when the API redirects somewhere else', async () => {
    const api = await simulatePlatformApi(
      () => new Response(null, { status: 302, headers: { Location: 'https://example.com/login' } }),
    );
    setTerminal(true);
    signInWithBrowser(accepted);

    await expect(discover()).rejects.toThrow('is not reachable (HTTP 302)');

    expect(api.requests).toHaveLength(1);
    expect(accessMocks.cloudflared).not.toHaveBeenCalled();
  });

  it('sends one request without credentials to a platform without Access', async () => {
    const api = await simulatePlatformApi((_headers, id) => Response.json({ installationId: id }));
    api.saveSignIn(accepted, 'https://void-other-api.example.workers.dev');

    await discover();

    expect(api.discovered()).toEqual(['example-a1b2c3d4']);
    expect(tokensSent(api.requests)).toEqual([null]);
    expect(accessMocks.cloudflared).not.toHaveBeenCalled();
  });

  it('ignores an expired sign-in when the platform no longer uses Access', async () => {
    const api = await simulatePlatformApi((_headers, id) => Response.json({ installationId: id }));
    api.saveSignIn(jwt(1));

    await discover();

    expect(tokensSent(api.requests)).toEqual([null]);
    expect(accessMocks.cloudflared).not.toHaveBeenCalled();
  });

  it('rejects an API that belongs to another installation after signing in', async () => {
    const api = await simulatePlatformApi((headers) =>
      headers.get('cf-access-token') === accepted
        ? Response.json({ installationId: 'another-installation' })
        : undefined,
    );
    api.saveSignIn(accepted);

    await expect(discover()).rejects.toThrow('endpoint identity does not match');

    expect(api.discovered()).toEqual([]);
  });
});
