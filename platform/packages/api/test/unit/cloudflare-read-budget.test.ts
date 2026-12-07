import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { beginRead, recordRateLimit, storeCache } from '../../src/cloudflare-read-budget-store.ts';
import type {
  BeginReadInput,
  RateLimitScope,
  ReadBudgetStorage,
} from '../../src/cloudflare-read-budget-store.ts';
import {
  PlatformBusyError,
  READ_BUDGET_COUNTER_NAME,
  busyBody,
  readBudget,
} from '../../src/cloudflare-read-budget.ts';
import type { ReadBudgetEnv } from '../../src/cloudflare-read-budget.ts';

/** `old`: a counter from before GraphQL-only blocks (no scope in or out). */
type Mode = 'ok' | 'throw' | 'hang' | 'old';

/** A counter namespace running the real store, or failing as during a rollout. */
function counterEnv(mode: Mode = 'ok', extra: Partial<ReadBudgetEnv> = {}) {
  const data = new Map<string, unknown>();
  const storage: ReadBudgetStorage = {
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (key, value) => {
      data.set(key, structuredClone(value));
    },
    delete: async (key) => data.delete(key),
  };
  const calls: Array<string> = [];
  const names: Array<string> = [];
  const run = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    calls.push(name);
    if (mode === 'throw') {
      throw new Error('no such method');
    }
    if (mode === 'hang') {
      return new Promise<T>(() => {});
    }
    return work();
  };
  const namespace = {
    idFromName: (name: string) => {
      names.push(name);
      return name;
    },
    get: () => ({
      beginCloudflareRead: async (input: BeginReadInput) =>
        run('begin', async () => {
          const result = await beginRead(storage, input, Date.now());
          if (mode === 'old' && result.status === 'refused') {
            const { blockScope: _scope, ...old } = result;
            return old;
          }
          return result;
        }),
      recordCloudflareRateLimit: async (
        seconds: number,
        cacheKey?: string,
        scope?: RateLimitScope,
      ) =>
        run('rateLimit', async () =>
          recordRateLimit(storage, seconds, cacheKey, Date.now(), mode === 'old' ? 'all' : scope),
        ),
      storeAnalyticsCache: async (cacheKey: string, body: string) =>
        run('store', async () => storeCache(storage, cacheKey, body, Date.now())),
    }),
  };
  const env = { SANDBOX_CONCURRENCY_COUNTER: namespace, ...extra } as unknown as ReadBudgetEnv;
  return { env, calls, names, data };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readBudget', () => {
  it('uses the fixed platform counter instance', async () => {
    const { env, names } = counterEnv();
    await readBudget(env).spend(1);
    expect(names).toEqual([READ_BUDGET_COUNTER_NAME]);
    expect(READ_BUDGET_COUNTER_NAME.startsWith('platform:')).toBe(true);
  });

  it('falls back to 30 units per isolate when the counter throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, calls } = counterEnv('throw');
    for (let index = 0; index < 5; index++) {
      expect(await readBudget(env).begin(6)).toEqual({ status: 'granted' });
    }
    const refused = await readBudget(env).begin(1);
    expect(refused).toMatchObject({ status: 'refused' });
    await expect(readBudget(env).spend(1)).rejects.toBeInstanceOf(PlatformBusyError);
    expect(calls.filter((call) => call === 'begin')).toHaveLength(7);
  });

  it('falls back when the counter takes over 2 s', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env } = counterEnv('hang');
    const pending = readBudget(env).begin(30);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual({ status: 'granted' });
    const refused = readBudget(env).begin(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await refused).toMatchObject({ status: 'refused' });
  });

  it('does not write the cache after the counter failed in the same request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, calls } = counterEnv('throw');
    const budget = readBudget(env);
    await budget.begin(6, 'rest', 'key');
    await budget.store('key', { n: 1 });
    expect(calls).not.toContain('store');
    // The isolate still remembers the fresh copy.
    expect(await readBudget(env).begin(6, 'rest', 'key')).toMatchObject({
      status: 'fresh',
      body: { n: 1 },
    });
  });

  it('refuses without an RPC while a known 429 block lasts', async () => {
    const { env, calls } = counterEnv();
    expect(await readBudget(env).rateLimited(120)).toEqual({ retryAfterSeconds: 120 });
    calls.length = 0;
    expect(await readBudget(env).begin(1)).toEqual({ status: 'refused', retryAfterSeconds: 120 });
    expect(calls).toEqual([]);
  });

  it('blocks only GraphQL reads after a GraphQL budget error', async () => {
    const { env, calls } = counterEnv();
    expect(await readBudget(env).graphqlRateLimited()).toEqual({ retryAfterSeconds: 300 });
    calls.length = 0;
    // The isolate memo refuses GraphQL without an RPC; REST still asks the counter and is granted.
    expect(await readBudget(env).begin(1, 'graphql')).toEqual({
      status: 'refused',
      retryAfterSeconds: 300,
    });
    expect(calls).toEqual([]);
    expect(await readBudget(env).begin(1, 'rest')).toEqual({ status: 'granted' });
    expect(calls).toEqual(['begin']);
  });

  it('learns a GraphQL-only block from the counter and memoizes it per kind', async () => {
    const recorder = counterEnv();
    await readBudget(recorder.env).graphqlRateLimited(120);
    // Another isolate: its own namespace object over the same counter data.
    const other = counterEnv();
    for (const [key, value] of recorder.data) {
      other.data.set(key, value);
    }
    expect(await readBudget(other.env).begin(1, 'graphql')).toMatchObject({ status: 'refused' });
    other.calls.length = 0;
    expect(await readBudget(other.env).begin(1, 'graphql')).toMatchObject({ status: 'refused' });
    expect(other.calls).toEqual([]);
    expect(await readBudget(other.env).begin(1, 'rest')).toEqual({ status: 'granted' });
  });

  it('treats a block from an older counter as a full block', async () => {
    // The old counter ignores the scope, stores a full block and sends no scope back.
    const old = counterEnv('old');
    await readBudget(old.env).graphqlRateLimited(60);
    const other = counterEnv('old');
    for (const [key, value] of old.data) {
      other.data.set(key, value);
    }
    expect(await readBudget(other.env).begin(1, 'graphql')).toMatchObject({ status: 'refused' });
    other.calls.length = 0;
    expect(await readBudget(other.env).begin(1, 'rest')).toMatchObject({ status: 'refused' });
    expect(other.calls).toEqual([]);
  });

  it('a GraphQL-only block also stops the isolate cap for GraphQL only', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env } = counterEnv('throw');
    await readBudget(env).graphqlRateLimited(60);
    expect(await readBudget(env).begin(1, 'graphql')).toMatchObject({ status: 'refused' });
    expect(await readBudget(env).begin(1, 'rest')).toEqual({ status: 'granted' });
  });

  it('asks the counter only for a stale copy while blocked', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const { env, calls, data } = counterEnv();
    await readBudget(env).store('key', { n: 1 });
    vi.setSystemTime(1_800_000_061_000);
    await readBudget(env).rateLimited(300);
    const before = JSON.stringify(data.get('cf-read-budget-v1'));
    calls.length = 0;

    const result = await readBudget(env).begin(6, 'rest', 'key');

    expect(result).toEqual({
      status: 'refused',
      retryAfterSeconds: 300,
      stale: { body: { n: 1 }, cachedAt: 1_800_000_000_000 },
    });
    expect(calls).toEqual(['begin']);
    expect(JSON.stringify(data.get('cf-read-budget-v1'))).toBe(before);
  });

  it('records a 429 from checkResponse and throws PlatformBusyError', async () => {
    const { env, calls } = counterEnv();
    const budget = readBudget(env);
    const ok = new Response('fine');
    expect(await budget.checkResponse(ok)).toBe(ok);
    const error = await budget
      .checkResponse(new Response('slow', { status: 429, headers: { 'Retry-After': '42' } }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformBusyError);
    expect((error as PlatformBusyError).retryAfterSeconds).toBe(42);
    expect(calls).toContain('rateLimit');
  });

  it('skips everything under the dev bypass', async () => {
    const { env, calls } = counterEnv('ok', { DEV_AUTH_BYPASS: 'true' });
    const budget = readBudget(env);
    expect(await budget.begin(1000)).toEqual({ status: 'granted' });
    await budget.store('key', { n: 1 });
    expect(await budget.rateLimited(60)).toEqual({ retryAfterSeconds: 60 });
    expect(await budget.begin(1)).toEqual({ status: 'granted' });
    expect(calls).toEqual([]);
  });

  it('keeps isolate state apart for two environments', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = counterEnv('throw');
    const second = counterEnv('throw');
    expect(await readBudget(first.env).begin(30)).toEqual({ status: 'granted' });
    expect(await readBudget(first.env).begin(1)).toMatchObject({ status: 'refused' });
    expect(await readBudget(second.env).begin(1)).toEqual({ status: 'granted' });

    const blocked = counterEnv();
    const open = counterEnv();
    await readBudget(blocked.env).rateLimited(60);
    expect(await readBudget(blocked.env).begin(1)).toMatchObject({ status: 'refused' });
    expect(await readBudget(open.env).begin(1)).toEqual({ status: 'granted' });
  });

  it('runs cache writes after the response when it has a context', async () => {
    const { env, calls } = counterEnv();
    const waited: Array<Promise<unknown>> = [];
    await readBudget(env, { waitUntil: (promise) => waited.push(promise) }).store('key', {});
    expect(waited).toHaveLength(1);
    await Promise.all(waited);
    expect(calls).toEqual(['store']);
  });
});

describe('busyBody', () => {
  it('rounds the wait up to whole minutes', () => {
    expect(busyBody(30)).toEqual({
      error: 'platform busy',
      message: 'The platform is busy right now. Try again in about a minute.',
      retryAfterSeconds: 30,
    });
    expect(busyBody(60).message).toContain('about a minute');
    expect(busyBody(61).message).toContain('about 2 minutes');
    expect(busyBody(300).message).toContain('about 5 minutes');
  });
});
