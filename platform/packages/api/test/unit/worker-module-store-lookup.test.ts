import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vite-plus/test';
import { findStoredWorkerModules, workerModuleKey } from '../../src/worker-modules.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Lists sorted keys the way R2 does, returning at most `pageSize` per call. */
function fakeBucket(keys: ReadonlyArray<string>, pageSize: number) {
  const sorted = [...keys].sort();
  let calls = 0;
  const bucket = {
    get calls() {
      return calls;
    },
    async list(options: R2ListOptions = {}): Promise<R2Objects> {
      calls++;
      const after = options.cursor ?? options.startAfter ?? '';
      const matching = sorted.filter((key) => key.startsWith(options.prefix ?? '') && key > after);
      const page = matching.slice(0, Math.min(pageSize, options.limit ?? 1000));
      const truncated = matching.length > page.length;
      return {
        objects: page.map((key) => ({ key, size: 1, etag: 'e', uploaded: new Date(0) })),
        truncated,
        ...(truncated ? { cursor: page.at(-1)! } : {}),
        delimitedPrefixes: [],
      } as unknown as R2Objects;
    },
  };
  return bucket;
}

describe('findStoredWorkerModules', () => {
  it('finds the requested hashes and ignores the rest of the store', async () => {
    const stored = Array.from({ length: 3000 }, (_, index) => sha256(`stored ${index}`));
    const neighbour = workerModuleKey('proj_b', stored[0]);
    const bucket = fakeBucket(
      [...stored.map((hash) => workerModuleKey('proj_a', hash)), neighbour],
      1000,
    );
    const wanted = [stored[5], stored[2999], sha256('missing')];
    const found = await findStoredWorkerModules(bucket, 'proj_a', wanted, 'test');
    expect([...found.keys()].sort()).toEqual([stored[5], stored[2999]].sort());
    // At most one call per hash, not one per page of the store.
    expect(bucket.calls).toBeLessThanOrEqual(wanted.length);
  });

  it('follows the cursor when R2 cuts a page short before the next hash', async () => {
    // Hashes that share all but their last character sort just before the one asked for.
    const target = `${'a'.repeat(63)}f`;
    const before = Array.from({ length: 5 }, (_, index) => `${'a'.repeat(63)}${index}`);
    const keys = [...before, target].map((hash) => workerModuleKey('proj_a', hash));
    const found = await findStoredWorkerModules(fakeBucket(keys, 1), 'proj_a', [target], 'test');
    expect([...found.keys()]).toEqual([target]);
  });
});
