import { createPlatformDeploymentManifest } from '@void/platform';
import { describe, expect, it } from 'vite-plus/test';
import {
  assertRequiredPlatformSecrets,
  createPlatformInstallationSecrets,
  generateWorkloadIdentityKeyring,
  platformWorkerSecretPayload,
  secretCheckpoint,
} from '../../src/cli/platform-installer-secrets.ts';
import type { PlatformInstallPlan } from '../../src/cli/platform-plan.ts';

const BASE = {
  bootstrapGitHubId: '1',
  bootstrapGitHubLogin: 'admin',
  cloudflareApiToken: 'cf-token',
  databaseUrl: 'postgres://user:password@db.example.com/void',
  githubClientId: 'github-id',
  githubClientSecret: 'github-secret',
  jwtSecret: 'test-only-platform-jwt-secret-material',
  projectSecretKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
  r2AccessKeyId: 'r2-id',
  r2SecretAccessKey: 'r2-secret',
};
const EXISTING = { ...BASE, existingInstallation: true, updateExistingWorkers: true };

describe('workload identity signing keys in the installer', () => {
  it('generates a usable RS256 private key', async () => {
    const { activeKid, keysJson } = generateWorkloadIdentityKeyring(
      new Date('2026-12-14T00:00:00.000Z'),
    );
    expect(activeKid).toMatch(/^wi-20261214-[0-9a-f]{8}$/);
    const keys = JSON.parse(keysJson) as Record<string, JsonWebKey>;
    expect(Object.keys(keys)).toEqual([activeKid]);
    const key = await crypto.subtle.importKey(
      'jwk',
      keys[activeKid],
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    expect(key.type).toBe('private');
  });

  it('generates keys for a fresh install and gives them to the API and proxy only', async () => {
    const secrets = createPlatformInstallationSecrets({ ...BASE, workloadIdentityEnabled: true });
    expect(secrets.workloadIdentityActiveKid).toMatch(/^wi-/);
    expect(secrets.workerSecretUpdates).toEqual({});
    for (const worker of ['api', 'proxy'] as const) {
      expect(
        await platformWorkerSecretPayload(worker, secrets, 'account', 'zone', false),
      ).toMatchObject({
        WORKLOAD_IDENTITY_ACTIVE_KID: secrets.workloadIdentityActiveKid,
        WORKLOAD_IDENTITY_KEYS_JSON: secrets.workloadIdentityKeysJson,
      });
    }
    expect(
      (await platformWorkerSecretPayload('emailGateway', secrets, 'account', 'zone', false)) ?? {},
    ).not.toHaveProperty('WORKLOAD_IDENTITY_KEYS_JSON');
    expect(secretCheckpoint(secrets)).toMatchObject({
      workloadIdentityActiveKid: secrets.workloadIdentityActiveKid,
      workloadIdentityKeysJson: secrets.workloadIdentityKeysJson,
    });
  });

  it('sets nothing while the feature is off', async () => {
    const secrets = createPlatformInstallationSecrets(BASE);
    expect(secrets.workloadIdentityKeysJson).toBe('');
    expect(
      await platformWorkerSecretPayload('api', secrets, 'account', 'zone', false),
    ).not.toHaveProperty('WORKLOAD_IDENTITY_KEYS_JSON');
    expect(secretCheckpoint(secrets)).not.toHaveProperty('workloadIdentityKeysJson');
  });

  it('sends new keys to existing Workers when an upgrade turns the feature on', async () => {
    const secrets = createPlatformInstallationSecrets({
      ...EXISTING,
      workloadIdentityEnabled: true,
      existingWorkloadIdentityEnabled: false,
    });
    const updates = {
      WORKLOAD_IDENTITY_ACTIVE_KID: secrets.workloadIdentityActiveKid,
      WORKLOAD_IDENTITY_KEYS_JSON: secrets.workloadIdentityKeysJson,
    };
    expect(secrets.workerSecretUpdates).toMatchObject(updates);
    expect(
      await platformWorkerSecretPayload('proxy', secrets, 'account', 'zone', true),
    ).toMatchObject(updates);
    expect(
      await platformWorkerSecretPayload('api', secrets, 'account', 'zone', true),
    ).toMatchObject(updates);
  });

  it('keeps the recovered keys on later upgrades without resending them', async () => {
    const { activeKid, keysJson } = generateWorkloadIdentityKeyring();
    const secrets = createPlatformInstallationSecrets({
      ...EXISTING,
      checkpoint: { workloadIdentityActiveKid: activeKid, workloadIdentityKeysJson: keysJson },
      workloadIdentityEnabled: true,
      existingWorkloadIdentityEnabled: true,
    });
    expect(secrets.workloadIdentityActiveKid).toBe(activeKid);
    expect(secrets.workloadIdentityKeysJson).toBe(keysJson);
    expect(secrets.workerSecretUpdates).not.toHaveProperty('WORKLOAD_IDENTITY_KEYS_JSON');
  });

  it('rotates to an explicit key set, which replaces the recovered one', async () => {
    const old = generateWorkloadIdentityKeyring();
    const next = generateWorkloadIdentityKeyring();
    const both = JSON.stringify({ ...JSON.parse(old.keysJson), ...JSON.parse(next.keysJson) });
    const secrets = createPlatformInstallationSecrets({
      ...EXISTING,
      checkpoint: {
        workloadIdentityActiveKid: old.activeKid,
        workloadIdentityKeysJson: old.keysJson,
      },
      workloadIdentityEnabled: true,
      existingWorkloadIdentityEnabled: true,
      workloadIdentityKeysJson: both,
      workloadIdentityActiveKid: old.activeKid,
    });
    expect(Object.keys(JSON.parse(secrets.workloadIdentityKeysJson ?? '{}')).sort()).toEqual(
      [old.activeKid, next.activeKid].sort(),
    );
    expect(secrets.workerSecretUpdates).toMatchObject({
      WORKLOAD_IDENTITY_ACTIVE_KID: old.activeKid,
      WORKLOAD_IDENTITY_KEYS_JSON: secrets.workloadIdentityKeysJson,
    });
    expect(secretCheckpoint(secrets).workloadIdentityKeysJson).toBe(
      secrets.workloadIdentityKeysJson,
    );
  });

  it('rejects incomplete or invalid explicit keys', async () => {
    const { activeKid, keysJson } = generateWorkloadIdentityKeyring();
    const enabled = { ...EXISTING, workloadIdentityEnabled: true };
    expect(() =>
      createPlatformInstallationSecrets({ ...enabled, workloadIdentityKeysJson: keysJson }),
    ).toThrow('must be supplied together');
    expect(() =>
      createPlatformInstallationSecrets({
        ...enabled,
        workloadIdentityKeysJson: keysJson,
        workloadIdentityActiveKid: 'missing',
      }),
    ).toThrow('must identify a key');
    const publicOnly = JSON.stringify({
      [activeKid]: { kty: 'RSA', n: 'n', e: 'AQAB' },
    });
    expect(() =>
      createPlatformInstallationSecrets({
        ...enabled,
        workloadIdentityKeysJson: publicOnly,
        workloadIdentityActiveKid: activeKid,
      }),
    ).toThrow('private RSA JWK');
    expect(() =>
      createPlatformInstallationSecrets({
        ...EXISTING,
        workloadIdentityKeysJson: keysJson,
        workloadIdentityActiveKid: activeKid,
      }),
    ).toThrow('Add --workload-identity');
  });

  it('refuses to generate replacement keys for an enabled installation without recovery state', async () => {
    expect(() =>
      createPlatformInstallationSecrets({
        ...EXISTING,
        workloadIdentityEnabled: true,
        existingWorkloadIdentityEnabled: true,
      }),
    ).toThrow('required to maintain a workload identity installation');
  });

  it('requires the keys to recreate the API or proxy Worker while the feature is on', async () => {
    const deployment = createPlatformDeploymentManifest({
      application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
      capabilities: { workloadIdentity: true },
      displayName: 'Example',
      installationSlug: 'example',
    });
    const plan = {
      deployment,
      actions: [{ key: 'proxy-worker', kind: 'worker', action: 'create' }],
    } as unknown as PlatformInstallPlan;
    const manifest = {
      deployment,
      steps: [{ key: 'bootstrap-access:v1' }],
    } as unknown as Parameters<typeof assertRequiredPlatformSecrets>[1];
    const without = createPlatformInstallationSecrets(BASE);
    expect(() => assertRequiredPlatformSecrets(plan, manifest, without)).toThrow(
      'VOID_PLATFORM_WORKLOAD_IDENTITY_KEYS_JSON',
    );
    const withKeys = createPlatformInstallationSecrets({ ...BASE, workloadIdentityEnabled: true });
    expect(() => assertRequiredPlatformSecrets(plan, manifest, withKeys)).not.toThrow();
  });
});
