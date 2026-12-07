/**
 * One platform-wide budget for user-triggered Cloudflare reads.
 *
 * Every Cloudflare REST and GraphQL call uses the one `CF_API_TOKEN`, and
 * Cloudflare allows that token 1,200 calls per 5 minutes. Going over blocks
 * the token for about 5 minutes, deploys included. So reads that a person
 * triggers (dashboard pages, CLI commands, operator reads) share a sliding
 * window of 300 units per 300 s (GraphQL at most 30 of them). The other 900
 * stay for deploys and background work.
 *
 * Maintainer rules:
 * - A new user-triggered Cloudflare read must take the budget: call
 *   `readBudgetFor(context).spend(units)` (or `begin`) before it, and pass its
 *   response to `checkResponse` so a Cloudflare 429 blocks every capped read.
 *   A GraphQL `budget` error goes to `graphqlRateLimited`: it is GraphQL's
 *   own limit, so it blocks only GraphQL reads. The GraphQL endpoint also
 *   answers 429 for that and for too-large queries, so its responses go
 *   through `checkGraphqlResponse` (`routes/usage.ts`), which reads the body
 *   first, instead of `checkResponse`.
 * - Deploy, rollback, provisioning, write, cron, Durable Object alarm, queue
 *   and scan paths must never take it. A refused deploy is worse than a
 *   rate-limited one.
 * - Background readers (domain reconcile, token rotation, UsageCounter) stay
 *   uncapped and live in the 900-unit reserve. They do not report their 429s.
 *
 * State lives in one fixed-name instance of `SandboxConcurrencyCounter`
 * (`platform:` names cannot collide with its `account:<userId>` names). When
 * that RPC fails or takes over 2 s, the read is refused for 30 s (fail
 * closed): no Cloudflare call is made without the counter's grant. A
 * per-isolate cap would not bound the total, since every isolate would have
 * its own. Analytics then serves this isolate's last copy (up to 24 h old) as
 * stale; other reads take their soft path or answer 503 `platform busy`.
 */

import type { Context } from 'hono';
import {
  DEFAULT_RATE_LIMIT_SECONDS,
  CACHE_FRESH_MS,
  CACHE_STALE_MS,
  clampRetryAfter,
} from './cloudflare-read-budget-store.ts';
import type {
  BeginReadInput,
  BeginReadResult,
  CachedCopy,
  RateLimitResult,
  RateLimitScope,
  ReadKind,
} from './cloudflare-read-budget-store.ts';
import { isDevBypass } from './env.ts';
import type { ApiEnv } from './env.ts';
import { parseRetryAfter } from './retry-after.ts';

export type { ReadKind } from './cloudflare-read-budget-store.ts';

/** The fixed counter instance. `platform:` never collides with `account:<userId>`. */
export const READ_BUDGET_COUNTER_NAME = 'platform:cloudflare-read-budget';
const RPC_TIMEOUT_MS = 2000;
/**
 * Wait sent while the counter cannot be reached. A counter outage (a rollout
 * restarting the instance, an overloaded object) usually heals within
 * seconds, so a short wait brings clients back soon, and the CLI's busy
 * messages still say "about a minute". It is only a hint: nothing is
 * remembered, and the next request asks the counter again.
 */
export const COUNTER_DOWN_RETRY_SECONDS = 30;
const MEMORY_MAX_ENTRIES = 100;

export type ReadBudgetEnv = Pick<
  ApiEnv['Bindings'],
  'SANDBOX_CONCURRENCY_COUNTER' | 'DEV_AUTH_BYPASS'
> & { PLATFORM_ENV?: string };

/** A cached response body, already parsed. */
export type CachedBody = Readonly<{ body: unknown; cachedAt: number }>;

export type ReadBegin =
  | { status: 'granted' }
  | { status: 'fresh'; body: unknown; cachedAt: number }
  | { status: 'refused'; retryAfterSeconds: number; stale?: CachedBody };

export type ReadRateLimited = { retryAfterSeconds: number; stale?: CachedBody };

export interface ReadBudget {
  /**
   * Ask for `units` Cloudflare calls of `kind`. With a `cacheKey`, a copy
   * younger than 60 s comes back as `fresh` and costs nothing, and a refusal
   * carries any copy younger than 24 h as `stale`.
   */
  begin(units: number, kind?: ReadKind, cacheKey?: string): Promise<ReadBegin>;
  /** `begin` without a cache. Throws `PlatformBusyError` when refused. */
  spend(units: number, kind?: ReadKind): Promise<void>;
  /** Cloudflare answered 429: block every capped read for `retryAfterSeconds` (300 if missing). */
  rateLimited(retryAfterSeconds?: number, cacheKey?: string): Promise<ReadRateLimited>;
  /**
   * Cloudflare GraphQL answered a `budget` error: block only GraphQL reads
   * for `retryAfterSeconds` (300 if missing). REST reads keep going.
   */
  graphqlRateLimited(retryAfterSeconds?: number): Promise<ReadRateLimited>;
  /**
   * Returns `response` unless it is a 429. A 429's body is discarded, the
   * block is recorded, and `PlatformBusyError` is thrown.
   */
  checkResponse(response: Response): Promise<Response>;
  /** Cache a JSON body under `cacheKey`. Runs after the response when it can. */
  store(cacheKey: string, body: unknown): Promise<void>;
}

/** A capped read was refused, or Cloudflare rate limited the token. */
export class PlatformBusyError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(`platform busy; retry after ${retryAfterSeconds} seconds`);
    this.name = 'PlatformBusyError';
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

export type PlatformBusyBody = {
  error: 'platform busy';
  message: string;
  retryAfterSeconds: number;
};

/** "about a minute" up to 60 s, else "about N minutes" (rounded up). */
export function busyWait(retryAfterSeconds: number): string {
  if (retryAfterSeconds <= 60) {
    return 'about a minute';
  }
  return `about ${Math.ceil(retryAfterSeconds / 60)} minutes`;
}

export function busyBody(retryAfterSeconds: number): PlatformBusyBody {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return {
    error: 'platform busy',
    message: `The platform is busy right now. Try again in ${busyWait(seconds)}.`,
    retryAfterSeconds: seconds,
  };
}

/** 503 `platform busy` with `Retry-After`. 503 so older clients show the message. */
export function busyResponse(context: Context, retryAfterSeconds: number): Response {
  const body = busyBody(retryAfterSeconds);
  return context.json(body, 503, {
    'Retry-After': String(body.retryAfterSeconds),
    'Cache-Control': 'no-store',
  });
}

/** The read-budget RPC methods of `SandboxConcurrencyCounter`. Results are plain data. */
interface ReadBudgetCounter {
  beginCloudflareRead(input: BeginReadInput): Promise<BeginReadResult>;
  /** A counter from before `scope` existed ignores it and blocks every read. */
  recordCloudflareRateLimit(
    retryAfterSeconds: number,
    cacheKey?: string,
    scope?: RateLimitScope,
  ): Promise<RateLimitResult>;
  storeAnalyticsCache(cacheKey: string, body: string): Promise<boolean>;
}

type IsolateState = {
  /** Epoch ms of a known Cloudflare 429 block; no RPC is needed to refuse. */
  blockedUntil: number;
  /** Epoch ms of a known GraphQL-only block; refuses GraphQL reads without an RPC. */
  graphqlBlockedUntil: number;
  /**
   * Copies this isolate stored or received, oldest first. Fresh for 60 s;
   * served as stale (up to 24 h) only while the counter cannot be reached.
   */
  memory: Map<string, CachedBody>;
};

/** One isolate state per counter binding, so test environments never share it. */
type IsolateKey = ApiEnv['Bindings']['SANDBOX_CONCURRENCY_COUNTER'] | Readonly<{ unbound: true }>;
const isolates = new WeakMap<IsolateKey, IsolateState>();
const NO_NAMESPACE: IsolateKey = { unbound: true };

function isolateState(key: IsolateKey): IsolateState {
  let state = isolates.get(key);
  if (!state) {
    state = { blockedUntil: 0, graphqlBlockedUntil: 0, memory: new Map() };
    isolates.set(key, state);
  }
  return state;
}

/** This isolate's copy younger than `maxAgeMs`. A copy past 24 h is dropped. */
function fromMemory(state: IsolateState, cacheKey: string, now: number, maxAgeMs: number) {
  const copy = state.memory.get(cacheKey);
  if (!copy) {
    return undefined;
  }
  const age = now - copy.cachedAt;
  if (age < 0 || age >= CACHE_STALE_MS) {
    state.memory.delete(cacheKey);
    return undefined;
  }
  return age < maxAgeMs ? copy : undefined;
}

function remember(state: IsolateState, cacheKey: string, copy: CachedBody): void {
  state.memory.delete(cacheKey);
  state.memory.set(cacheKey, copy);
  while (state.memory.size > MEMORY_MAX_ENTRIES) {
    const oldest = state.memory.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    state.memory.delete(oldest);
  }
}

function parseCopy(copy: CachedCopy | undefined): CachedBody | undefined {
  if (!copy) {
    return undefined;
  }
  try {
    return { body: JSON.parse(copy.body) as unknown, cachedAt: copy.cachedAt };
  } catch {
    return undefined;
  }
}

async function withTimeout<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Cloudflare read budget counter timed out'));
        }, RPC_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type WaitUntil = { waitUntil(promise: Promise<unknown>): void };

/** The budget for this request. `ctx` keeps cache writes running after the response. */
export function readBudget(env: ReadBudgetEnv, ctx?: WaitUntil): ReadBudget {
  const namespace = env.SANDBOX_CONCURRENCY_COUNTER as
    | ApiEnv['Bindings']['SANDBOX_CONCURRENCY_COUNTER']
    | undefined;
  const isolate = isolateState(namespace ?? NO_NAMESPACE);
  const bypass = isDevBypass(env);
  /** Set after an RPC failure, so this request does not write the cache. */
  let counterDown = false;

  function counter(): ReadBudgetCounter {
    if (!namespace) {
      throw new Error('SANDBOX_CONCURRENCY_COUNTER is not bound');
    }
    return namespace.get(namespace.idFromName(READ_BUDGET_COUNTER_NAME));
  }

  /** A refusal carrying this isolate's copy, if any, as stale. */
  function refusedLocally(retryAfterSeconds: number, cacheKey: string | undefined, now: number) {
    const stale =
      cacheKey === undefined ? undefined : fromMemory(isolate, cacheKey, now, CACHE_STALE_MS);
    return stale
      ? ({ status: 'refused', retryAfterSeconds, stale } satisfies ReadBegin)
      : ({ status: 'refused', retryAfterSeconds } satisfies ReadBegin);
  }

  async function begin(units: number, kind: ReadKind = 'rest', cacheKey?: string) {
    if (bypass) {
      return { status: 'granted' } satisfies ReadBegin;
    }
    const now = Date.now();
    if (cacheKey !== undefined) {
      const fresh = fromMemory(isolate, cacheKey, now, CACHE_FRESH_MS);
      if (fresh) {
        return { status: 'fresh', ...fresh } satisfies ReadBegin;
      }
    }
    const memoUntil =
      kind === 'graphql'
        ? Math.max(isolate.blockedUntil, isolate.graphqlBlockedUntil)
        : isolate.blockedUntil;
    const blocked = memoUntil > now;
    const memoWait = Math.max(1, Math.ceil((memoUntil - now) / 1000));
    if (blocked && cacheKey === undefined) {
      return { status: 'refused', retryAfterSeconds: memoWait } satisfies ReadBegin;
    }
    let result: BeginReadResult;
    try {
      result = await withTimeout(() =>
        counter().beginCloudflareRead({ units, kind, cacheKey, staleOnly: blocked }),
      );
    } catch (error) {
      // Fail closed: without the counter's grant, Cloudflare is not called.
      counterDown = true;
      console.warn('[cf-read-budget] counter unavailable, refusing the read', error);
      return refusedLocally(blocked ? memoWait : COUNTER_DOWN_RETRY_SECONDS, cacheKey, now);
    }
    if (result.status === 'granted') {
      return result;
    }
    if (result.status === 'fresh') {
      const copy = parseCopy(result.copy);
      if (copy) {
        if (cacheKey !== undefined) {
          remember(isolate, cacheKey, copy);
        }
        return { status: 'fresh', ...copy } satisfies ReadBegin;
      }
      // An unreadable copy: read again without the cache.
      return begin(units, kind);
    }
    let retryAfterSeconds = result.retryAfterSeconds;
    if (result.blocked) {
      // A counter from before GraphQL-only blocks sends no scope; its blocks stop every read.
      rememberBlock(result.blockScope === 'graphql' ? 'graphql' : 'all', now, retryAfterSeconds);
    }
    if (blocked) {
      retryAfterSeconds = Math.max(retryAfterSeconds, memoWait);
    }
    const stale = parseCopy(result.stale);
    return stale
      ? ({ status: 'refused', retryAfterSeconds, stale } satisfies ReadBegin)
      : ({ status: 'refused', retryAfterSeconds } satisfies ReadBegin);
  }

  /** Remember a block in this isolate, so the next read is refused without an RPC. */
  function rememberBlock(scope: RateLimitScope, now: number, seconds: number): void {
    const until = now + seconds * 1000;
    if (scope === 'graphql') {
      isolate.graphqlBlockedUntil = Math.max(isolate.graphqlBlockedUntil, until);
    } else {
      isolate.blockedUntil = Math.max(isolate.blockedUntil, until);
    }
  }

  async function recordBlock(
    scope: RateLimitScope,
    retryAfterSeconds?: number,
    cacheKey?: string,
  ): Promise<ReadRateLimited> {
    const seconds = clampRetryAfter(retryAfterSeconds);
    if (bypass) {
      return { retryAfterSeconds: seconds };
    }
    const now = Date.now();
    rememberBlock(scope, now, seconds);
    let result: RateLimitResult;
    try {
      result = await withTimeout(() =>
        counter().recordCloudflareRateLimit(seconds, cacheKey, scope),
      );
    } catch (error) {
      counterDown = true;
      console.warn('[cf-read-budget] could not record a Cloudflare rate limit', error);
      const local = refusedLocally(seconds, cacheKey, now);
      return 'stale' in local
        ? { retryAfterSeconds: seconds, stale: local.stale }
        : { retryAfterSeconds: seconds };
    }
    const stale = parseCopy(result.stale);
    return stale
      ? { retryAfterSeconds: result.retryAfterSeconds, stale }
      : { retryAfterSeconds: result.retryAfterSeconds };
  }

  return {
    begin,
    rateLimited: async (retryAfterSeconds, cacheKey) =>
      recordBlock('all', retryAfterSeconds, cacheKey),
    graphqlRateLimited: async (retryAfterSeconds) => recordBlock('graphql', retryAfterSeconds),
    async spend(units, kind = 'rest') {
      const result = await begin(units, kind);
      if (result.status === 'refused') {
        throw new PlatformBusyError(result.retryAfterSeconds);
      }
    },
    async checkResponse(response) {
      if (response.status !== 429) {
        return response;
      }
      const retryAfter = parseRetryAfter(
        response.headers.get('Retry-After'),
        DEFAULT_RATE_LIMIT_SECONDS,
      );
      await response.body?.cancel();
      const result = await recordBlock('all', retryAfter);
      throw new PlatformBusyError(result.retryAfterSeconds);
    },
    async store(cacheKey, body) {
      if (bypass) {
        return;
      }
      const now = Date.now();
      remember(isolate, cacheKey, { body, cachedAt: now });
      if (counterDown || !namespace) {
        return;
      }
      const work = (async () => {
        try {
          await withTimeout(() => counter().storeAnalyticsCache(cacheKey, JSON.stringify(body)));
        } catch (error) {
          console.warn('[cf-read-budget] could not store a cached copy', error);
        }
      })();
      if (ctx) {
        ctx.waitUntil(work);
        return;
      }
      await work;
    },
  };
}

/** `readBudget` for a Hono request; tests without an ExecutionContext await cache writes. */
export function readBudgetFor(context: Context<ApiEnv>): ReadBudget {
  let ctx: WaitUntil | undefined;
  try {
    ctx = context.executionCtx;
  } catch {
    ctx = undefined;
  }
  return readBudget(context.env, ctx);
}
