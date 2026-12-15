import { describe, expect, it } from 'vite-plus/test';
import {
  createPlatformDeploymentManifest,
  parsePlatformDeploymentManifest,
  serializePlatformCapabilities,
} from '../../src/manifest.ts';

describe('configurable authentication deployment manifests', () => {
  it.each(['google', 'oidc', 'cloudflare-access'] as const)(
    'round-trips %s without enabling GitHub',
    (kind) => {
      const manifest = createPlatformDeploymentManifest({
        application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
        displayName: 'Team',
        installationSlug: 'team',
        authentication: { providers: [kind], configurable: true },
        capabilities: { githubOAuth: false, googleOAuth: kind === 'google' },
      });
      expect(manifest.schemaVersion).toBe(3);
      expect(parsePlatformDeploymentManifest(manifest)).toEqual(manifest);
    },
  );
  it('supports workers.dev with independently selected Access protection', () => {
    const manifest = createPlatformDeploymentManifest({
      application: {
        baseDomain: 'team.workers.dev',
        zoneName: '',
        workersDev: { subdomain: 'team', installationId: 'team-12345678' },
      },
      displayName: 'Team',
      installationSlug: 'team',
      authentication: { providers: ['github'], accessProtection: true },
    });
    expect(manifest.schemaVersion).toBe(3);
    expect(manifest.authentication.configurable).toBe(true);
    expect(parsePlatformDeploymentManifest(manifest)).toEqual(manifest);
  });
  it('keeps legacy manifests unchanged and rejects stripping the new contract into an old version', () => {
    const legacy = createPlatformDeploymentManifest({
      application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
      displayName: 'Team',
      installationSlug: 'team',
    });
    expect(legacy.schemaVersion).toBe(1);
    expect(legacy.authentication).toEqual({ providers: ['github'] });
    expect(() =>
      parsePlatformDeploymentManifest({
        ...legacy,
        authentication: { ...legacy.authentication, configurable: true },
      }),
    ).toThrow('schema version 3');
  });
});

describe('optional capabilities in deployment manifests', () => {
  const input = {
    application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
    displayName: 'Team',
    installationSlug: 'team',
  };
  const roundTrip = (manifest: unknown) =>
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- Exercise the JSON representation read by the parser.
    parsePlatformDeploymentManifest(JSON.parse(JSON.stringify(manifest)));

  it('reads missing security audits as off and needs schema version 7 to turn them on', () => {
    const off = createPlatformDeploymentManifest(input);
    expect(off.schemaVersion).toBe(1);
    const { securityAudits: _, ...olderCapabilities } = off.capabilities;
    expect(roundTrip({ ...off, capabilities: olderCapabilities })).toEqual(off);

    const on = createPlatformDeploymentManifest({
      ...input,
      capabilities: { securityAudits: true },
    });
    expect(on.schemaVersion).toBe(7);
    expect(roundTrip(on)).toEqual(on);
    expect(() => roundTrip({ ...on, schemaVersion: 1 })).toThrow('schema version 7');
    expect(() => roundTrip({ ...off, schemaVersion: 7 })).toThrow('schema version 7');
  });

  it.each([false, true])('version-gates Flagship with security audits %s', (securityAudits) => {
    const settings = { ...input, storageLocationHint: 'weur' } as const;
    const off = createPlatformDeploymentManifest({ ...settings, capabilities: { securityAudits } });
    expect(off.schemaVersion).toBe(securityAudits ? 7 : 6);
    const { flagship: _flagship, ...olderCapabilities } = off.capabilities;
    expect(roundTrip({ ...off, capabilities: olderCapabilities })).toEqual(off);

    const on = createPlatformDeploymentManifest({
      ...settings,
      capabilities: { flagship: true, securityAudits },
    });
    expect(on.schemaVersion).toBe(8);
    expect(roundTrip(on)).toEqual(on);
    expect(() => roundTrip({ ...on, schemaVersion: off.schemaVersion })).toThrow(
      'schema version 8',
    );
    expect(() => roundTrip({ ...off, schemaVersion: 8 })).toThrow('schema version 8');
  });

  it.each([false, true])('version-gates Images with feature flags %s', (flagship) => {
    const off = createPlatformDeploymentManifest({ ...input, capabilities: { flagship } });
    expect(off.schemaVersion).toBe(flagship ? 8 : 1);
    const { images: _images, ...olderCapabilities } = off.capabilities;
    expect(roundTrip({ ...off, capabilities: olderCapabilities })).toEqual(off);

    const on = createPlatformDeploymentManifest({
      ...input,
      capabilities: { images: true, flagship },
    });
    expect(on.schemaVersion).toBe(9);
    expect(roundTrip(on)).toEqual(on);
    expect(() => roundTrip({ ...on, schemaVersion: off.schemaVersion })).toThrow(
      'schema version 9',
    );
    expect(() => roundTrip({ ...off, schemaVersion: 9 })).toThrow('schema version 9');
  });

  it.each([false, true])('version-gates Artifacts with Images %s', (images) => {
    const off = createPlatformDeploymentManifest({ ...input, capabilities: { images } });
    expect(off.schemaVersion).toBe(images ? 9 : 1);
    const { artifacts: _artifacts, ...olderCapabilities } = off.capabilities;
    expect(roundTrip({ ...off, capabilities: olderCapabilities })).toEqual(off);
    expect(serializePlatformCapabilities(off.capabilities)).not.toContain('artifacts');

    const on = createPlatformDeploymentManifest({
      ...input,
      capabilities: { artifacts: true, images },
    });
    expect(on.schemaVersion).toBe(11);
    expect(roundTrip(on)).toEqual(on);
    expect(JSON.parse(serializePlatformCapabilities(on.capabilities))).toMatchObject({
      artifacts: true,
    });
    expect(() => roundTrip({ ...on, schemaVersion: off.schemaVersion })).toThrow(
      'schema version 11',
    );
    expect(() => roundTrip({ ...off, schemaVersion: 11 })).toThrow('schema version 11');
  });
  it.each([false, true])('version-gates workload identity with Images %s', (images) => {
    const off = createPlatformDeploymentManifest({ ...input, capabilities: { images } });
    expect(off.schemaVersion).toBe(images ? 9 : 1);
    const { workloadIdentity: _workloadIdentity, ...olderCapabilities } = off.capabilities;
    expect(roundTrip({ ...off, capabilities: olderCapabilities })).toEqual(off);

    const on = createPlatformDeploymentManifest({
      ...input,
      capabilities: { workloadIdentity: true, images },
    });
    expect(on.schemaVersion).toBe(12);
    expect(roundTrip(on)).toEqual(on);
    expect(() => roundTrip({ ...on, schemaVersion: off.schemaVersion })).toThrow(
      'schema version 12',
    );
    expect(() => roundTrip({ ...off, schemaVersion: 12 })).toThrow('schema version 12');

    const both = createPlatformDeploymentManifest({
      ...input,
      capabilities: { artifacts: true, workloadIdentity: true, images },
    });
    expect(both.schemaVersion).toBe(12);
    expect(roundTrip(both)).toEqual(both);
  });
});
