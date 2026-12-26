import { describe, expect, it } from 'vite-plus/test';
import {
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_DEPLOYMENT_LATEST_SCHEMA_VERSION,
  PLATFORM_DEPLOYMENT_SETTINGS,
  PLATFORM_FEATURES,
} from '../../src/features.ts';
import {
  createPlatformDeploymentManifest,
  parsePlatformDeploymentManifest,
} from '../../src/manifest.ts';
import type { PlatformDeploymentManifestInput } from '../../src/manifest.ts';
import {
  CREATED_DEPLOYMENT_MANIFESTS,
  LEGACY_DEPLOYMENT_MANIFESTS,
} from '../fixtures/deployment-manifests.ts';

const base = {
  application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
  displayName: 'Example',
  installationSlug: 'example',
} satisfies PlatformDeploymentManifestInput;
const workersDev = {
  application: {
    baseDomain: 'acme.workers.dev',
    zoneName: '',
    workersDev: { subdomain: 'acme', installationId: 'inst-1' },
  },
} satisfies Partial<PlatformDeploymentManifestInput>;

/** One input per schema version from 1, each enabling that version's entry and some older ones. */
const inputs = [
  base,
  { ...base, ...workersDev },
  {
    ...base,
    authentication: { providers: ['github', 'oidc'], accessProtection: true },
    capabilities: { githubOAuth: true },
  },
  { ...base, appAccess: 'platform' },
  { ...base, runtimeLogs: 'minimal', appAccess: 'public' },
  { ...base, storageLocationHint: 'weur' },
  { ...base, capabilities: { securityAudits: true, customDomains: true } },
  { ...base, capabilities: { flagship: true } },
  { ...base, capabilities: { images: true, flagship: true } },
  { ...base, network: { outbound: { deny: ['10.0.0.0/8', '10.0.0.0/8', 'example.org'] } } },
  {
    ...base,
    ...workersDev,
    capabilities: { artifacts: true, securityAudits: true, images: true },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    ...workersDev,
    capabilities: { aiSearch: true, artifacts: true, securityAudits: true, images: true },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    ...workersDev,
    capabilities: {
      analyticsEngine: true,
      aiSearch: true,
      artifacts: true,
      securityAudits: true,
      images: true,
    },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    ...workersDev,
    capabilities: {
      analyticsEngine: true,
      media: true,
      aiSearch: true,
      artifacts: true,
      securityAudits: true,
      images: true,
    },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    ...workersDev,
    capabilities: {
      analyticsEngine: true,
      media: true,
      webSearch: true,
      aiSearch: true,
      artifacts: true,
      securityAudits: true,
      images: true,
    },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    ...workersDev,
    capabilities: {
      analyticsEngine: true,
      media: true,
      webSearch: true,
      dynamicWorkers: true,
      aiSearch: true,
      artifacts: true,
      securityAudits: true,
      images: true,
    },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    projectBindings: [
      { name: 'git', id: '00000000-0000-4000-8000-000000000001', service: 'git-bridge' },
    ],
  },
  {
    ...base,
    ...workersDev,
    capabilities: {
      analyticsEngine: true,
      media: true,
      webSearch: true,
      dynamicWorkers: true,
      vectorize: true,
      aiSearch: true,
      artifacts: true,
      securityAudits: true,
      images: true,
    },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
  {
    ...base,
    ...workersDev,
    capabilities: {
      analyticsEngine: true,
      media: true,
      webSearch: true,
      dynamicWorkers: true,
      vectorize: true,
      pipelines: true,
      aiSearch: true,
      artifacts: true,
      securityAudits: true,
      images: true,
    },
    runtimeLogs: 'minimal',
    storageLocationHint: 'enam',
    network: { outbound: { deny: [] } },
    appAccess: 'custom',
    authentication: { providers: ['github'], configurable: true },
  },
] satisfies ReadonlyArray<PlatformDeploymentManifestInput>;
const versions = inputs.map((_, index) => index + 1);

describe('deployment manifest schema versions', () => {
  it('covers every schema version', () => {
    expect(versions.at(-1)).toBe(PLATFORM_DEPLOYMENT_LATEST_SCHEMA_VERSION);
    expect(CREATED_DEPLOYMENT_MANIFESTS).toHaveLength(versions.length);
  });

  it('gives each version from 2 to exactly one feature or setting', () => {
    const owners = [
      ...PLATFORM_CAPABILITY_NAMES.map((name) => PLATFORM_FEATURES[name].schemaVersion),
      ...Object.values(PLATFORM_DEPLOYMENT_SETTINGS).map((setting) => setting.schemaVersion),
    ].filter((version) => version > 1);
    expect([...owners].sort((a, b) => a - b)).toEqual(versions.slice(1));
  });

  it.each(versions)('writes version %i byte for byte as before', (version) => {
    const created = JSON.stringify(createPlatformDeploymentManifest(inputs[version - 1]));
    expect(created).toBe(CREATED_DEPLOYMENT_MANIFESTS[version - 1]);
    expect(JSON.stringify(parsePlatformDeploymentManifest(JSON.parse(created)))).toBe(created);
  });

  it.each(LEGACY_DEPLOYMENT_MANIFESTS.map((_, index) => index + 1))(
    'reads a version %i document from before the optional capabilities as before',
    (version) => {
      const { stored, parsed } = LEGACY_DEPLOYMENT_MANIFESTS[version - 1];
      expect(JSON.stringify(parsePlatformDeploymentManifest(JSON.parse(stored)))).toBe(parsed);
    },
  );

  it.each(versions)('refuses version %i content stored under any other version', (version) => {
    for (const other of versions) {
      if (other === version) {
        continue;
      }
      const document = {
        ...JSON.parse(CREATED_DEPLOYMENT_MANIFESTS[version - 1]),
        schemaVersion: other,
      };
      expect(() => parsePlatformDeploymentManifest(document), `as version ${other}`).toThrow();
    }
  });

  it('reads a version 3 document whose OIDC provider implies configurable sign-in', () => {
    const stored = CREATED_DEPLOYMENT_MANIFESTS[2].replace('"configurable":true,', '');
    expect(stored).not.toContain('configurable');

    const manifest = parsePlatformDeploymentManifest(JSON.parse(stored));

    expect(manifest.schemaVersion).toBe(3);
    expect(manifest.authentication.providers).toEqual(['github', 'oidc']);
  });

  it('names the entry a stored version is missing or lacks', () => {
    const images = JSON.parse(CREATED_DEPLOYMENT_MANIFESTS[8]);
    expect(() => parsePlatformDeploymentManifest({ ...images, schemaVersion: 8 })).toThrow(
      'capabilities.images requires deployment schema version 9.',
    );
    expect(() =>
      parsePlatformDeploymentManifest({
        ...JSON.parse(CREATED_DEPLOYMENT_MANIFESTS[0]),
        schemaVersion: 10,
      }),
    ).toThrow('Deployment schema version 10 requires network.');
    expect(() => parsePlatformDeploymentManifest({ ...images, schemaVersion: 20 })).toThrow(
      'Unsupported platform deployment schema version: 20.',
    );
  });
});
