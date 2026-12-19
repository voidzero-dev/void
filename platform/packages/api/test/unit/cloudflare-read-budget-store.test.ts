import { describe, expect, it } from 'vite-plus/test';
import {
  BUDGET_STATE_KEY,
  CACHE_INDEX_KEY,
  REFRESH_LEASE_MS,
  REFRESH_LEASES_KEY,
  REFRESH_RETRY_SECONDS,
  beginRead,
  clampRetryAfter,
  recordRateLimit,
  storeCache,
  storedSize,
} from '../../src/cloudflare-read-budget-store.ts';
import type { ReadBudgetStorage, ReadKind } from '../../src/cloudflare-read-budget-store.ts';

// A multiple of 10 s, so slot edges are easy to reason about.
const T0 = 1_800_000_000_000;

function memoryStorage(): ReadBudgetStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (key, value) => {
      data.set(key, structuredClone(value));
    },
    delete: async (key) => data.delete(key),
  };
}

describe('sliding window', () => {
  it('grants up to 300 units and refuses the next one', async () => {
    const storage = memoryStorage();
    for (let index = 0; index < 50; index++) {
      expect(await beginRead(storage, { units: 6, kind: 'rest' }, T0)).toEqual({
        status: 'granted',
      });
    }
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0)).toMatchObject({
      status: 'refused',
      blocked: false,
      retryAfterSeconds: 310,
    });
  });

  it('keeps a burst counted at 299 s and frees it at 311 s', async () => {
    const storage = memoryStorage();
    expect(await beginRead(storage, { units: 300, kind: 'rest' }, T0)).toEqual({
      status: 'granted',
    });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0 + 299_000)).toMatchObject({
      status: 'refused',
      retryAfterSeconds: 11,
    });
    expect(await beginRead(storage, { units: 300, kind: 'rest' }, T0 + 311_000)).toEqual({
      status: 'granted',
    });
  });

  it('says when enough old units expire', async () => {
    const storage = memoryStorage();
    await beginRead(storage, { units: 100, kind: 'rest' }, T0);
    await beginRead(storage, { units: 200, kind: 'rest' }, T0 + 60_000);
    // 50 more need the first slot to expire: at T0 + 310 s.
    expect(await beginRead(storage, { units: 50, kind: 'rest' }, T0 + 100_000)).toMatchObject({
      status: 'refused',
      retryAfterSeconds: 210,
    });
    // 150 more also need the second slot: at T0 + 370 s.
    expect(await beginRead(storage, { units: 150, kind: 'rest' }, T0 + 100_000)).toMatchObject({
      retryAfterSeconds: 270,
    });
  });

  it('holds the GraphQL sub-cap inside the total', async () => {
    const storage = memoryStorage();
    expect(await beginRead(storage, { units: 30, kind: 'graphql' }, T0)).toEqual({
      status: 'granted',
    });
    expect(await beginRead(storage, { units: 1, kind: 'graphql' }, T0 + 1000)).toMatchObject({
      status: 'refused',
      retryAfterSeconds: 309,
    });
    // REST still has 270 units left.
    expect(await beginRead(storage, { units: 270, kind: 'rest' }, T0 + 1000)).toEqual({
      status: 'granted',
    });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0 + 1000)).toMatchObject({
      status: 'refused',
    });
  });

  it('rejects a malformed request', async () => {
    const storage = memoryStorage();
    await expect(beginRead(storage, { units: 0, kind: 'rest' }, T0)).rejects.toThrow(TypeError);
    await expect(beginRead(storage, { units: 1.5, kind: 'rest' }, T0)).rejects.toThrow(TypeError);
    await expect(beginRead(storage, { units: 1, kind: 'other' as 'rest' }, T0)).rejects.toThrow(
      TypeError,
    );
  });
});

describe('Cloudflare 429 block', () => {
  it('defaults to 300 s and clamps to 1..600 s', async () => {
    expect(clampRetryAfter(undefined)).toBe(300);
    expect(clampRetryAfter(Number.NaN)).toBe(300);
    expect(clampRetryAfter(0)).toBe(1);
    expect(clampRetryAfter(9999)).toBe(600);
    expect(clampRetryAfter(12.2)).toBe(13);

    const storage = memoryStorage();
    expect(await recordRateLimit(storage, undefined, undefined, T0)).toEqual({
      retryAfterSeconds: 300,
    });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0 + 299_000)).toMatchObject({
      status: 'refused',
      blocked: true,
      retryAfterSeconds: 1,
    });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0 + 300_000)).toEqual({
      status: 'granted',
    });
  });

  it('never shortens a longer block', async () => {
    const storage = memoryStorage();
    await recordRateLimit(storage, 600, undefined, T0);
    expect(await recordRateLimit(storage, 10, undefined, T0)).toEqual({ retryAfterSeconds: 600 });
  });

  it('blocks only GraphQL reads after a GraphQL budget error', async () => {
    const storage = memoryStorage();
    expect(await recordRateLimit(storage, undefined, undefined, T0, 'graphql')).toEqual({
      retryAfterSeconds: 300,
    });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0 + 1000)).toEqual({
      status: 'granted',
    });
    expect(await beginRead(storage, { units: 1, kind: 'graphql' }, T0 + 1000)).toEqual({
      status: 'refused',
      blocked: true,
      blockScope: 'graphql',
      retryAfterSeconds: 299,
    });
    expect(await beginRead(storage, { units: 1, kind: 'graphql' }, T0 + 300_000)).toEqual({
      status: 'granted',
    });
  });

  it('keeps a full block over a shorter GraphQL block, and the longer wait for GraphQL', async () => {
    const storage = memoryStorage();
    await recordRateLimit(storage, 60, undefined, T0);
    expect(await recordRateLimit(storage, 120, undefined, T0, 'graphql')).toEqual({
      retryAfterSeconds: 120,
    });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0)).toMatchObject({
      status: 'refused',
      blockScope: 'all',
      retryAfterSeconds: 60,
    });
    expect(await beginRead(storage, { units: 1, kind: 'graphql' }, T0)).toMatchObject({
      status: 'refused',
      blockScope: 'graphql',
      retryAfterSeconds: 120,
    });
    // A full block stops GraphQL too.
    const other = memoryStorage();
    await recordRateLimit(other, 60, undefined, T0);
    expect(await beginRead(other, { units: 1, kind: 'graphql' }, T0)).toMatchObject({
      status: 'refused',
      blockScope: 'all',
    });
  });

  it('reads window state stored before GraphQL-only blocks', async () => {
    const storage = memoryStorage();
    storage.data.set(BUDGET_STATE_KEY, { slots: [[T0, 10, 0]], blockedUntil: 0 });
    expect(await beginRead(storage, { units: 1, kind: 'graphql' }, T0)).toEqual({
      status: 'granted',
    });
    expect(storage.data.get(BUDGET_STATE_KEY)).toEqual({
      slots: [[T0, 11, 1]],
      blockedUntil: 0,
      graphqlBlockedUntil: 0,
    });
  });

  it('returns the stale copy with the block', async () => {
    const storage = memoryStorage();
    await storeCache(storage, 'key', '{"n":1}', T0);
    expect(await recordRateLimit(storage, 60, 'key', T0 + 120_000)).toEqual({
      retryAfterSeconds: 60,
      stale: { body: '{"n":1}', cachedAt: T0 },
    });
  });
});

describe('analytics cache', () => {
  it('is fresh for 60 s and costs no units', async () => {
    const storage = memoryStorage();
    await storeCache(storage, 'key', '{"n":1}', T0);
    expect(
      await beginRead(storage, { units: 6, kind: 'rest', cacheKey: 'key' }, T0 + 59_999),
    ).toEqual({ status: 'fresh', copy: { body: '{"n":1}', cachedAt: T0 } });
    expect(storage.data.has(BUDGET_STATE_KEY)).toBe(false);
    expect(
      await beginRead(storage, { units: 6, kind: 'rest', cacheKey: 'key' }, T0 + 60_000),
    ).toEqual({ status: 'granted' });
  });

  it('comes back as stale on a refusal until 24 h', async () => {
    const storage = memoryStorage();
    await storeCache(storage, 'key', '{"n":1}', T0);
    await recordRateLimit(storage, 600, undefined, T0 + 61_000);
    expect(
      await beginRead(storage, { units: 6, kind: 'rest', cacheKey: 'key' }, T0 + 61_000),
    ).toMatchObject({ status: 'refused', stale: { body: '{"n":1}', cachedAt: T0 } });

    const day = 24 * 60 * 60 * 1000;
    await recordRateLimit(storage, 600, undefined, T0 + day);
    const expired = await beginRead(storage, { units: 6, kind: 'rest', cacheKey: 'key' }, T0 + day);
    expect(expired).toMatchObject({ status: 'refused' });
    expect(expired).not.toHaveProperty('stale');
  });

  it('serves only stale copies for a staleOnly read and takes no units', async () => {
    const storage = memoryStorage();
    await storeCache(storage, 'key', '{"n":1}', T0);
    expect(
      await beginRead(
        storage,
        { units: 6, kind: 'rest', cacheKey: 'key', staleOnly: true },
        T0 + 61_000,
      ),
    ).toEqual({
      status: 'refused',
      retryAfterSeconds: 1,
      blocked: false,
      stale: { body: '{"n":1}', cachedAt: T0 },
    });
    expect(storage.data.has(BUDGET_STATE_KEY)).toBe(false);
  });

  it('keeps at most 256 copies, dropping the oldest', async () => {
    const storage = memoryStorage();
    for (let index = 0; index < 257; index++) {
      expect(await storeCache(storage, `key-${index}`, '{}', T0 + index)).toBe(true);
    }
    const index = storage.data.get(CACHE_INDEX_KEY) as Record<string, number>;
    expect(Object.keys(index)).toHaveLength(256);
    expect(index).not.toHaveProperty('key-0');
    expect(storage.data.has('cf-read-cache-v1:key-0')).toBe(false);
    expect(storage.data.has('cf-read-cache-v1:key-256')).toBe(true);
  });

  it('drops copies older than 24 h when storing', async () => {
    const storage = memoryStorage();
    await storeCache(storage, 'old', '{}', T0);
    await storeCache(storage, 'new', '{}', T0 + 24 * 60 * 60 * 1000);
    expect(storage.data.has('cf-read-cache-v1:old')).toBe(false);
    expect(Object.keys(storage.data.get(CACHE_INDEX_KEY) as object)).toEqual(['new']);
  });

  it('skips a body over 96 KiB and a bad key', async () => {
    const storage = memoryStorage();
    expect(await storeCache(storage, 'key', 'a'.repeat(96 * 1024), T0)).toBe(true);
    expect(await storeCache(storage, 'big', 'a'.repeat(96 * 1024 + 1), T0)).toBe(false);
    // One wide character makes V8 store the whole string as UTF-16.
    expect(storedSize(`${'a'.repeat(50_000)}\u{4e2d}`)).toBe(100_002);
    expect(await storeCache(storage, 'wide', `${'a'.repeat(50_000)}\u{4e2d}`, T0)).toBe(false);
    expect(await storeCache(storage, '', '{}', T0)).toBe(false);
    expect(await storeCache(storage, 'k'.repeat(129), '{}', T0)).toBe(false);
    expect(storage.data.has('cf-read-cache-v1:big')).toBe(false);
  });
});

describe('refresh lease', () => {
  const miss = (cacheKey: string) => ({ units: 6, kind: 'rest' as const, cacheKey });

  function spent(storage: ReturnType<typeof memoryStorage>): number {
    const state = storage.data.get(BUDGET_STATE_KEY) as { slots: Array<Array<number>> } | undefined;
    return (state?.slots ?? []).reduce((sum, slot) => sum + slot[1], 0);
  }

  it('grants one caller per key and turns the others away without units', async () => {
    const storage = memoryStorage();
    expect(await beginRead(storage, miss('key'), T0)).toEqual({ status: 'granted' });
    expect(await beginRead(storage, miss('key'), T0 + 1000)).toEqual({
      status: 'refused',
      retryAfterSeconds: REFRESH_RETRY_SECONDS,
      blocked: false,
    });
    expect(spent(storage)).toBe(6);
    // Another key, and a read without a key, are not held up.
    expect(await beginRead(storage, miss('other'), T0 + 1000)).toEqual({ status: 'granted' });
    expect(await beginRead(storage, { units: 1, kind: 'rest' }, T0 + 1000)).toEqual({
      status: 'granted',
    });
    expect(spent(storage)).toBe(13);
  });

  it('serves the stale copy to a caller turned away', async () => {
    const storage = memoryStorage();
    await storeCache(storage, 'key', '{"n":1}', T0);
    expect(await beginRead(storage, miss('key'), T0 + 61_000)).toEqual({ status: 'granted' });
    expect(await beginRead(storage, miss('key'), T0 + 62_000)).toEqual({
      status: 'refused',
      retryAfterSeconds: REFRESH_RETRY_SECONDS,
      blocked: false,
      stale: { body: '{"n":1}', cachedAt: T0 },
    });
  });

  it('ends when the result is stored, even one too large to keep', async () => {
    const storage = memoryStorage();
    await beginRead(storage, miss('key'), T0);
    await storeCache(storage, 'key', '{"n":2}', T0 + 2000);
    expect(await beginRead(storage, miss('key'), T0 + 3000)).toEqual({
      status: 'fresh',
      copy: { body: '{"n":2}', cachedAt: T0 + 2000 },
    });

    await beginRead(storage, miss('big'), T0);
    expect(await storeCache(storage, 'big', 'a'.repeat(96 * 1024 + 1), T0 + 2000)).toBe(false);
    expect(await beginRead(storage, miss('big'), T0 + 3000)).toEqual({ status: 'granted' });
    expect(storage.data.has(REFRESH_LEASES_KEY)).toBe(true);
  });

  it('runs out after 30 s, so a failed read can be retried', async () => {
    const storage = memoryStorage();
    await beginRead(storage, miss('key'), T0);
    // The wait never outlasts the lease.
    expect(await beginRead(storage, miss('key'), T0 + 28_000)).toMatchObject({
      status: 'refused',
      retryAfterSeconds: 2,
    });
    expect(await beginRead(storage, miss('key'), T0 + REFRESH_LEASE_MS)).toEqual({
      status: 'granted',
    });
  });

  it('ends on a Cloudflare 429 for that key', async () => {
    const storage = memoryStorage();
    await beginRead(storage, miss('key'), T0);
    await recordRateLimit(storage, 1, 'key', T0 + 1000);
    expect(storage.data.has(REFRESH_LEASES_KEY)).toBe(false);
    expect(await beginRead(storage, miss('key'), T0 + 3000)).toEqual({ status: 'granted' });
  });

  it('reports an active block over a lease', async () => {
    const storage = memoryStorage();
    await beginRead(storage, miss('key'), T0);
    await recordRateLimit(storage, 120, undefined, T0 + 1000);
    expect(await beginRead(storage, miss('key'), T0 + 2000)).toMatchObject({
      status: 'refused',
      blocked: true,
      retryAfterSeconds: 119,
    });
  });

  it('keeps at most 256 leases and drops ended ones', async () => {
    const storage = memoryStorage();
    for (let index = 0; index < 260; index++) {
      await beginRead(storage, { units: 1, kind: 'rest', cacheKey: `key-${index}` }, T0 + index);
    }
    const leases = storage.data.get(REFRESH_LEASES_KEY) as Record<string, number>;
    expect(Object.keys(leases)).toHaveLength(256);
    expect(leases).not.toHaveProperty('key-0');
    expect(leases).toHaveProperty('key-259');

    await beginRead(storage, { units: 1, kind: 'rest', cacheKey: 'late' }, T0 + 400_000);
    expect(storage.data.get(REFRESH_LEASES_KEY)).toEqual({ late: T0 + 400_000 + REFRESH_LEASE_MS });
  });
});

describe('scheduled window', () => {
  const granted = { status: 'granted' };
  const read = (
    storage: ReadBudgetStorage,
    units: number,
    at: number,
    kind: 'rest' | 'graphql' | 'scheduled' = 'scheduled',
    scheduledLimit?: number,
  ) => beginRead(storage, { units, kind, scheduledLimit }, at);

  it('counts scheduled units apart, so they never reduce the 300 user units', async () => {
    const storage = memoryStorage();
    expect(await read(storage, 150, T0)).toEqual(granted);
    expect(await read(storage, 1, T0 + 1000)).toMatchObject({
      status: 'refused',
      blocked: false,
      retryAfterSeconds: 309,
    });
    // The user window is untouched: all 300 units are still there.
    expect(await read(storage, 300, T0 + 1000, 'rest')).toEqual(granted);
    expect(await read(storage, 1, T0 + 1000, 'rest')).toMatchObject({ status: 'refused' });
  });

  it('is not reduced by user units either', async () => {
    const storage = memoryStorage();
    expect(await read(storage, 300, T0, 'rest')).toEqual(granted);
    expect(await read(storage, 150, T0)).toEqual(granted);
  });

  it('honours the administrator window in 50..300 and ignores other values', async () => {
    const storage = memoryStorage();
    expect(await read(storage, 60, T0, 'scheduled', 60)).toEqual(granted);
    expect(await read(storage, 1, T0, 'scheduled', 60)).toMatchObject({
      status: 'refused',
      blocked: false,
    });
    // 1,000 is out of range, so the default 150 applies: 90 more fit, 91 do not.
    expect(await read(storage, 91, T0, 'scheduled', 1000)).toMatchObject({ status: 'refused' });
    expect(await read(storage, 90, T0, 'scheduled', 1000)).toEqual(granted);
  });

  it('resets after 300 s', async () => {
    const storage = memoryStorage();
    await read(storage, 150, T0);
    expect(await read(storage, 1, T0 + 299_000)).toMatchObject({
      status: 'refused',
      retryAfterSeconds: 11,
    });
    expect(await read(storage, 150, T0 + 311_000)).toEqual(granted);
  });

  it('a token 429 from either side blocks both', async () => {
    const scheduledSide = memoryStorage();
    await recordRateLimit(scheduledSide, 120, undefined, T0);
    for (const kind of ['rest', 'graphql', 'scheduled'] as const) {
      expect(await read(scheduledSide, 1, T0 + 1000, kind)).toMatchObject({
        status: 'refused',
        blocked: true,
        blockScope: 'all',
        retryAfterSeconds: 119,
      });
    }
    // A GraphQL-only block leaves scheduled reads running, like REST.
    const graphqlSide = memoryStorage();
    await recordRateLimit(graphqlSide, 120, undefined, T0, 'graphql');
    expect(await read(graphqlSide, 1, T0 + 1000)).toEqual(granted);
  });

  it('reads 3-entry slots stored before scheduled reads and writes 4 entries only when needed', async () => {
    const storage = memoryStorage();
    storage.data.set(BUDGET_STATE_KEY, {
      slots: [[T0, 299, 0]],
      blockedUntil: 0,
      graphqlBlockedUntil: 0,
    });
    expect(await read(storage, 150, T0 + 1000)).toEqual(granted);
    expect(await read(storage, 1, T0 + 1000, 'rest')).toEqual(granted);
    expect(storage.data.get(BUDGET_STATE_KEY)).toMatchObject({ slots: [[T0, 300, 0, 150]] });
  });
});

describe('preview share', () => {
  const granted = { status: 'granted' };
  const read = (storage: ReadBudgetStorage, units: number, at: number, kind: ReadKind) =>
    beginRead(storage, { units, kind }, at);

  it('holds previews to 100 units, with a wait from preview units only', async () => {
    const storage = memoryStorage();
    expect(await read(storage, 100, T0, 'rest')).toEqual(granted);
    expect(await read(storage, 100, T0 + 60_000, 'preview')).toEqual(granted);
    // The user window has 100 left, but previews wait for their own units: T0 + 370 s.
    expect(await read(storage, 1, T0 + 100_000, 'preview')).toEqual({
      status: 'refused',
      blocked: false,
      retryAfterSeconds: 270,
    });
    expect(await read(storage, 100, T0 + 100_000, 'rest')).toEqual(granted);
    expect(await read(storage, 100, T0 + 371_000, 'preview')).toEqual(granted);
  });

  it('waits for whichever frees last when the user window and the share are both full', async () => {
    const storage = memoryStorage();
    expect(await read(storage, 200, T0, 'rest')).toEqual(granted);
    expect(await read(storage, 100, T0 + 60_000, 'preview')).toEqual(granted);
    // The user window frees at T0 + 310 s, the preview share only at T0 + 370 s.
    expect(await read(storage, 1, T0 + 300_000, 'preview')).toEqual({
      status: 'refused',
      blocked: false,
      retryAfterSeconds: 70,
    });
  });

  it('counts previews in the 300 user units', async () => {
    const storage = memoryStorage();
    expect(await read(storage, 250, T0, 'rest')).toEqual(granted);
    expect(await read(storage, 51, T0, 'preview')).toMatchObject({
      status: 'refused',
      retryAfterSeconds: 310,
    });
    expect(await read(storage, 50, T0, 'preview')).toEqual(granted);
    expect(await read(storage, 1, T0, 'rest')).toMatchObject({ status: 'refused' });
  });

  it('is stopped by a full block, not by a GraphQL-only block', async () => {
    const full = memoryStorage();
    await recordRateLimit(full, 120, undefined, T0);
    expect(await read(full, 1, T0, 'preview')).toMatchObject({ status: 'refused', blocked: true });
    const graphqlOnly = memoryStorage();
    await recordRateLimit(graphqlOnly, 120, undefined, T0, 'graphql');
    expect(await read(graphqlOnly, 1, T0, 'preview')).toEqual(granted);
  });

  it('reads 3-, 4- and 5-entry slots and writes the 5th entry only when needed', async () => {
    const storage = memoryStorage();
    storage.data.set(BUDGET_STATE_KEY, {
      slots: [
        [T0, 10, 2],
        [T0 + 10_000, 20, 0, 5],
        [T0 + 20_000, 30, 0, 0, 30],
      ],
      blockedUntil: 0,
      graphqlBlockedUntil: 0,
    });
    const at = T0 + 21_000;
    expect(await read(storage, 70, at, 'preview')).toEqual(granted);
    expect(await read(storage, 1, at, 'preview')).toMatchObject({ status: 'refused' });
    expect(await read(storage, 28, at, 'graphql')).toEqual(granted);
    expect(await read(storage, 1, at, 'graphql')).toMatchObject({ status: 'refused' });
    expect(await read(storage, 145, at, 'scheduled')).toEqual(granted);
    expect(await read(storage, 1, at, 'scheduled')).toMatchObject({ status: 'refused' });
    expect(await read(storage, 1, T0 + 30_000, 'rest')).toEqual(granted);
    expect(storage.data.get(BUDGET_STATE_KEY)).toMatchObject({
      slots: [
        [T0, 10, 2],
        [T0 + 10_000, 20, 0, 5],
        [T0 + 20_000, 128, 28, 145, 100],
        [T0 + 30_000, 1, 0],
      ],
    });
  });

  it('keeps the user count right after an older build dropped the 5th entry', async () => {
    // An older build rewrote [T0, 100, 0, 0, 100] as [T0, 100, 0]: previews are
    // undercounted for this window, the 300 user units are not.
    const storage = memoryStorage();
    storage.data.set(BUDGET_STATE_KEY, { slots: [[T0, 100, 0]], blockedUntil: 0 });
    expect(await read(storage, 100, T0 + 1000, 'preview')).toEqual(granted);
    expect(await read(storage, 101, T0 + 1000, 'rest')).toMatchObject({ status: 'refused' });
    expect(await read(storage, 100, T0 + 1000, 'rest')).toEqual(granted);
  });
});
