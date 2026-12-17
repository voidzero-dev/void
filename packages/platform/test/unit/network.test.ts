import { describe, expect, it } from 'vite-plus/test';
import {
  createPlatformDeploymentManifest,
  parsePlatformDeploymentManifest,
} from '../../src/manifest.ts';
import { parsePlatformOutboundDenyEntry, platformOutboundDenied } from '../../src/network.ts';
import { createPlatformWorkerConfigs } from '../../src/worker-config.ts';
import { deploymentInput, workerConfigs } from '../worker-config-fixture.ts';

const denied = (url: string, deny: ReadonlyArray<string>) =>
  platformOutboundDenied(new URL(url), deny);

describe('outbound deny list entries', () => {
  it('normalizes hostnames, addresses and ranges', () => {
    expect(parsePlatformOutboundDenyEntry(' Intranet.Example.COM. ')).toBe('intranet.example.com');
    expect(parsePlatformOutboundDenyEntry('metadata')).toBe('metadata');
    expect(parsePlatformOutboundDenyEntry('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(parsePlatformOutboundDenyEntry('192.0.2.1')).toBe('192.0.2.1');
    expect(parsePlatformOutboundDenyEntry('FD00::/8')).toBe('fd00::/8');
  });

  it.each([
    '',
    'https://example.com',
    'example.com/path',
    '10.0.0.0/33',
    '1.2.3',
    '::1/129',
    'a_b',
  ])('rejects %j', (entry) => {
    expect(() => parsePlatformOutboundDenyEntry(entry)).toThrow('must be a hostname');
  });
});

describe('platformOutboundDenied', () => {
  it('matches a hostname and its subdomains', () => {
    const deny = ['example.com'];
    expect(denied('https://example.com/', deny)).toBe(true);
    expect(denied('https://API.example.com./x', deny)).toBe(true);
    expect(denied('https://notexample.com/', deny)).toBe(false);
    expect(denied('https://example.com.evil.test/', deny)).toBe(false);
  });

  it('matches IP literals against addresses and ranges, in any spelling the URL parser accepts', () => {
    const deny = ['10.0.0.0/8', '192.0.2.1', 'fd00::/8'];
    expect(denied('http://10.1.2.3:8080/', deny)).toBe(true);
    expect(denied('http://0x0a.1/', deny)).toBe(true);
    expect(denied('http://192.0.2.1/', deny)).toBe(true);
    expect(denied('http://192.0.2.2/', deny)).toBe(false);
    expect(denied('http://[fd12::1]/', deny)).toBe(true);
    expect(denied('http://[fe80::1]/', deny)).toBe(false);
    // An IPv4-mapped IPv6 address reaches the IPv4 host.
    expect(denied('http://[::ffff:10.0.0.1]/', deny)).toBe(true);
    expect(denied('http://[::ffff:192.0.2.1]/', deny)).toBe(true);
  });

  it('never matches a hostname against a range', () => {
    expect(denied('https://10.example.com/', ['10.0.0.0/8'])).toBe(false);
    expect(denied('http://10.0.0.1/', ['example.com'])).toBe(false);
  });
});

describe('outbound network policy deployment manifest', () => {
  const roundTrip = (manifest: ReturnType<typeof createPlatformDeploymentManifest>) =>
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- Exercise the JSON representation read by the parser.
    parsePlatformDeploymentManifest(JSON.parse(JSON.stringify(manifest)));

  it('keeps an existing installation unchanged', () => {
    const existing = createPlatformDeploymentManifest({
      ...deploymentInput,
      capabilities: { images: true },
    });
    expect(existing).not.toHaveProperty('network');
    expect(existing.schemaVersion).toBe(9);
    expect(roundTrip(existing)).toEqual(existing);
  });

  it('round-trips at schema version 10 with normalized, unique entries', () => {
    const manifest = createPlatformDeploymentManifest({
      ...deploymentInput,
      capabilities: { images: true },
      network: {
        outbound: { deny: ['Intranet.example.com', 'intranet.example.com', '10.0.0.0/8'] },
      },
    });
    expect(manifest.schemaVersion).toBe(10);
    expect(manifest.network).toEqual({
      outbound: { deny: ['intranet.example.com', '10.0.0.0/8'] },
    });
    expect(roundTrip(manifest)).toEqual(manifest);
  });

  it('refuses the setting below schema version 10 and version 10 without it', () => {
    const plain = createPlatformDeploymentManifest(deploymentInput);
    expect(() =>
      parsePlatformDeploymentManifest({ ...plain, network: { outbound: { deny: [] } } }),
    ).toThrow('requires deployment schema version 10');
    expect(() => parsePlatformDeploymentManifest({ ...plain, schemaVersion: 10 })).toThrow(
      'Deployment schema version 10 requires network.',
    );
    expect(() =>
      parsePlatformDeploymentManifest({
        ...plain,
        schemaVersion: 10,
        network: { outbound: { deny: ['https://x'] } },
      }),
    ).toThrow('must be a hostname');
  });
});

describe('outbound network policy Worker configs', () => {
  const tailVars = (configs: ReturnType<typeof workerConfigs>) =>
    configs.tail.vars as Record<string, string>;

  it('binds no outbound Worker while the policy is off', () => {
    const configs = workerConfigs();
    for (const key of ['api', 'dispatch', 'proxy', 'emailGateway'] as const) {
      expect(configs[key].dispatch_namespaces).toEqual([
        { binding: 'DISPATCH', namespace: 'void-example-users' },
      ]);
    }
    expect(tailVars(configs)).not.toHaveProperty('PLATFORM_OUTBOUND_DENY');
    // Sandbox admission stays as before.
    expect(configs.api.vars).not.toHaveProperty('PLATFORM_OUTBOUND_POLICY');
  });

  it('keeps the existing call shape, without a workers.dev subdomain, while the policy is off', () => {
    // Callers written before the policy existed pass no workersSubdomain; this must type-check.
    const input = {
      accountId: 'account',
      apiUrl: 'https://api.example.com',
      proxyUrl: 'https://proxy.example.com',
      emailGatewayUrl: 'https://email-gateway.account.workers.dev',
      deployment: createPlatformDeploymentManifest(deploymentInput),
      healthProbeToken: 'probe',
      installationId: 'installation',
      ownershipNonce: 'ownership',
      platformVersion: '1.0.0',
      resources: {
        hyperdrive: 'db',
        isrCacheKv: 'isr',
        legacyAssetsKv: 'assets',
        routingKv: 'routing',
        zone: 'zone',
      },
      runtimeEntrypoints: {
        api: 'api.mjs',
        dispatch: 'dispatch.mjs',
        emailGateway: 'email-gateway.mjs',
        proxy: 'proxy.mjs',
        tail: 'tail.mjs',
      },
    } satisfies Parameters<typeof createPlatformWorkerConfigs>[0];
    expect(createPlatformWorkerConfigs(input)).toEqual(workerConfigs());
    expect(() =>
      createPlatformWorkerConfigs({
        ...input,
        deployment: createPlatformDeploymentManifest({
          ...deploymentInput,
          network: { outbound: { deny: [] } },
        }),
      }),
    ).toThrow('The outbound network policy needs the workers.dev subdomain.');
  });

  it('routes every platform DISPATCH through the tail Worker and denies platform hostnames', () => {
    const deployment = createPlatformDeploymentManifest({
      ...deploymentInput,
      controlPlane: { dashboardUrl: 'https://dash.example.org' },
      network: { outbound: { deny: ['intranet.example.com', 'api.example.com'] } },
    });
    const configs = workerConfigs({ deployment });
    for (const key of ['api', 'dispatch', 'proxy', 'emailGateway'] as const) {
      expect(configs[key].dispatch_namespaces).toEqual([
        {
          binding: 'DISPATCH',
          namespace: 'void-example-users',
          outbound: { service: 'void-example-tail' },
        },
      ]);
    }
    expect(configs.tail.workers_dev).toBe(false);
    expect(tailVars(configs).PLATFORM_OUTBOUND_DENY.split(',')).toEqual([
      'api.example.com',
      'proxy.example.com',
      'dash.example.org',
      'void-example-api.account.workers.dev',
      'void-example-proxy.account.workers.dev',
      'void-example-email-gateway.account.workers.dev',
      'intranet.example.com',
    ]);
    // The API refuses Sandbox internet access only while this is set.
    expect((configs.api.vars as Record<string, string>).PLATFORM_OUTBOUND_POLICY).toBe('on');
  });
});
