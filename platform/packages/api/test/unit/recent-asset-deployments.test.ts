import { describe, expect, it, vi } from 'vite-plus/test';
import { deleteProjectAssets } from '../../src/assets.ts';
import { withdrawPendingAssets } from '../../src/deploy/recovery.ts';
import {
  readPendingAssetDeployment,
  readRecentAssetDeployments,
  recentAssetDeploymentsKey,
  recentAssetDeploymentsRecord,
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

  it('keeps a pending deployment apart from the list, so other releases can read either', () => {
    const record = recentAssetDeploymentsRecord(['dep-1'], 'dep-2');
    // A router from before pending deployments reads only `deployments`.
    expect(JSON.parse(record)).toMatchObject({ deployments: ['dep-1'] });
    expect(readRecentAssetDeployments(record)).toEqual(['dep-1']);
    expect(readPendingAssetDeployment(record)).toBe('dep-2');
    // An API from before them writes a list without one.
    expect(readPendingAssetDeployment(JSON.stringify({ deployments: ['dep-1'] }))).toBeNull();
    expect(readPendingAssetDeployment('not json')).toBeNull();
  });

  it('withdraws only its own pending deployment', async () => {
    let record = recentAssetDeploymentsRecord(['dep-1'], 'dep-3');
    const env = {
      STATIC_ASSETS_R2: {
        get: async () => ({ text: async () => record }),
        put: async (_key: string, value: string) => {
          record = value;
        },
      } as unknown as R2Bucket,
    };
    await withdrawPendingAssets(env, 'proj-1', 'dep-2');
    expect(readPendingAssetDeployment(record)).toBe('dep-3');
    await withdrawPendingAssets(env, 'proj-1', 'dep-3');
    expect(JSON.parse(record)).toEqual({ deployments: ['dep-1'] });
  });

  it('reads a list that is not an array of ids as empty', () => {
    expect(readRecentAssetDeployments(JSON.stringify({ deployments: [1] }))).toEqual([]);
    expect(readRecentAssetDeployments(JSON.stringify(['dep-1']))).toEqual([]);
  });
});
