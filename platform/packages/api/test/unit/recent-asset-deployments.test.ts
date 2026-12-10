import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { deleteProjectAssets, recordRecentAssetDeployment } from '../../src/assets.ts';
import {
  readRecentAssetDeployments,
  recentAssetDeploymentsKey,
  RECENT_ASSET_DEPLOYMENT_LIMIT,
} from '../../src/routing-records.ts';

function createBucket(initial: Record<string, string> = {}) {
  const objects = new Map(Object.entries(initial));
  const bucket = {
    get: vi.fn(async (key: string) => {
      const value = objects.get(key);
      return value === undefined ? null : { text: async () => value };
    }),
    put: vi.fn(async (key: string, value: string) => {
      objects.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      objects.delete(key);
    }),
    list: vi.fn(async () => ({ objects: [], truncated: false })),
  };
  return { objects, bucket, r2: bucket as unknown as R2Bucket };
}

const key = recentAssetDeploymentsKey('proj-1');
const listed = (objects: Map<string, string>) => readRecentAssetDeployments(objects.get(key) ?? '');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('recent asset deployments', () => {
  it('lists the newest deployment first', async () => {
    const { objects, r2 } = createBucket();

    await recordRecentAssetDeployment(r2, 'proj-1', 'dep-1');
    await recordRecentAssetDeployment(r2, 'proj-1', 'dep-2');

    expect(listed(objects)).toEqual(['dep-2', 'dep-1']);
  });

  it('moves a deployment that is recorded again to the front', async () => {
    const { objects, r2 } = createBucket({
      [key]: JSON.stringify({ deployments: ['dep-3', 'dep-2', 'dep-1'] }),
    });

    await recordRecentAssetDeployment(r2, 'proj-1', 'dep-1');

    expect(listed(objects)).toEqual(['dep-1', 'dep-3', 'dep-2']);
  });

  it('keeps only the most recent deployments', async () => {
    const { objects, r2 } = createBucket();

    for (let index = 0; index < RECENT_ASSET_DEPLOYMENT_LIMIT + 2; index++) {
      await recordRecentAssetDeployment(r2, 'proj-1', `dep-${index}`);
    }

    expect(listed(objects)).toHaveLength(RECENT_ASSET_DEPLOYMENT_LIMIT);
    expect(listed(objects)?.[0]).toBe(`dep-${RECENT_ASSET_DEPLOYMENT_LIMIT + 1}`);
  });

  it('starts a new list over an unreadable one', async () => {
    const { objects, r2 } = createBucket({ [key]: 'not json' });

    await recordRecentAssetDeployment(r2, 'proj-1', 'dep-1');

    expect(listed(objects)).toEqual(['dep-1']);
  });

  it('does not fail the deploy when the bucket write fails', async () => {
    const { bucket, r2 } = createBucket();
    bucket.put.mockRejectedValueOnce(new Error('R2 unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(recordRecentAssetDeployment(r2, 'proj-1', 'dep-1')).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledOnce();
  });

  it('is removed with the project assets', async () => {
    const { objects, r2 } = createBucket({ [key]: JSON.stringify({ deployments: ['dep-1'] }) });

    await deleteProjectAssets(r2, 'proj-1');

    expect(objects.has(key)).toBe(false);
  });

  it('reads a list that is not an array of ids as empty', () => {
    expect(readRecentAssetDeployments(JSON.stringify({ deployments: [1] }))).toEqual([]);
    expect(readRecentAssetDeployments(JSON.stringify(['dep-1']))).toEqual([]);
  });
});
