/**
 * One platform-wide budget for user-triggered Cloudflare reads.
 *
 * Every Cloudflare REST and GraphQL call uses the one `CF_API_TOKEN`, and
 * Cloudflare allows that token 1,200 calls per 5 minutes. Going over blocks
 * the token for about 5 minutes, deploys included. So reads that a person
 * triggers (dashboard pages, CLI commands, operator reads) share a sliding
 * window of 300 units per 300 s (GraphQL at most 30 of them, custom report
 * previews at most 100). The other 900 stay for deploys and background work.
 *
 * Maintainer rules:
 * - A new user-triggered Cloudflare read must take the budget: call
 *   `readBudgetFor(context).spend(units)` (or `begin`) before it, and pass its
 *   response to `checkResponse` so a Cloudflare 429 blocks every capped read.
 *   A GraphQL `budget` error goes to `graphqlRateLimited`: it is GraphQL's
 *   own limit, so it blocks only GraphQL reads. The GraphQL endpoint also
 *   answers 429 for that and for too-large queries, so its responses go
 *   through `checkGraphqlResponse` (`routes/usage.ts`), which reads the body
 *   first, instead of `checkResponse`. Analytics Engine SQL also answers 429
 *   when it rejects one query (memory, time, result size, its own queue), so
 *   its responses go through `checkAnalyticsResponse`, which reads the body
 *   first too.
 * - Deploy, rollback, provisioning, write, cron, Durable Object alarm, queue
 *   and scan paths must never take it. A refused deploy is worse than a
 *   rate-limited one.
 * - The Insights scheduler (`analytics/insights/scheduler.ts`) is the one
 *   alarm path that is capped: it takes `scheduled` units through
 *   `beginScheduled`, a separate window of 150 per 300 s (admin range
 *   50-300) carved from the 900-unit reserve. Scheduled units never reduce the
 *   300 user units, and a 429 from either side blocks both.
 * - Background readers (domain reconcile, token rotation, UsageCounter) stay
 *   uncapped and live in the 900-unit reserve. They do not report their 429s.
 *
 * State lives in one fixed-name instance of `SandboxConcurrencyCounter`
 * (`platform:` names cannot collide with its `account:<userId>` names). When
 * that RPC fails or takes over 2 s, the read is refused for 30 s (fail
 * closed): no Cloudflare call is made without the counter's grant. A
 * per-isolate cap would not bound the total, since every isolate would have
 * its own. Analytics then serves this isolate's last copy (up to 24 h old) as
 * stale; other reads take their soft path or answer 503 `platform_busy`.
 */

import type { Context } from 'hono';
import { apiError } from './api-error.ts';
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

type ReadBegin =
  | { status: 'granted' }
  | { status: 'fresh'; body: unknown; cachedAt: number }
  | { status: 'refused'; retryAfterSeconds: number; stale?: CachedBody };

type ReadRateLimited = { retryAfterSeconds: number; stale?: CachedBody };

export interface ReadBudget {
  /**
   * Ask for `units` Cloudflare calls of `kind`. With a `cacheKey`, a copy
   * younger than 60 s comes back as `fresh` and costs nothing, and a refusal
   * carries any copy younger than 24 h as `stale`. A grant with a `cacheKey`
   * holds that key until `store` (or 30 s): meanwhile other callers for it
   * are refused with a 5 s wait and any stale copy.
   */
  begin(units: number, kind?: ReadKind, cacheKey?: string): Promise<ReadBegin>;
  /**
   * Take `units` from the scheduled window (`scheduledLimit` per window, 150
   * when missing or outside 50..300). Never cached; a refusal carries no copy.
   */
  beginScheduled(units: number, scheduledLimit?: number): Promise<ReadBegin>;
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
   * Returns `response` unless it is a 429. A 429 records the block and throws
   * `PlatformBusyError`; its body is discarded.
   */
  checkResponse(response: Response): Promise<Response>;
  /**
   * `checkResponse` for Analytics Engine SQL. A 429 whose body is a
   * documented rejection of this one query blocks nothing: a 429 carrying
   * that message comes back, so the caller fails this read as it fails any
   * HTTP error. Any other 429 blocks every capped read and throws.
   */
  checkAnalyticsResponse(response: Response): Promise<Response>;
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
  error: 'platform_busy';
  message: string;
  retryAfterSeconds: number;
};

/** "about a minute" up to 60 s, else "about N minutes" (rounded up). */
function busyWait(retryAfterSeconds: number): string {
  if (retryAfterSeconds <= 60) {
    return 'about a minute';
  }
  return `about ${Math.ceil(retryAfterSeconds / 60)} minutes`;
}

export function busyBody(retryAfterSeconds: number): PlatformBusyBody {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return {
    error: 'platform_busy',
    message: `The platform is busy right now. Try again in ${busyWait(seconds)}.`,
    retryAfterSeconds: seconds,
  };
}

/** 503 `platform_busy` with `Retry-After`. 503 so older clients show the message. */
export function busyResponse(context: Context, retryAfterSeconds: number): Response {
  const { error, message, ...extra } = busyBody(retryAfterSeconds);
  const response = apiError(context, 503, error, message, extra);
  response.headers.set('Retry-After', String(extra.retryAfterSeconds));
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/** Cancels a body nobody will read. Best effort: a failed cancel changes nothing. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The stream is already errored or locked; there is nothing left to free.
  }
}

/**
 * How long an error body may take to arrive. Cloudflare sends its short 429
 * bodies (one line, or a small JSON object) with the headers, so a healthy
 * one is read in milliseconds. A body still open after this is treated as
 * unreadable, so a stalled stream cannot hold the request or keep a 429
 * from being recorded. It matches the 2 s the counter RPC is given.
 */
export const ERROR_BODY_TIMEOUT_MS = 2000;

/** Cancels the stream without waiting: a stalled body may never settle its cancel. */
function abandon(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  reader.cancel().catch(() => {
    // Nothing is left to free.
  });
}

/**
 * The body as text, or `undefined` when it is missing, larger than
 * `maxBytes` or not finished within `timeoutMs`. A body that is not read
 * to its end is cancelled without waiting.
 */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  timeoutMs: number = ERROR_BODY_TIMEOUT_MS,
): Promise<string | undefined> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (!reader) {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, timeoutMs);
  });
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') {
        abandon(reader);
        return undefined;
      }
      if (next.done) {
        break;
      }
      size += next.value.byteLength;
      if (size > maxBytes) {
        abandon(reader);
        return undefined;
      }
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Analytics Engine SQL 429 bodies (plain text) that reject one query, not
 * the token, compared exactly:
 * https://developers.cloudflare.com/api/resources/analytics_engine/subresources/sql/methods/query/
 * The queue message is Analytics Engine's own per-account concurrency limit.
 * It clears as queries finish and says nothing about the token's call limit,
 * so it fails the read like the documented 503 "Query timed out waiting in
 * queue" already does.
 */
const ANALYTICS_ENGINE_QUERY_LIMIT_MESSAGES: ReadonlySet<string> = new Set([
  'Resource limit: Your query requires too much memory. Try simplifying the query or narrowing the time range.',
  'Resource limit: Your query timed out. Try simplifying the query or narrowing the time range.',
  'Resource limit: Too many queries queued for this account. Please try again later.',
  'Resource limit: Your query result is too large. Try adding a LIMIT clause or narrowing your query.',
]);
/** An Analytics Engine error body is one short line; a larger 429 body is not read. */
const ANALYTICS_ENGINE_ERROR_BODY_MAX_BYTES = 16 * 1024;

/**
 * Reads an Analytics Engine 429 body. Returns its message when it is a
 * documented rejection of this one query, else `undefined` (any other, too
 * large, unreadable or stalled body, so the caller blocks every capped read).
 * Never throws, and returns within `ERROR_BODY_TIMEOUT_MS`.
 */
export async function analyticsEngineQueryLimit(response: Response): Promise<string | undefined> {
  let text: string | undefined;
  try {
    text = await readBoundedText(response, ANALYTICS_ENGINE_ERROR_BODY_MAX_BYTES);
  } catch {
    return undefined;
  }
  const message = text?.trim();
  return message !== undefined && ANALYTICS_ENGINE_QUERY_LIMIT_MESSAGES.has(message)
    ? message
    : undefined;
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

  async function begin(
    units: number,
    kind: ReadKind = 'rest',
    cacheKey?: string,
    scheduledLimit?: number,
  ): Promise<ReadBegin> {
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
        counter().beginCloudflareRead({
          units,
          kind,
          cacheKey,
          staleOnly: blocked,
          ...(scheduledLimit === undefined ? {} : { scheduledLimit }),
        }),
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

  /**
   * A confirmed 429: records the block, then throws. The body is discarded
   * without waiting, so a body that fails to cancel cannot lose the block.
   */
  async function blockOnRateLimit(response: Response): Promise<never> {
    const retryAfter = parseRetryAfter(
      response.headers.get('Retry-After'),
      DEFAULT_RATE_LIMIT_SECONDS,
    );
    void discardBody(response);
    const result = await recordBlock('all', retryAfter);
    throw new PlatformBusyError(result.retryAfterSeconds);
  }

  return {
    begin: async (units, kind, cacheKey) => begin(units, kind, cacheKey),
    beginScheduled: async (units, scheduledLimit) =>
      begin(units, 'scheduled', undefined, scheduledLimit),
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
      return blockOnRateLimit(response);
    },
    async checkAnalyticsResponse(response) {
      if (response.status !== 429) {
        return response;
      }
      const message = await analyticsEngineQueryLimit(response);
      if (message === undefined) {
        return blockOnRateLimit(response);
      }
      console.warn(`[cf-read-budget] Analytics Engine rejected one query: ${message}`);
      return new Response(message, {
        status: 429,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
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
