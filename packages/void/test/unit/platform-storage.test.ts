import { createPlatformDeploymentManifest } from '@void/platform';
import { expect, it } from 'vite-plus/test';
import { assertPlatformRuntimeSupportsDeployment } from '../../src/cli/platform-features.ts';

it('rejects runtimes that would ignore the configured storage location', () => {
  const deployment = createPlatformDeploymentManifest({
    application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
    displayName: 'Example',
    installationSlug: 'example',
    storageLocationHint: 'apac',
  });
  expect(() => assertPlatformRuntimeSupportsDeployment(deployment, {})).toThrow(
    'platform: This runtime cannot apply the storage location hint. Upgrade Void or use a current platform runtime.',
  );
  expect(() =>
    assertPlatformRuntimeSupportsDeployment(deployment, { storageLocationHint: 1 }),
  ).not.toThrow();
  expect(() =>
    assertPlatformRuntimeSupportsDeployment({ ...deployment, storageLocationHint: undefined }, {}),
  ).not.toThrow();
});
