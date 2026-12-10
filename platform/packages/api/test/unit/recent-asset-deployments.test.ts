import { describe, expect, it, vi } from 'vite-plus/test';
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

  it('reads a list that is not an array of ids as empty', () => {
    expect(readRecentAssetDeployments(JSON.stringify({ deployments: [1] }))).toEqual([]);
    expect(readRecentAssetDeployments(JSON.stringify(['dep-1']))).toEqual([]);
  });
});
