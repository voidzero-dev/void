import { describe, expect, it, vi } from 'vite-plus/test';
import {
  APPROVED_ASSETS_OUT_OF_TIME,
  verifyApprovedAssets,
} from '../../src/deploy/approved-assets.ts';

describe('verifyApprovedAssets', () => {
  it('stops at the run deadline when an asset read never answers', async () => {
    const get = vi.fn(() => new Promise<R2ObjectBody | null>(() => {}));
    await expect(
      verifyApprovedAssets({
        bucket: { get } as unknown as R2Bucket,
        projectId: 'project',
        manifest: {
          '/a.html': { hash: 'a'.repeat(32), size: 1 },
          '/b.html': { hash: 'b'.repeat(32), size: 1 },
        },
        declaredSizeByHash: new Map([
          ['a'.repeat(32), 1],
          ['b'.repeat(32), 1],
        ]),
        deadline: Date.now() + 20,
      }),
    ).rejects.toThrow(APPROVED_ASSETS_OUT_OF_TIME);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
