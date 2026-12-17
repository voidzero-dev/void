import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { beginRead, recordRateLimit, storeCache } from '../../src/cloudflare-read-budget-store.ts';
import type {
  BeginReadInput,
  RateLimitScope,
  ReadBudgetStorage,
} from '../../src/cloudflare-read-budget-store.ts';
import {
  COUNTER_DOWN_RETRY_SECONDS,
  ERROR_BODY_TIMEOUT_MS,
  PlatformBusyError,
  READ_BUDGET_COUNTER_NAME,
  analyticsEngineQueryLimit,
  busyBody,
  readBoundedText,
  readBudget,
} from '../../src/cloudflare-read-budget.ts';
import type { ReadBudgetEnv } from '../../src/cloudflare-read-budget.ts';

/** `old`: a counter from before GraphQL-only blocks (no scope in or out). */
type Mode = 'ok' | 'throw' | 'hang' | 'old';

/** A counter namespace running the real store, or failing as during a rollout. */
function counterEnv(initialMode: Mode = 'ok', extra: Partial<ReadBudgetEnv> = {}) {
  let mode = initialMode;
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
  const setMode = (next: Mode) => {
    mode = next;
  };
  return { env, calls, names, data, setMode };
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

  it('refuses every read for 30 s when the counter throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, calls } = counterEnv('throw');
    for (const kind of ['rest', 'graphql'] as const) {
      expect(await readBudget(env).begin(1, kind)).toEqual({
        status: 'refused',
        retryAfterSeconds: COUNTER_DOWN_RETRY_SECONDS,
      });
    }
    const error = await readBudget(env)
      .spend(1)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformBusyError);
    expect((error as PlatformBusyError).retryAfterSeconds).toBe(30);
    // Nothing is remembered: every read asks the counter again.
    expect(calls.filter((call) => call === 'begin')).toHaveLength(3);
    expect(COUNTER_DOWN_RETRY_SECONDS).toBe(30);
  });

  it('refuses when the counter takes over 2 s', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env } = counterEnv('hang');
    const pending = readBudget(env).begin(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual({ status: 'refused', retryAfterSeconds: 30 });
  });

  it("serves this isolate's last copy as stale while the counter is down", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, calls, setMode } = counterEnv();
    await readBudget(env).store('key', { n: 1 });
    setMode('throw');
    // Still fresh: served from memory without an RPC.
    calls.length = 0;
    expect(await readBudget(env).begin(6, 'rest', 'key')).toMatchObject({ status: 'fresh' });
    expect(calls).toEqual([]);

    vi.setSystemTime(1_800_000_061_000);
    expect(await readBudget(env).begin(6, 'rest', 'key')).toEqual({
      status: 'refused',
      retryAfterSeconds: 30,
      stale: { body: { n: 1 }, cachedAt: 1_800_000_000_000 },
    });
    expect(await readBudget(env).begin(6, 'rest', 'other')).toEqual({
      status: 'refused',
      retryAfterSeconds: 30,
    });

    // Past 24 h the copy is gone.
    vi.setSystemTime(1_800_000_000_000 + 24 * 60 * 60 * 1000);
    expect(await readBudget(env).begin(6, 'rest', 'key')).toEqual({
      status: 'refused',
      retryAfterSeconds: 30,
    });
  });

  it('serves the isolate copy when a 429 cannot be recorded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, setMode } = counterEnv();
    await readBudget(env).store('key', { n: 1 });
    vi.setSystemTime(1_800_000_061_000);
    setMode('throw');
    expect(await readBudget(env).rateLimited(120, 'key')).toEqual({
      retryAfterSeconds: 120,
      stale: { body: { n: 1 }, cachedAt: 1_800_000_000_000 },
    });
    // The memo still refuses the next read without asking the counter.
    expect(await readBudget(env).begin(1)).toEqual({ status: 'refused', retryAfterSeconds: 120 });
  });

  it('does not write the cache after the counter failed in the same request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, calls } = counterEnv('throw');
    const budget = readBudget(env);
    await budget.begin(6, 'rest', 'key');
    await budget.store('key', { n: 1 });
    expect(calls).not.toContain('store');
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

  it('keeps the GraphQL-only memo wait while the counter is down', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, calls } = counterEnv('throw');
    await readBudget(env).graphqlRateLimited(60);
    calls.length = 0;
    expect(await readBudget(env).begin(1, 'graphql')).toEqual({
      status: 'refused',
      retryAfterSeconds: 60,
    });
    expect(calls).toEqual([]);
    expect(await readBudget(env).begin(1, 'rest')).toEqual({
      status: 'refused',
      retryAfterSeconds: 30,
    });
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

  it('records a 429 whose body fails to cancel', async () => {
    const { env, calls } = counterEnv();
    const budget = readBudget(env);
    const body = new ReadableStream({
      cancel() {
        throw new Error('cancel broke');
      },
    });

    const error = await budget
      .checkResponse(new Response(body, { status: 429, headers: { 'Retry-After': '42' } }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlatformBusyError);
    expect((error as PlatformBusyError).retryAfterSeconds).toBe(42);
    expect(calls).toEqual(['rateLimit']);
    expect(await budget.begin(1)).toMatchObject({ status: 'refused' });
  });

  describe('checkAnalyticsResponse', () => {
    const queryLimits = [
      'Resource limit: Your query requires too much memory. Try simplifying the query or narrowing the time range.',
      'Resource limit: Your query timed out. Try simplifying the query or narrowing the time range.',
      'Resource limit: Too many queries queued for this account. Please try again later.',
      'Resource limit: Your query result is too large. Try adding a LIMIT clause or narrowing your query.',
    ];

    it.each(queryLimits)('passes the one-query rejection %j back as a 429', async (message) => {
      const { env, calls } = counterEnv();
      const budget = readBudget(env);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await budget.checkAnalyticsResponse(
        new Response(`${message}\n`, { status: 429, headers: { 'Retry-After': '42' } }),
      );

      expect(response.status).toBe(429);
      expect(await response.text()).toBe(message);
      expect(calls).toEqual([]);
      expect(await budget.begin(1)).toEqual({ status: 'granted' });
    });

    it('returns any other status unread', async () => {
      const { env, calls } = counterEnv();
      const ok = new Response('fine');
      expect(await readBudget(env).checkAnalyticsResponse(ok)).toBe(ok);
      expect(ok.bodyUsed).toBe(false);
      expect(calls).toEqual([]);
    });

    it.each<[string, () => BodyInit | null]>([
      ['an unknown message', () => 'Resource limit: something new'],
      [
        'the account-wide API limit',
        () => JSON.stringify({ success: false, errors: [{ code: 971 }] }),
      ],
      ['no body', () => null],
      ['an oversized body', () => `${queryLimits[0]}${' '.repeat(20 * 1024)}`],
      [
        'a body that fails to read and cancel',
        () =>
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('body broke'));
            },
            cancel() {
              throw new Error('cancel broke');
            },
          }),
      ],
    ])('blocks every capped read on a 429 with %s', async (_name, body) => {
      const { env, calls } = counterEnv();
      const budget = readBudget(env);

      const error = await budget
        .checkAnalyticsResponse(
          new Response(body(), { status: 429, headers: { 'Retry-After': '42' } }),
        )
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PlatformBusyError);
      expect((error as PlatformBusyError).retryAfterSeconds).toBe(42);
      expect(calls).toEqual(['rateLimit']);
    });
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
    const first = counterEnv();
    const second = counterEnv();
    await readBudget(first.env).store('key', { n: 1 });
    expect(await readBudget(first.env).begin(1, 'rest', 'key')).toMatchObject({ status: 'fresh' });
    expect(await readBudget(second.env).begin(1, 'rest', 'key')).toEqual({ status: 'granted' });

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

/**
 * A body that sends `first` and then never ends. `cancelled` counts cancels;
 * with `cancelHangs` the cancel itself never settles.
 */
function stalledBody(first: string, cancelHangs = false) {
  const state = { cancelled: 0 };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
    },
    async cancel() {
      state.cancelled++;
      if (cancelHangs) {
        await new Promise<never>(() => {});
      }
    },
  });
  return { stream, state };
}

describe('error body deadline', () => {
  it('gives up on a body still open after 2 s and cancels it', async () => {
    vi.useFakeTimers();
    const { stream, state } = stalledBody('Resource limit: ');
    let settled = false;
    const text = readBoundedText(new Response(stream, { status: 429 }), 1024).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(ERROR_BODY_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await text).toBeUndefined();
    expect(state.cancelled).toBe(1);
  });

  it('does not wait for a cancel that never settles', async () => {
    vi.useFakeTimers();
    const { stream } = stalledBody('x', true);
    const text = readBoundedText(new Response(stream), 1024);
    await vi.advanceTimersByTimeAsync(ERROR_BODY_TIMEOUT_MS);
    expect(await text).toBeUndefined();
  });

  it('still reads a body that ends in time', async () => {
    vi.useFakeTimers();
    expect(await readBoundedText(new Response('short'), 1024)).toBe('short');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a stalled Analytics Engine body as unclassified', async () => {
    vi.useFakeTimers();
    const { stream } = stalledBody('Resource limit: Your query timed out.', true);
    const message = analyticsEngineQueryLimit(new Response(stream, { status: 429 }));
    await vi.advanceTimersByTimeAsync(ERROR_BODY_TIMEOUT_MS);
    expect(await message).toBeUndefined();
  });

  it('records a full block and throws on a stalled Analytics Engine 429', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { env, calls } = counterEnv();
    const budget = readBudget(env);
    const { stream } = stalledBody('Resource limit: ', true);

    const error = budget
      .checkAnalyticsResponse(
        new Response(stream, { status: 429, headers: { 'Retry-After': '42' } }),
      )
      .catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(ERROR_BODY_TIMEOUT_MS);

    const caught = await error;
    expect(caught).toBeInstanceOf(PlatformBusyError);
    expect((caught as PlatformBusyError).retryAfterSeconds).toBe(42);
    expect(calls).toEqual(['rateLimit']);
    expect(await budget.begin(1)).toMatchObject({ status: 'refused', retryAfterSeconds: 42 });
  });
});

describe('busyBody', () => {
  it('rounds the wait up to whole minutes', () => {
    expect(busyBody(30)).toEqual({
      error: 'platform_busy',
      message: 'The platform is busy right now. Try again in about a minute.',
      retryAfterSeconds: 30,
    });
    expect(busyBody(60).message).toContain('about a minute');
    expect(busyBody(61).message).toContain('about 2 minutes');
    expect(busyBody(300).message).toContain('about 5 minutes');
  });
});

describe('scheduled reads', () => {
  it('take the scheduled window through the counter and leave the user window whole', async () => {
    const { env } = counterEnv();
    const budget = readBudget(env);
    for (let index = 0; index < 60; index++) {
      expect(await budget.beginScheduled(1, 60)).toEqual({ status: 'granted' });
    }
    expect(await budget.beginScheduled(1, 60)).toMatchObject({ status: 'refused' });
    // The user window still grants its full 300 units.
    expect(await budget.begin(300)).toEqual({ status: 'granted' });
  });

  it('a 429 seen by a scheduled read blocks user reads in the counter, and the reverse', async () => {
    const counterRead = (data: Map<string, unknown>, kind: 'rest' | 'scheduled') =>
      beginRead(
        {
          get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
          put: async () => {},
          delete: async () => true,
        },
        { units: 1, kind },
        Date.now(),
      );
    const scheduled = counterEnv();
    await expect(
      readBudget(scheduled.env).checkAnalyticsResponse(
        new Response('rate limited', { status: 429, headers: { 'Retry-After': '120' } }),
      ),
    ).rejects.toBeInstanceOf(PlatformBusyError);
    expect(await counterRead(scheduled.data, 'rest')).toMatchObject({
      status: 'refused',
      blocked: true,
    });
    const user = counterEnv();
    await readBudget(user.env).rateLimited(120);
    expect(await counterRead(user.data, 'scheduled')).toMatchObject({
      status: 'refused',
      blocked: true,
    });
    expect(await readBudget(user.env).beginScheduled(1)).toMatchObject({ status: 'refused' });
  });
});
