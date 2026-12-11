import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vite-plus/test';
import { uploadPool } from '../../src/concurrency.ts';

describe('uploadPool', () => {
  it('passes each item its index and runs at most `concurrency` at once', async () => {
    const seen: Array<[string, number]> = [];
    let inFlight = 0;
    let peak = 0;
    await uploadPool(['a', 'b', 'c', 'd', 'e'], 2, async (item, index) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await sleep(1);
      seen.push([item, index]);
      inFlight--;
    });
    expect(peak).toBe(2);
    expect([...seen].sort((left, right) => left[1] - right[1])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
      ['d', 3],
      ['e', 4],
    ]);
  });

  it('starts no item after one fails', async () => {
    const started: Array<number> = [];
    await expect(
      uploadPool([0, 1, 2, 3, 4, 5, 6, 7], 2, async (item) => {
        started.push(item);
        await sleep(1);
        if (item === 1) {
          throw new Error('item 1 failed');
        }
      }),
    ).rejects.toThrow('item 1 failed');
    await sleep(10);
    expect(started.length).toBeLessThanOrEqual(3);
  });

  it('starts no item once the signal aborts', async () => {
    const controller = new AbortController();
    const started: Array<number> = [];
    const pool = uploadPool(
      [0, 1, 2, 3, 4, 5],
      2,
      async (item) => {
        started.push(item);
        if (item === 1) {
          controller.abort(new Error('caller gave up'));
        }
        await sleep(1);
      },
      controller.signal,
    );
    await expect(pool).rejects.toThrow('caller gave up');
    expect(started).toEqual([0, 1]);
    await expect(uploadPool([0], 1, async () => {}, controller.signal)).rejects.toThrow(
      'caller gave up',
    );
  });
});
