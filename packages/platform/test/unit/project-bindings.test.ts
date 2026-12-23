import { expect, it } from 'vite-plus/test';
import {
  createPlatformDeploymentManifest,
  parsePlatformDeploymentManifest,
} from '../../src/manifest.ts';
import { projectBindingCatalog } from '../../src/project-bindings.ts';
import { workerConfigs } from '../worker-config-fixture.ts';

const base = {
  installationSlug: 'example',
  displayName: 'Example',
  application: { baseDomain: 'apps.example.org', zoneName: 'example.org' },
};
const service = { name: 'git', service: 'git-bridge' };
const secret = { name: 'gateway', storeId: 'a'.repeat(32), secretName: 'GATEWAY_KEY' };

it('preserves unchanged targets across upgrades and retires replaced or removed handles', () => {
  const catalog = projectBindingCatalog([service, secret], []);
  const manifest = createPlatformDeploymentManifest({ ...base, projectBindings: catalog });
  expect(parsePlatformDeploymentManifest(structuredClone(manifest)).projectBindings).toEqual(
    catalog,
  );
  const { api, dispatch } = workerConfigs({ deployment: manifest });
  expect(api.services).toContainEqual(expect.objectContaining({ service: service.service }));
  expect(api.secrets_store_secrets).toEqual([
    expect.objectContaining({ store_id: secret.storeId, secret_name: secret.secretName }),
  ]);
  expect(JSON.stringify(dispatch)).not.toContain(service.service);
  expect(projectBindingCatalog([secret, service], catalog)).toEqual([catalog[1], catalog[0]]);
  expect(projectBindingCatalog([{ ...service, service: 'other' }], catalog)[0].id).not.toBe(
    catalog[0].id,
  );
  expect(projectBindingCatalog([service], [])[0].id).not.toBe(catalog[0].id);
  expect(() => parsePlatformDeploymentManifest({ ...manifest, schemaVersion: 16 })).toThrow();
});
it('keeps platform Workers and unrecognized options out of the catalog', () => {
  const projectBindings = projectBindingCatalog([{ ...service, service: 'void-example-api' }], []);
  expect(() => createPlatformDeploymentManifest({ ...base, projectBindings })).toThrow(
    /platform Worker/,
  );
  for (const input of [
    [service, service],
    [{ ...service, id: 'override' }],
    [{ ...secret, value: 'example' }],
    [{ ...service, service: 'https://example.com' }],
    [{ ...secret, storeId: '' }],
  ]) {
    expect(() => projectBindingCatalog(input, [])).toThrow();
  }
});
