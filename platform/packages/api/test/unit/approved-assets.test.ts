import { describe, expect, it, vi } from 'vite-plus/test';
import type { AssetLocation } from '../../src/asset-segments/reader.ts';
import {
  APPROVED_ASSETS_OUT_OF_TIME,
  verifyApprovedAssets,
} from '../../src/deploy/approved-assets.ts';
import { InvocationBudget } from '../../src/invocation-budget.ts';

/** Each asset alone in its own object, as uploads from older CLIs are stored. */
function legacyLocations(...assets: Array<[string, number]>): Map<string, AssetLocation> {
  return new Map(
    assets.map(([hash, size]) => [hash, { key: `assets/project/${hash}`, offset: 0, size }]),
  );
}

describe('verifyApprovedAssets', () => {
  it('stops at the run deadline when an asset read never answers', async () => {
    const get = vi.fn(() => new Promise<R2ObjectBody | null>(() => {}));
    await expect(
      verifyApprovedAssets({
        bucket: { get } as unknown as R2Bucket,
        manifest: {
          '/a.html': { hash: 'a'.repeat(32), size: 1 },
          '/b.html': { hash: 'b'.repeat(32), size: 1 },
        },
        locations: legacyLocations(['a'.repeat(32), 1], ['b'.repeat(32), 1]),
        budget: new InvocationBudget(20),
      }),
    ).rejects.toThrow(APPROVED_ASSETS_OUT_OF_TIME);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reports a missing asset at once, not as out of time, while a sibling read hangs', async () => {
    const get = vi.fn((key: string) =>
      key.endsWith('a'.repeat(32))
        ? Promise.resolve(null)
        : new Promise<R2ObjectBody | null>(() => {}),
    );
    const verified = verifyApprovedAssets({
      bucket: { get } as unknown as R2Bucket,
      manifest: {
        '/a.html': { hash: 'a'.repeat(32), size: 1 },
        '/b.html': { hash: 'b'.repeat(32), size: 1 },
      },
      locations: legacyLocations(['a'.repeat(32), 1], ['b'.repeat(32), 1]),
      // Far enough that only a pool still waiting on the hung read reaches it.
      budget: new InvocationBudget(50),
    });
    await expect(verified).rejects.toEqual(new Error('Approved asset is missing.'));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('cancels an asset body that stalls mid-read at the run deadline', async () => {
    const canceled: Array<unknown> = [];
    const get = vi.fn(async () => ({
      size: 2,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
        pull: () => new Promise<void>(() => {}),
        cancel(reason) {
          canceled.push(reason);
        },
      }),
    }));
    await expect(
      verifyApprovedAssets({
        bucket: { get } as unknown as R2Bucket,
        manifest: { '/a.html': { hash: 'a'.repeat(32), size: 2 } },
        locations: legacyLocations(['a'.repeat(32), 2]),
        budget: new InvocationBudget(20),
      }),
    ).rejects.toThrow(APPROVED_ASSETS_OUT_OF_TIME);
    expect(canceled).toHaveLength(1);
  });
});
