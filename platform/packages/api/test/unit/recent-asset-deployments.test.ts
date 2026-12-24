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

  it('removes the markers of removed assets with the project', async () => {
    const marker = `revoked-assets/proj-1/${'a'.repeat(32)}`;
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

  it('reads a pending deployment apart from the list until it lapses', () => {
    const record = { deployments: ['dep-1'], pending: 'dep-2', pendingUntil: Date.now() + 1000 };
    expect(readRecentAssetDeployments(JSON.stringify(record))).toEqual(record);
    const lapsed = { ...record, pendingUntil: Date.now() - 1 };
    expect(readRecentAssetDeployments(JSON.stringify(lapsed))).toEqual({ deployments: ['dep-1'] });
  });

  it.each([null, 'not json', '{"deployments":[1]}', '["dep-1"]', '{"pending":"dep-1"}'])(
    'reads %s as an empty list',
    (raw) => {
      expect(readRecentAssetDeployments(raw)).toEqual({ deployments: [] });
    },
  );
});
