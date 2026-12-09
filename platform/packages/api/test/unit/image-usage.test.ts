import { describe, expect, it } from 'vite-plus/test';
import {
  checkImageTransformation,
  commitImageTransformation,
  imageUsageMonth,
  readImageUsage,
} from '../../src/image-usage.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const DECEMBER = Date.UTC(2026, 11, 9, 12);
const JANUARY = Date.UTC(2027, 0, 1, 0, 0, 1);

/** Durable Object storage with transactions that commit only when the callback resolves. */
function storage() {
  let data = new Map<string, unknown>();
  type ListOptions = { prefix: string; end?: string; limit: number };
  const api = {
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      data.set(key, structuredClone(value));
    },
    delete: async (keys: string | Array<string>) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        data.delete(key);
      }
    },
    list: async ({ prefix, end, limit }: ListOptions) =>
      new Map(
        [...data]
          .filter(([key]) => key.startsWith(prefix) && (!end || key < end))
          .sort(([left], [right]) => left.localeCompare(right))
          .slice(0, limit),
      ),
    // Transactions run one at a time, as the Durable Object runs them.
    transaction: <T>(run: (transaction: DurableObjectTransaction) => Promise<T>): Promise<T> => {
      const result = tail.then(async () => {
        const original = data;
        data = new Map(structuredClone([...data]));
        try {
          return await run(api as unknown as DurableObjectTransaction);
        } catch (error) {
          data = original;
          throw error;
        }
      });
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
  let tail: Promise<void> = Promise.resolve();
  return { storage: api as unknown as DurableObjectStorage, keys: () => [...data.keys()] };
}

const check = (store: DurableObjectStorage, fingerprint: string, limit = 0, now = DECEMBER) =>
  checkImageTransformation(store, { fingerprint, limit, now });
const commit = (
  store: DurableObjectStorage,
  fingerprint: string,
  projectId = 'proj_1',
  now = DECEMBER,
) => commitImageTransformation(store, { fingerprint, projectId, now });

describe('unique image transformations', () => {
  it('uses UTC calendar months', () => {
    expect(imageUsageMonth(DECEMBER)).toBe('2026-12');
    expect(imageUsageMonth(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('2026-12');
  });

  it('counts a fingerprint once for the project that first committed it', async () => {
    const { storage: store } = storage();
    expect(await check(store, A)).toEqual({ status: 'ok' });
    expect(await commit(store, A, 'proj_1')).toEqual({ counted: true });
    // Another output format or quality, or another project of the account.
    expect(await check(store, A)).toEqual({ status: 'counted' });
    expect(await commit(store, A, 'proj_2')).toEqual({ counted: false });
    expect(await readImageUsage(store, DECEMBER)).toEqual({
      month: '2026-12',
      total: 1,
      projects: { proj_1: 1 },
    });
  });

  it('counts concurrent commits of one fingerprint once', async () => {
    const { storage: store } = storage();
    const commits = await Promise.all([commit(store, A), commit(store, A)]);
    expect(commits.filter(({ counted }) => counted)).toHaveLength(1);
    expect((await readImageUsage(store, DECEMBER)).total).toBe(1);
  });

  it('refuses new fingerprints at the limit and keeps counted ones allowed', async () => {
    const { storage: store } = storage();
    await commit(store, A);
    expect(await check(store, B, 1)).toEqual({ status: 'limited' });
    expect(await check(store, A, 1)).toEqual({ status: 'counted' });
    // A plan without a limit allows it.
    expect(await check(store, B, 0)).toEqual({ status: 'ok' });
  });

  it('starts each month at zero and prunes the units of earlier months', async () => {
    const { storage: store, keys } = storage();
    await commit(store, A);
    expect(await readImageUsage(store, JANUARY)).toEqual({
      month: '2027-01',
      total: 0,
      projects: {},
    });
    expect(await check(store, A, 1, JANUARY)).toEqual({ status: 'ok' });
    expect(await commit(store, A, 'proj_1', JANUARY)).toEqual({ counted: true });
    expect(keys().filter((key) => key.includes(':2026-12:'))).toEqual([]);
    expect((await readImageUsage(store, JANUARY)).total).toBe(1);
  });
});
