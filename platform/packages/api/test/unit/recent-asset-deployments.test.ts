import { describe, expect, it, vi } from 'vite-plus/test';
import { revokedAssetsPrefix } from '../../src/asset-inventory.ts';
import { deleteProjectAssets } from '../../src/assets.ts';
import {
  readRecentAssetDeployments,
  recentAssetDeploymentsKey,
} from '../../src/routing-records.ts';

describe('recent asset deployments', () => {
  it('is removed with the project assets', async () => {
    const bucket = {
      delete: vi.fn(async () => {}),
      list: async () => ({ objects: [], truncated: false }),
    };

    await deleteProjectAssets(bucket as unknown as R2Bucket, 'proj-1');

    expect(bucket.delete).toHaveBeenCalledWith(recentAssetDeploymentsKey('proj-1'));
  });

  it('removes the markers of removed assets with the project', async () => {
    const marker = `${revokedAssetsPrefix('proj-1')}${'a'.repeat(32)}`;
    const bucket = {
      delete: vi.fn(async () => {}),
      list: async ({ prefix }: R2ListOptions) => ({
        objects: marker.startsWith(prefix!) ? [{ key: marker }] : [],
        truncated: false,
      }),
    };

    await deleteProjectAssets(bucket as unknown as R2Bucket, 'proj-1');

    expect(bucket.delete).toHaveBeenCalledWith([marker]);
  });

  it('reads a list that is not an array of ids as empty', () => {
    expect(readRecentAssetDeployments(JSON.stringify({ deployments: [1] }))).toEqual([]);
    expect(readRecentAssetDeployments(JSON.stringify(['dep-1']))).toEqual([]);
  });
});
