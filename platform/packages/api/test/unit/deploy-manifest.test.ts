import { describe, it, expect } from 'vite-plus/test';
import { SUPPORTED_MANIFEST_VERSIONS } from '../../src/types.ts';

describe('DeployManifest contract', () => {
  it('supports version 3', () => {
    expect(SUPPORTED_MANIFEST_VERSIONS).toContain(3);
  });

  it('rejects unknown manifest versions', () => {
    expect(SUPPORTED_MANIFEST_VERSIONS.includes(999)).toBe(false);
  });
});
