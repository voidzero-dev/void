import { describe, expect, it } from 'vite-plus/test';
import { uploadPool } from '../../src/concurrency.ts';

/** A call the test settles by hand, so nothing waits on a timer. */
function calls() {
  const pending = new Map<number, { resolve(): void; reject(error: unknown): void }>();
  const started: Array<number> = [];
  return {
    started,
    run(index: number) {
      started.push(index);
      return new Promise<void>((resolve, reject) => {
        pending.set(index, { resolve, reject });
      });
    },
    resolve(index: number) {
      pending.get(index)!.resolve();
    },
    reject(index: number, error: unknown) {
      pending.get(index)!.reject(error);
    },
  };
}

/** Lets every queued promise reaction run. */
async function flush() {
  for (let turn = 0; turn < 10; turn++) {
    await Promise.resolve();
  }
}

/** Whether `promise` has settled, and how. */
function track(promise: Promise<void>) {
  const state: { settled: false | 'resolved' | 'rejected'; error?: unknown } = { settled: false };
  promise.then(
    () => {
      state.settled = 'resolved';
    },
    (error: unknown) => {
      state.settled = 'rejected';
      state.error = error;
    },
  );
  return state;
}

describe('uploadPool', () => {
  it('passes each item its index and runs at most `concurrency` at once', async () => {
    const work = calls();
    const seen: Array<[string, number]> = [];
    const pool = track(
      uploadPool(['a', 'b', 'c', 'd', 'e'], 2, async (item, index) => {
        await work.run(index);
        seen.push([item, index]);
      }),
    );
    await flush();
    expect(work.started).toEqual([0, 1]);
    work.resolve(1);
    await flush();
    expect(work.started).toEqual([0, 1, 2]);
    work.resolve(0);
    work.resolve(2);
    await flush();
    expect(work.started).toEqual([0, 1, 2, 3, 4]);
    work.resolve(4);
    work.resolve(3);
    await flush();
    expect(pool.settled).toBe('resolved');
    expect(seen).toEqual([
      ['b', 1],
      ['a', 0],
      ['c', 2],
      ['e', 4],
      ['d', 3],
    ]);
  });

  it('starts no item after one fails, and rejects once the calls in flight settle', async () => {
    const work = calls();
    const pool = track(uploadPool([0, 1, 2, 3], 2, (item) => work.run(item)));
    await flush();
    work.reject(0, new Error('item 0 failed'));
    await flush();
    // Item 1 still runs, so the caller must not move on yet.
    expect(pool.settled).toBe(false);
    expect(work.started).toEqual([0, 1]);
    work.resolve(1);
    await flush();
    expect(pool.settled).toBe('rejected');
    expect(pool.error).toEqual(new Error('item 0 failed'));
    expect(work.started).toEqual([0, 1]);
  });

  it('rejects with the first failure when calls in flight fail too', async () => {
    const work = calls();
    const pool = track(uploadPool([0, 1, 2], 2, (item) => work.run(item)));
    await flush();
    work.reject(1, new Error('item 1 failed'));
    await flush();
    work.reject(0, new Error('item 0 failed'));
    await flush();
    expect(pool.settled).toBe('rejected');
    expect(pool.error).toEqual(new Error('item 1 failed'));
    expect(work.started).toEqual([0, 1]);
  });

  it('starts no item once the signal aborts, and rejects once the calls in flight settle', async () => {
    const controller = new AbortController();
    const work = calls();
    const pool = track(uploadPool([0, 1, 2, 3], 2, (item) => work.run(item), controller.signal));
    await flush();
    controller.abort(new Error('caller gave up'));
    work.resolve(0);
    await flush();
    expect(pool.settled).toBe(false);
    expect(work.started).toEqual([0, 1]);
    work.resolve(1);
    await flush();
    expect(pool.settled).toBe('rejected');
    expect(pool.error).toEqual(new Error('caller gave up'));
    expect(work.started).toEqual([0, 1]);
  });

  it('aborts the signal of the calls in flight with the first failure', async () => {
    const signals: Array<AbortSignal> = [];
    const failure = new Error('item 0 failed');
    const pool = track(
      uploadPool([0, 1, 2], 2, (item, _index, signal) => {
        signals.push(signal);
        if (item === 0) {
          return Promise.reject(failure);
        }
        // Honours its signal, as a read given it does.
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }),
    );
    await flush();
    expect(signals).toHaveLength(2);
    expect(signals[1].aborted).toBe(true);
    expect(signals[1].reason).toBe(failure);
    expect(pool.settled).toBe('rejected');
    expect(pool.error).toBe(failure);
  });

  it("aborts the signal of the calls in flight with the caller's reason", async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal> = [];
    const pool = track(
      uploadPool(
        [0, 1, 2],
        2,
        (_item, _index, signal) => {
          signals.push(signal);
          return new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
        controller.signal,
      ),
    );
    await flush();
    const reason = new Error('caller gave up');
    controller.abort(reason);
    await flush();
    expect(signals.map((signal): unknown => signal.reason)).toEqual([reason, reason]);
    expect(pool.settled).toBe('rejected');
    expect(pool.error).toBe(reason);
  });

  it('starts nothing when the signal has already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('caller gave up'));
    const work = calls();
    await expect(uploadPool([0], 1, (item) => work.run(item), controller.signal)).rejects.toEqual(
      new Error('caller gave up'),
    );
    expect(work.started).toEqual([]);
    await expect(uploadPool([], 1, (item) => work.run(item), controller.signal)).rejects.toEqual(
      new Error('caller gave up'),
    );
  });

  it('resolves at once for no items', async () => {
    await expect(uploadPool([], 4, () => Promise.reject(new Error('unused')))).resolves.toBe(
      undefined,
    );
  });
});
