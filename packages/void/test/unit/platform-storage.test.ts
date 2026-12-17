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
    'storage location hint',
  );
  expect(() =>
    assertPlatformRuntimeSupportsDeployment(deployment, { storageLocationHint: 1 }),
  ).not.toThrow();
  expect(() =>
    assertPlatformRuntimeSupportsDeployment({ ...deployment, storageLocationHint: undefined }, {}),
  ).not.toThrow();
});
