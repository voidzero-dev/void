import { describe, expect, it, vi } from 'vite-plus/test';
import {
  BodyTooLarge,
  deadline,
  hmacKey,
  isolateCache,
  mapPool,
  readBytes,
  readJson,
  readTextPrefix,
  retry,
  sleep,
  within,
} from '../../src/async.ts';

/** A signal that counts its abort listeners, to show none are left behind. */
function countingSignal(controller = new AbortController()) {
  const signal = controller.signal;
  let listeners = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
    listeners++;
    add(...args);
  };
  signal.removeEventListener = (...args: Parameters<AbortSignal['removeEventListener']>) => {
    listeners--;
    remove(...args);
  };
  return { controller, signal, listeners: () => listeners };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stream(chunks: Array<Uint8Array>, onCancel?: (reason: unknown) => void) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel: onCancel,
  });
}

describe('deadline', () => {
  it('aborts with the given reason once time runs out', async () => {
    const signal = deadline(5, { reason: () => new Error('too slow') });
    await expect(within(signal, () => new Promise(() => {}))).rejects.toThrow('too slow');
  });

  it('aborts with a TimeoutError by default', async () => {
    const signal = deadline(1);
    await sleep(10);
    expect(signal.reason).toMatchObject({ name: 'TimeoutError' });
  });

  it('runs on setTimeout, so fake timers drive it, and clears its timer when the parent aborts', () => {
    vi.useFakeTimers();
    try {
      const signal = deadline(1000);
      vi.advanceTimersByTime(999);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal.reason).toMatchObject({ name: 'TimeoutError' });

      const parent = new AbortController();
      deadline(60_000, { parent: parent.signal });
      expect(vi.getTimerCount()).toBe(1);
      parent.abort(new Error('done'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows its parent', () => {
    const parent = new AbortController();
    const signal = deadline(60_000, { parent: parent.signal });
    parent.abort(new Error('cancelled'));
    expect(signal.reason).toEqual(new Error('cancelled'));
  });

  it('clears its timer and parent listener once disposed, without aborting', () => {
    vi.useFakeTimers();
    try {
      const parent = countingSignal();
      {
        using signal = deadline(60_000, { parent: parent.signal });
        expect(vi.getTimerCount()).toBe(1);
        expect(parent.listeners()).toBe(1);
        expect(signal.aborted).toBe(false);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(parent.listeners()).toBe(0);
      using unlimited = deadline(Number.POSITIVE_INFINITY, { parent: parent.signal });
      unlimited[Symbol.dispose]();
      expect(parent.listeners()).toBe(0);
      expect(unlimited.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never times out for a non-finite limit, and has timed out for zero', () => {
    expect(deadline(Number.POSITIVE_INFINITY).aborted).toBe(false);
    expect(deadline(Number.NaN).aborted).toBe(false);
    expect(deadline(0, { reason: () => new Error('none left') }).reason).toEqual(
      new Error('none left'),
    );
  });
});

describe('within', () => {
  it('rejects with the signal reason even when the work ignores the signal', async () => {
    const controller = new AbortController();
    const late = deferred<string>();
    const result = within(controller.signal, () => late.promise);
    controller.abort(new Error('stopped'));
    await expect(result).rejects.toThrow('stopped');
    // A late failure from the ignored work is observed, not unhandled.
    late.reject(new Error('late'));
  });

  it('passes the signal to the work so it can cancel', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const result = within(controller.signal, async (signal) => {
      seen = signal;
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve);
      });
    });
    controller.abort(new Error('stopped'));
    await expect(result).rejects.toThrow('stopped');
    expect(seen?.aborted).toBe(true);
  });

  it('removes its listener once the work settles', async () => {
    const { signal, listeners } = countingSignal();
    await within(signal, async () => 1);
    await expect(within(signal, () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    await expect(
      within(signal, () => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(listeners()).toBe(0);
  });

  it('clears the deadline it is given once the work settles', async () => {
    vi.useFakeTimers();
    try {
      const parent = countingSignal();
      for (let call = 0; call < 50; call++) {
        await within({ ms: 60_000, parent: parent.signal }, async () => call);
      }
      await expect(
        within({ ms: 60_000, parent: parent.signal }, () => Promise.reject(new Error('no'))),
      ).rejects.toThrow('no');
      expect(parent.listeners()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects with the reason of a deadline it is given', async () => {
    await expect(
      within({ ms: 5, reason: () => new Error('too slow') }, () => new Promise(() => {})),
    ).rejects.toThrow('too slow');
  });

  it('does not start work on an aborted signal', async () => {
    const work = vi.fn(async () => 1);
    await expect(within(AbortSignal.abort(new Error('gone')), work)).rejects.toThrow('gone');
    expect(work).not.toHaveBeenCalled();
  });
});

describe('sleep', () => {
  it('clears its timer when aborted', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const slept = sleep(60_000, controller.signal);
      expect(vi.getTimerCount()).toBe(1);
      controller.abort(new Error('woken'));
      await expect(slept).rejects.toThrow('woken');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mapPool', () => {
  it('returns results in item order with bounded concurrency', async () => {
    let running = 0;
    let peak = 0;
    const results = await mapPool(
      [30, 10, 20, 5, 1],
      async (ms, index) => {
        running++;
        peak = Math.max(peak, running);
        await sleep(ms);
        running--;
        return index * 2;
      },
      { concurrency: 2 },
    );
    expect(results).toEqual([0, 2, 4, 6, 8]);
    expect(peak).toBe(2);
  });

  it('settles every started call before rejecting with the first failure', async () => {
    const settled: Array<number> = [];
    const started: Array<number> = [];
    const pool = mapPool(
      [0, 1, 2, 3, 4, 5],
      async (item, _index, signal) => {
        started.push(item);
        if (item === 1) {
          throw new Error('first');
        }
        // A sibling that ignores its signal still finishes before the pool rejects.
        await sleep(item === 0 ? 20 : 1);
        settled.push(item);
        if (item === 0) {
          expect(signal.aborted).toBe(true);
          throw new Error('second');
        }
      },
      { concurrency: 2 },
    );
    await expect(pool).rejects.toThrow('first');
    expect(settled).toEqual([0]);
    expect(started).toEqual([0, 1]);
  });

  it('rejects with the caller signal reason and starts nothing more', async () => {
    const controller = new AbortController();
    const started: Array<number> = [];
    const pool = mapPool(
      [1, 2, 3, 4],
      async (item, _index, signal) => {
        started.push(item);
        await sleep(50, signal);
      },
      { concurrency: 1, signal: controller.signal },
    );
    controller.abort(new Error('cancelled'));
    await expect(pool).rejects.toThrow('cancelled');
    expect(started).toEqual([1]);
  });

  it('keeps running weight within its budget, letting an oversized item run alone', async () => {
    let held = 0;
    let peak = 0;
    const sizes = [6, 6, 20, 3, 3, 3];
    await mapPool(
      sizes,
      async (size) => {
        held += size;
        peak = Math.max(peak, held);
        if (size === 20) {
          expect(held).toBe(20);
        }
        await sleep(2);
        held -= size;
      },
      { concurrency: 4, weight: { of: (size) => size, max: 10 } },
    );
    expect(peak).toBe(20);
  });

  it('accepts any iterable and an empty one', async () => {
    expect(
      await mapPool(new Set(['a', 'b']), async (x) => x.toUpperCase(), { concurrency: 4 }),
    ).toEqual(['A', 'B']);
    expect(await mapPool([], async () => 1, { concurrency: 4 })).toEqual([]);
  });
});

describe('retry', () => {
  it('retries allowed failures with the given delays', async () => {
    vi.useFakeTimers();
    try {
      const attempts: Array<number> = [];
      const result = retry(
        async (attempt) => {
          attempts.push(attempt);
          if (attempt < 2) {
            throw new Error('busy');
          }
          return 'ok';
        },
        { delays: [100, 200], retryOn: () => true },
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toEqual([0, 1]);
      await vi.advanceTimersByTimeAsync(200);
      await expect(result).resolves.toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects at once for a failure it may not retry, and with the last one when out of delays', async () => {
    const fatal = vi.fn(async () => {
      throw new Error('fatal');
    });
    await expect(retry(fatal, { delays: [1, 1], retryOn: () => false })).rejects.toThrow('fatal');
    expect(fatal).toHaveBeenCalledTimes(1);

    let count = 0;
    await expect(
      retry(
        async () => {
          throw new Error(`attempt ${count++}`);
        },
        { delays: [1, 1], retryOn: () => true },
      ),
    ).rejects.toThrow('attempt 2');
  });

  it('stops waiting with the signal reason and leaves no timer', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const result = retry(
        async () => {
          throw new Error('busy');
        },
        { delays: [60_000], retryOn: () => true, signal: controller.signal },
      );
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(new Error('cancelled'));
      await expect(result).rejects.toThrow('cancelled');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('readBytes', () => {
  it('reads a body to its end', async () => {
    const bytes = await readBytes(stream([new Uint8Array([1, 2]), new Uint8Array([3])]), {
      limit: 3,
    });
    expect([...bytes]).toEqual([1, 2, 3]);
    expect(await readBytes(null, { limit: 1 })).toEqual(new Uint8Array(0));
  });

  it('cancels the stream on overflow', async () => {
    const cancelled = vi.fn();
    const chunks = [new Uint8Array(4), new Uint8Array(4), new Uint8Array(4)];
    const error = await readBytes(stream(chunks, cancelled), { limit: 6 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BodyTooLarge);
    expect(error).toMatchObject({ status: 413, limit: 6 });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('rejects a declared length over the limit without reading', async () => {
    const cancelled = vi.fn();
    const response = new Response(stream([new Uint8Array(10)], cancelled), {
      headers: { 'content-length': '10' },
    });
    await expect(readBytes(response, { limit: 5 })).rejects.toBeInstanceOf(BodyTooLarge);
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
  });

  it('cancels a stalled read when the signal aborts', async () => {
    const cancelled = vi.fn();
    const stalled = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel: cancelled,
    });
    const controller = new AbortController();
    const read = readBytes(stalled, { limit: 10, signal: controller.signal });
    controller.abort(new Error('timed out'));
    await expect(read).rejects.toThrow('timed out');
    expect(cancelled).toHaveBeenCalledWith(new Error('timed out'));
  });

  it('cancels a stream that sends nothing for the idle time', async () => {
    vi.useFakeTimers();
    try {
      const cancelled = vi.fn();
      const slow = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < 3; i++) {
            await sleep(80);
            controller.enqueue(new Uint8Array(1));
          }
        },
        cancel: cancelled,
      });
      const started = Date.now();
      const error = readBytes(slow, {
        limit: 10,
        idle: { ms: 100, reason: () => new Error('stalled') },
      }).catch((reason: unknown) => ({ reason, ms: Date.now() - started }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(await error).toEqual({ reason: new Error('stalled'), ms: 340 });
      expect(cancelled).toHaveBeenCalledWith(new Error('stalled'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a body of known size into one buffer, copying each chunk as it arrives', async () => {
    // One buffer refilled for every chunk: a reader that kept chunks would see the last one repeated.
    const chunk = new Uint8Array(4);
    let index = 0;
    const refilled = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (index === 3) {
            controller.close();
            return;
          }
          controller.enqueue(chunk.fill(++index));
        },
      },
      { highWaterMark: 0 },
    );
    expect([...(await readBytes(refilled, { size: 12 }))]).toEqual([
      1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3,
    ]);
  });

  it('returns a short body of known size and rejects one past it', async () => {
    expect([...(await readBytes(stream([new Uint8Array([1, 2])]), { size: 4 }))]).toEqual([1, 2]);
    const cancelled = vi.fn();
    const error = await readBytes(stream([new Uint8Array(3), new Uint8Array(3)], cancelled), {
      size: 4,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 413, limit: 4 });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('parses JSON', async () => {
    expect(
      await readJson(
        new Request('https://x', { method: 'POST', body: '{"a":1}' }),
        { limit: 64 },
        (value) => value,
      ),
    ).toEqual({
      a: 1,
    });
  });
});

describe('readTextPrefix', () => {
  const encoder = new TextEncoder();

  it('keeps the start of a longer body and cancels the rest', async () => {
    const cancelled = vi.fn();
    const chunks = [encoder.encode('hello '), encoder.encode('world'), encoder.encode('!')];
    expect(await readTextPrefix(stream(chunks, cancelled), { limit: 8 })).toBe('hello wo');
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('answers once the limit arrives, without waiting for the end', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('abcd'));
      },
    });
    expect(await readTextPrefix(stalled, { limit: 4 })).toBe('abcd');
  });

  it('ignores a declared length past the limit', async () => {
    const response = new Response('a long error page', { headers: { 'content-length': '17' } });
    expect(await readTextPrefix(response, { limit: 6 })).toBe('a long');
  });

  it('keeps what arrived before an abort or a failed read', async () => {
    const controller = new AbortController();
    let pulls = 0;
    const stalls = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          if (pulls++ === 0) {
            stream.enqueue(encoder.encode('partial'));
            return;
          }
          controller.abort(new Error('timed out'));
          return new Promise(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    expect(await readTextPrefix(stalls, { limit: 64, signal: controller.signal })).toBe('partial');
    let reads = 0;
    const fails = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          if (reads++ === 0) {
            stream.enqueue(encoder.encode('before'));
          } else {
            stream.error(new Error('transport failed'));
          }
        },
      },
      { highWaterMark: 0 },
    );
    expect(await readTextPrefix(fails, { limit: 64 })).toBe('before');
    expect(await readTextPrefix(null, { limit: 64 })).toBe('');
  });
});

describe('isolateCache', () => {
  it('caches settled values and never a failure', async () => {
    const cache = isolateCache<string, number>({ max: 2 });
    const load = vi.fn(async () => 1);
    expect(await cache.get('a', load)).toBe(1);
    expect(await cache.get('a', load)).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);

    const failing = vi.fn(async () => {
      throw new Error('down');
    });
    await expect(cache.get('b', failing)).rejects.toThrow('down');
    await expect(cache.get('b', failing)).rejects.toThrow('down');
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('does not cache a load that was running when the key was deleted', async () => {
    const cache = isolateCache<string, string>({ max: 2 });
    const before = deferred<string>();
    const running = cache.get('k', () => before.promise);
    cache.delete('k');
    before.resolve('old');
    expect(await running).toBe('old');
    const after = vi.fn(async () => 'new');
    expect(await cache.get('k', after)).toBe('new');
    expect(await cache.get('k', after)).toBe('new');
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('never shares a pending load between callers', async () => {
    const cache = isolateCache<string, number>({ max: 2 });
    const first = deferred<number>();
    const second = deferred<number>();
    const loads = [first, second];
    const load = vi.fn(() => loads.shift()!.promise);
    const a = cache.get('k', load);
    const b = cache.get('k', load);
    // Each request loads on its own, so neither waits on a promise the other created.
    expect(load).toHaveBeenCalledTimes(2);
    second.resolve(2);
    expect(await b).toBe(2);
    first.resolve(1);
    expect(await a).toBe(1);
  });

  it('evicts the least recently used entry and expires entries after their TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const cache = isolateCache<string, string>({ max: 2, ttlMs: 1000 });
      await cache.get('a', async () => 'a1');
      await cache.get('b', async () => 'b1');
      await cache.get('a', async () => 'unused');
      await cache.get('c', async () => 'c1');
      expect(await cache.get('b', async () => 'b2')).toBe('b2');
      expect(await cache.get('c', async () => 'unused')).toBe('c1');
      now.mockReturnValue(1000);
      expect(await cache.get('c', async () => 'c2')).toBe('c2');
      cache.delete('c');
      expect(await cache.get('c', async () => 'c3')).toBe('c3');
    } finally {
      now.mockRestore();
    }
  });
});

describe('isolateCache weight', () => {
  it('keeps total weight within its budget and never keeps a value heavier than it', async () => {
    const cache = isolateCache<string, number>({
      max: 10,
      weight: { of: (size) => size, max: 10 },
    });
    const load = vi.fn(async (size: number) => size);
    await cache.get('a', () => load(6));
    await cache.get('b', () => load(3));
    // c pushes the total to 13, so a, the least recently used, goes.
    await cache.get('c', () => load(4));
    await cache.get('b', () => load(3));
    await cache.get('c', () => load(4));
    expect(load).toHaveBeenCalledTimes(3);
    await cache.get('a', () => load(6));
    expect(load).toHaveBeenCalledTimes(4);

    expect(await cache.get('huge', () => load(11))).toBe(11);
    expect(await cache.get('huge', () => load(11))).toBe(11);
    expect(load).toHaveBeenCalledTimes(6);
    await cache.get('missing', async () => Number.POSITIVE_INFINITY);
    expect(await cache.get('missing', async () => 1)).toBe(1);
  });
});

describe('keys and digests', () => {
  it('imports one HMAC key per secret and usage', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    try {
      const a = await hmacKey('secret-for-test', 'sign');
      const b = await hmacKey('secret-for-test', 'sign');
      expect(a).toBe(b);
      expect(importKey).toHaveBeenCalledTimes(1);
      expect((await hmacKey('secret-for-test', 'verify')).usages).toEqual(['verify']);
    } finally {
      importKey.mockRestore();
    }
  });
});
