import { describe, expect, it } from 'vite-plus/test';
import {
  commitImageTransformation,
  IMAGE_RESERVATION_TTL_MS,
  imageUsageMonth,
  nextImageUsageMonth,
  readImageUsage,
  releaseImageTransformation,
  reserveImageTransformation,
} from '../../src/image-usage.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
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

const reserve = (
  store: DurableObjectStorage,
  fingerprint: string,
  reservationId: string,
  limit = 0,
  now = DECEMBER,
) => reserveImageTransformation(store, { fingerprint, reservationId, limit, now });

describe('image usage months', () => {
  it('uses UTC calendar months', () => {
    expect(imageUsageMonth(DECEMBER)).toBe('2026-12');
    expect(imageUsageMonth(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('2026-12');
    expect(nextImageUsageMonth('2026-12').toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(nextImageUsageMonth('2026-02').toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });
});

describe('unique image transformations', () => {
  it('counts a fingerprint once for the project that first committed it', async () => {
    const { storage: store } = storage();
    expect(await reserve(store, A, 'r1')).toEqual({ status: 'reserved', month: '2026-12' });
    expect(
      await commitImageTransformation(store, {
        month: '2026-12',
        fingerprint: A,
        reservationId: 'r1',
        projectId: 'proj_1',
      }),
    ).toEqual({ counted: true });
    // Another output format or quality, or another project of the account.
    expect(await reserve(store, A, 'r2')).toEqual({ status: 'counted', month: '2026-12' });
    expect(
      await commitImageTransformation(store, {
        month: '2026-12',
        fingerprint: A,
        reservationId: 'r2',
        projectId: 'proj_2',
      }),
    ).toEqual({ counted: false });
    expect(await readImageUsage(store, DECEMBER)).toEqual({
      month: '2026-12',
      total: 1,
      projects: { proj_1: 1 },
    });
  });

  it('counts concurrent first transformations of one fingerprint once', async () => {
    const { storage: store } = storage();
    const [first, second] = await Promise.all([
      reserve(store, A, 'r1', 1),
      reserve(store, A, 'r2', 1),
    ]);
    expect([first.status, second.status]).toEqual(['reserved', 'reserved']);
    const commits = await Promise.all(
      ['r1', 'r2'].map((reservationId) =>
        commitImageTransformation(store, {
          month: '2026-12',
          fingerprint: A,
          reservationId,
          projectId: 'proj_1',
        }),
      ),
    );
    expect(commits.filter(({ counted }) => counted)).toHaveLength(1);
    expect((await readImageUsage(store, DECEMBER)).total).toBe(1);
  });

  it('refuses new fingerprints at the limit and keeps counted ones allowed', async () => {
    const { storage: store } = storage();
    await reserve(store, A, 'r1', 1);
    await commitImageTransformation(store, {
      month: '2026-12',
      fingerprint: A,
      reservationId: 'r1',
      projectId: 'proj_1',
    });
    expect(await reserve(store, B, 'r2', 1)).toEqual({
      status: 'limited',
      month: '2026-12',
      retryAt: '2027-01-01T00:00:00.000Z',
    });
    expect(await reserve(store, A, 'r3', 1)).toEqual({ status: 'counted', month: '2026-12' });
    // A plan without a limit allows it.
    expect((await reserve(store, B, 'r4', 0)).status).toBe('reserved');
  });

  it('frees a failed fingerprint and lets its next transformation count', async () => {
    const { storage: store, keys } = storage();
    await reserve(store, A, 'r1', 1);
    await releaseImageTransformation(store, {
      month: '2026-12',
      fingerprint: A,
      reservationId: 'r1',
      now: DECEMBER,
    });
    expect(keys().filter((key) => key.startsWith('image-usage:unit:'))).toEqual([]);
    expect((await readImageUsage(store, DECEMBER)).total).toBe(0);
    // Releasing again, or after a commit, changes nothing.
    await releaseImageTransformation(store, {
      month: '2026-12',
      fingerprint: A,
      reservationId: 'r1',
      now: DECEMBER,
    });
    expect((await reserve(store, A, 'r2', 1)).status).toBe('reserved');
  });

  it('keeps a fingerprint held while another reservation of it is in progress', async () => {
    const { storage: store } = storage();
    await reserve(store, A, 'r1', 1);
    await reserve(store, A, 'r2', 1);
    await releaseImageTransformation(store, {
      month: '2026-12',
      fingerprint: A,
      reservationId: 'r1',
      now: DECEMBER,
    });
    expect(
      await commitImageTransformation(store, {
        month: '2026-12',
        fingerprint: A,
        reservationId: 'r2',
        projectId: 'proj_1',
      }),
    ).toEqual({ counted: true });
  });

  it('lets a lapsed reservation be taken again under the limit check', async () => {
    const { storage: store } = storage();
    await reserve(store, A, 'r1', 1);
    await reserve(store, B, 'r2', 1);
    await commitImageTransformation(store, {
      month: '2026-12',
      fingerprint: B,
      reservationId: 'r2',
      projectId: 'proj_1',
    });
    // A's reservation lapsed without a commit, so A is new again at the limit.
    expect((await reserve(store, A, 'r3', 1, DECEMBER + IMAGE_RESERVATION_TTL_MS + 1)).status).toBe(
      'limited',
    );
  });

  it('counts changed source bytes as a new fingerprint', async () => {
    const { storage: store } = storage();
    for (const [fingerprint, reservationId] of [
      [A, 'r1'],
      [C, 'r2'],
    ]) {
      await reserve(store, fingerprint, reservationId);
      await commitImageTransformation(store, {
        month: '2026-12',
        fingerprint,
        reservationId,
        projectId: 'proj_1',
      });
    }
    expect((await readImageUsage(store, DECEMBER)).total).toBe(2);
  });

  it('starts each month at zero and prunes the units of earlier months', async () => {
    const { storage: store, keys } = storage();
    await reserve(store, A, 'r1');
    await commitImageTransformation(store, {
      month: '2026-12',
      fingerprint: A,
      reservationId: 'r1',
      projectId: 'proj_1',
    });
    expect(await readImageUsage(store, JANUARY)).toEqual({
      month: '2027-01',
      total: 0,
      projects: {},
    });
    expect(await reserve(store, A, 'r2', 1, JANUARY)).toEqual({
      status: 'reserved',
      month: '2027-01',
    });
    expect(keys().filter((key) => key.includes(':2026-12:'))).toEqual([]);
  });

  it('settles a reservation of an ended month without counting it in the new one', async () => {
    const { storage: store } = storage();
    await reserve(store, A, 'r1');
    await reserve(store, B, 'r2', 0, JANUARY);
    expect(
      await commitImageTransformation(store, {
        month: '2026-12',
        fingerprint: A,
        reservationId: 'r1',
        projectId: 'proj_1',
      }),
    ).toEqual({ counted: false });
    expect((await readImageUsage(store, JANUARY)).total).toBe(0);
  });

  it('keeps accounts apart', async () => {
    const first = storage().storage;
    const second = storage().storage;
    await reserve(first, A, 'r1', 1);
    await commitImageTransformation(first, {
      month: '2026-12',
      fingerprint: A,
      reservationId: 'r1',
      projectId: 'proj_1',
    });
    // The same image in another tenant is its own unit.
    expect((await reserve(second, A, 'r2', 1)).status).toBe('reserved');
  });
});
