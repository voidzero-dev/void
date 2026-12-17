/**
 * `InsightsScheduler`: the single SQLite Durable Object that reads the newest
 * window from Analytics Engine for all projects at once and keeps the
 * `insight_core` rollups (design doc 0101 "scheduler").
 *
 *   hourly cron ── poke (capacity) ──▶ alarm at :02 :07 … (boundary + 2 min)
 *   gate: disabled / staging / sandbox-drain ─▶ look again in 10 min
 *   mark missed spans ─▶ lanes: CORE > SETTLE (bundle slot) > catch-up (≤20)
 *   each call: 1 `scheduled` unit ─▶ AE (25 s) ─▶ one Postgres transaction
 *   per shard ─▶ watermark moves only after the commit
 *
 * A shard with no rows opens no Postgres connection, and the capacity comes
 * with the hourly poke, so a quiet tick touches only Durable Object storage,
 * the platform-disabled KV flag and Analytics Engine.
 */
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '@void/platform';
import { DurableObject } from 'cloudflare:workers';
import { PlatformBusyError, readBoundedText, readBudget } from '../../cloudflare-read-budget.ts';
import type { ReadBudget } from '../../cloudflare-read-budget.ts';
import { createDb } from '../../db.ts';
import type { Db } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { getRequestsDataset, queryAnalyticsEngine } from '../../routes/usage.ts';
import {
  defaultInsightsCapacity,
  isSelfHostedPlatform,
  parseInsightsCapacity,
  ratelimitRemaining,
  tickCallCap,
} from './capacity.ts';
import type { InsightsCapacity } from './capacity.ts';
import { buildCoreQuery, parseCoreRows } from './core-query.ts';
import type { ShardRange } from './core-query.ts';
import { sumCoreRequests, writeCoreRows } from './core-writer.ts';
import {
  ALARM_LAG_MS,
  CATCH_UP_HORIZON_MS,
  CORE_OVERLAP_MS,
  DRIFT_ALARM_LAG_MS,
  HOUR_MS,
  addSpan,
  bundleSlot,
  coreDue,
  coreTierMs,
  newShard,
  newestChunk,
  nextTickAt,
  plannedCalls,
  plannedPeak,
  recentCalls,
  removeSpan,
  shardKey,
  slotOf,
  splitShard,
  tickBoundary,
  trimSpans,
} from './plan.ts';
import type { ShardState, Span } from './plan.ts';

/** An answer this large is not parsed; the shard splits (Phase 0 check 8: memory is the limit). */
export const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
/** Per Analytics Engine call. */
export const QUERY_TIMEOUT_MS = 25_000;
/** Queries in flight at once. */
const CONCURRENCY = 3;
/** While the platform is disabled or staged, the alarm looks again this often. */
const PAUSED_RECHECK_MS = 10 * 60_000;
/** A tick with a failed call runs again this soon, once per boundary. */
const RETRY_MS = 30_000;
/** A poke arms the alarm this soon when nothing is armed. */
const POKE_DELAY_MS = 50;
/** Drift above this for 3 settled hours in a row moves the alarm to boundary + 5 min. */
const DRIFT_LIMIT = 0.01;
const MAX_GAPS = 50;

const STATE_KEY = 'insights:state';
const CAPACITY_KEY = 'insights:capacity';

export type InsightsGap = Readonly<{ family: 'core' | 'settle'; from: number; to: number }>;

export type InsightsTickReport = {
  at: number;
  boundary: number;
  /** Analytics Engine calls this tick. */
  calls: number;
  /** Calls of this scheduler in the 310 s window, including this tick. */
  windowCalls: number;
  /** The busiest window of the hour by the plan. */
  plannedPeak: number;
  overSoftCap: boolean;
  /** Why the tick stopped early: the per-tick cap, the budget window, or a token 429. */
  held: 'cap' | 'budget' | 'blocked' | null;
  core: { ok: number; failed: number };
  settle: { ok: number; failed: number };
  catchUp: { ok: number; failed: number };
  rowsWritten: number;
  splits: number;
};

export type InsightsState = {
  version: 1;
  shards: Array<ShardState>;
  /** `[epoch ms, calls]` per tick, for the 310 s window. */
  calls: Array<[number, number]>;
  /** A token 429 stops the scheduler until then. */
  pausedUntil: number;
  /** The last `Ratelimit` header, for the admin meter. */
  ratelimit: { header: string; remaining: number | null; at: number } | null;
  gaps: Array<InsightsGap>;
  /** `[hour start, |settled − Σ5m| / settled]`, newest last. */
  drift: Array<[number, number]>;
  /** The boundary whose tick already used its one 30 s retry. */
  retriedBoundary: number | null;
  lastTick: InsightsTickReport | null;
};

export function emptyInsightsState(): InsightsState {
  return {
    version: 1,
    shards: [newShard({ lo: null, hi: null })],
    calls: [],
    pausedUntil: 0,
    ratelimit: null,
    gaps: [],
    drift: [],
    retriedBoundary: null,
    lastTick: null,
  };
}

/** What one Analytics Engine call came back with. */
export type InsightsAnswer =
  | {
      kind: 'ok';
      data: ReadonlyArray<unknown>;
      ratelimit: string | null;
      abrMultiplier: number | null;
    }
  /** Too much memory, too slow or too large: split the shard. */
  | { kind: 'split'; reason: string; ratelimit: string | null }
  /** Analytics Engine's own per-account queue is full. */
  | { kind: 'queue'; ratelimit: string | null }
  | { kind: 'failed'; reason: string; ratelimit: string | null };

export type InsightsTickDeps = Readonly<{
  now: number;
  state: InsightsState;
  capacity: InsightsCapacity;
  dataset: string;
  budget: Pick<ReadBudget, 'beginScheduled'>;
  /** One Analytics Engine call. Throws `PlatformBusyError` after a token 429. */
  query(sql: string): Promise<InsightsAnswer>;
  /** Opened only when a shard has rows to write. */
  db(): Db;
}>;

export type InsightsTickResult = Readonly<{
  state: InsightsState;
  report: InsightsTickReport;
  nextAlarm: number;
}>;

type Family = 'core' | 'settle';

type Job = Readonly<{
  family: Family;
  lane: 'core' | 'settle' | 'catchUp';
  range: ShardRange;
  span: Span;
  /** A split half runs once more in the same tick, never twice. */
  retry: boolean;
}>;

const OPEN_LOW = '';
const OPEN_HIGH = '\u{10FFFF}';

function contains(outer: ShardRange, inner: ShardRange): boolean {
  return (
    (inner.lo ?? OPEN_LOW) >= (outer.lo ?? OPEN_LOW) &&
    (inner.hi ?? OPEN_HIGH) <= (outer.hi ?? OPEN_HIGH)
  );
}

function cloneState(state: InsightsState): InsightsState {
  return structuredClone(state);
}

function driftLagMs(drift: ReadonlyArray<[number, number]>): number {
  const lastThree = drift.slice(-3);
  return lastThree.length === 3 && lastThree.every(([, ratio]) => ratio > DRIFT_LIMIT)
    ? DRIFT_ALARM_LAG_MS
    : ALARM_LAG_MS;
}

/** The alarm lag the scheduler uses now (2 min, or 5 min while SETTLE keeps drifting). */
export function insightsAlarmLag(state: Pick<InsightsState, 'drift'>): number {
  return driftLagMs(state.drift);
}

/** Records spans older than the catch-up horizon as gaps. */
function trimToHorizon(state: InsightsState, shard: ShardState, horizon: number): void {
  for (const family of ['core', 'settle'] as const) {
    const key = family === 'core' ? 'missingCore' : 'missingSettle';
    const { kept, dropped } = trimSpans(shard[key], horizon);
    shard[key] = kept;
    for (const [from, to] of dropped) {
      state.gaps.push({ family, from, to });
    }
  }
}

/**
 * Before any call: spans a lane should have covered but did not (a killed
 * alarm, a failed call) become catch-up work. The watermark then counts them
 * as handled, so they are recorded once.
 */
function markMissed(
  state: InsightsState,
  boundary: number,
  capacity: InsightsCapacity,
  horizon: number,
): void {
  const hourEnd = Math.floor(boundary / HOUR_MS) * HOUR_MS;
  const closedHour = hourEnd - HOUR_MS;
  const slot = slotOf(boundary);
  const count = state.shards.length;
  state.shards.forEach((shard, index) => {
    const ownSlot = bundleSlot(index, count, capacity.bundleSlots);
    const settleTarget = ownSlot < slot ? hourEnd : closedHour;
    if (shard.settleThrough !== null && shard.settleThrough < settleTarget) {
      const from = Math.max(shard.settleThrough, horizon);
      if (shard.settleThrough < from) {
        state.gaps.push({ family: 'settle', from: shard.settleThrough, to: from });
      }
      shard.missingSettle = addSpan(shard.missingSettle, [from, settleTarget]);
      shard.settleThrough = settleTarget;
    }
    if (coreDue(boundary, capacity)) {
      const coreFrom = boundary - coreTierMs(capacity) - CORE_OVERLAP_MS;
      if (shard.coreThrough !== null && shard.coreThrough < coreFrom) {
        const from = Math.max(shard.coreThrough, horizon);
        if (shard.coreThrough < from) {
          state.gaps.push({ family: 'core', from: shard.coreThrough, to: from });
        }
        shard.missingCore = addSpan(shard.missingCore, [from, coreFrom]);
        shard.coreThrough = coreFrom;
      }
    }
    trimToHorizon(state, shard, horizon);
  });
}

/** CORE for every shard that has not covered this boundary yet. */
function coreJobs(state: InsightsState, boundary: number, capacity: InsightsCapacity): Array<Job> {
  if (!coreDue(boundary, capacity)) {
    return [];
  }
  const from = boundary - coreTierMs(capacity) - CORE_OVERLAP_MS;
  return state.shards
    .filter((shard) => (shard.coreThrough ?? -Infinity) < boundary)
    .map((shard) => ({
      family: 'core',
      lane: 'core',
      range: { lo: shard.lo, hi: shard.hi },
      span: [from, boundary],
      retry: false,
    }));
}

/** SETTLE of the closed hour for the shards whose bundle slot this is. */
function settleJobs(
  state: InsightsState,
  boundary: number,
  capacity: InsightsCapacity,
): Array<Job> {
  const hourEnd = Math.floor(boundary / HOUR_MS) * HOUR_MS;
  const slot = slotOf(boundary);
  const count = state.shards.length;
  return state.shards
    .filter(
      (shard, index) =>
        bundleSlot(index, count, capacity.bundleSlots) === slot &&
        (shard.settleThrough ?? -Infinity) < hourEnd,
    )
    .map((shard) => ({
      family: 'settle',
      lane: 'settle',
      range: { lo: shard.lo, hi: shard.hi },
      span: [hourEnd - HOUR_MS, hourEnd],
      retry: false,
    }));
}

/** Catch-up chunks, newest first across shards and families, at most `limit`. */
function catchUpJobs(state: InsightsState, limit: number): Array<Job> {
  const candidates: Array<Job> = [];
  for (const shard of state.shards) {
    const range = { lo: shard.lo, hi: shard.hi };
    let core = shard.missingCore;
    let settle = shard.missingSettle;
    // Several chunks per shard when the backlog is long; each is a separate call.
    for (let round = 0; round < limit; round++) {
      const coreChunk = newestChunk(core);
      const settleChunk = newestChunk(settle);
      if (!coreChunk && !settleChunk) {
        break;
      }
      if (coreChunk) {
        candidates.push({ family: 'core', lane: 'catchUp', range, span: coreChunk, retry: false });
        core = removeSpan(core, coreChunk);
      }
      if (settleChunk) {
        candidates.push({
          family: 'settle',
          lane: 'catchUp',
          range,
          span: settleChunk,
          retry: false,
        });
        settle = removeSpan(settle, settleChunk);
      }
    }
  }
  return candidates.sort((left, right) => right.span[1] - left.span[1]).slice(0, limit);
}

/** Runs `worker` over `items`, `size` at a time, until `stopped()`. */
async function runPool<T>(
  items: ReadonlyArray<T>,
  size: number,
  stopped: () => boolean,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length && !stopped()) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

/**
 * One scheduler tick. Returns the new state, what happened and when to run
 * next. Throws only for a bug or a storage failure; a failed call or write
 * keeps the last good data and leaves the watermark where it was.
 */
export async function runInsightsTick(deps: InsightsTickDeps): Promise<InsightsTickResult> {
  const { now, capacity } = deps;
  const state = cloneState(deps.state);
  if (state.shards.length === 0) {
    state.shards = [newShard({ lo: null, hi: null })];
  }
  const lag = driftLagMs(state.drift);
  const boundary = tickBoundary(now, lag);
  const horizon = boundary - CATCH_UP_HORIZON_MS;
  const cap = tickCallCap(capacity, state.ratelimit?.remaining ?? null);
  const windowBefore = recentCalls(state.calls, now);
  const planned = plannedCalls(boundary, state.shards.length, capacity);
  const report: InsightsTickReport = {
    at: now,
    boundary,
    calls: 0,
    windowCalls: windowBefore,
    plannedPeak: plannedPeak(boundary, state.shards.length, capacity),
    overSoftCap: windowBefore + planned > capacity.insightsSoftCap,
    held: null,
    core: { ok: 0, failed: 0 },
    settle: { ok: 0, failed: 0 },
    catchUp: { ok: 0, failed: 0 },
    rowsWritten: 0,
    splits: 0,
  };
  if (report.overSoftCap) {
    console.warn('[insights] planned peak is over the soft cap', {
      windowCalls: windowBefore,
      planned,
      softCap: capacity.insightsSoftCap,
    });
  }

  markMissed(state, boundary, capacity, horizon);

  let db: Db | undefined;
  const openDb = () => {
    db ??= deps.db();
    return db;
  };
  let concurrency = CONCURRENCY;
  let failed = false;
  let blockedUntil = 0;
  const stopped = () => report.held !== null;

  const updateShards = (range: ShardRange, update: (shard: ShardState) => void) => {
    for (const shard of state.shards) {
      if (contains(range, shard)) {
        update(shard);
      }
    }
  };

  const split = (range: ShardRange): Array<ShardRange> => {
    const index = state.shards.findIndex((shard) => shardKey(shard) === shardKey(range));
    const halves = index < 0 ? null : splitShard(state.shards[index]);
    if (!halves) {
      console.error('[insights] a shard cannot be split further', { shard: shardKey(range) });
      return [];
    }
    state.shards.splice(index, 1, ...halves);
    report.splits++;
    return halves.map((half) => ({ lo: half.lo, hi: half.hi }));
  };

  const take = async (): Promise<boolean> => {
    if (report.calls >= cap.cap) {
      report.held ??= 'cap';
      return false;
    }
    report.calls++;
    const grant = await deps.budget.beginScheduled(1, capacity.scheduledWindow);
    if (grant.status !== 'granted') {
      report.calls--;
      report.held ??= 'budget';
      return false;
    }
    return true;
  };

  const settleDrift = async (span: Span, range: ShardRange, settled: number) => {
    const fiveMinute = await sumCoreRequests(openDb(), '5m', span[0], span[1], range);
    const ratio = settled > 0 ? Math.abs(settled - fiveMinute) / settled : 0;
    const entry = state.drift.find(([hour]) => hour === span[0]);
    if (entry) {
      entry[1] = Math.max(entry[1], ratio);
    } else {
      state.drift.push([span[0], ratio]);
      state.drift = state.drift.sort((left, right) => left[0] - right[0]).slice(-24);
    }
  };

  const runJob = async (job: Job): Promise<void> => {
    if (stopped() || !(await take())) {
      return;
    }
    const counter = report[job.lane];
    let answer: InsightsAnswer;
    try {
      answer = await deps.query(
        buildCoreQuery({
          dataset: deps.dataset,
          grainSeconds: job.family === 'core' ? 300 : 3600,
          from: new Date(job.span[0]),
          to: new Date(job.span[1]),
          shard: job.range,
        }),
      );
    } catch (error) {
      if (error instanceof PlatformBusyError) {
        blockedUntil = Math.max(blockedUntil, now + error.retryAfterSeconds * 1000);
        report.held = 'blocked';
        counter.failed++;
        return;
      }
      throw error;
    }
    if (answer.ratelimit) {
      state.ratelimit = {
        header: answer.ratelimit,
        remaining: ratelimitRemaining(answer.ratelimit),
        at: now,
      };
    }
    if (answer.kind === 'split') {
      console.warn('[insights] a shard answer was too big; splitting', {
        shard: shardKey(job.range),
        reason: answer.reason,
      });
      const halves = split(job.range);
      if (job.retry || halves.length === 0) {
        counter.failed++;
        failed = true;
        return;
      }
      for (const half of halves) {
        await runJob({ ...job, range: half, retry: true });
      }
      return;
    }
    if (answer.kind !== 'ok') {
      if (answer.kind === 'queue') {
        concurrency = 1;
      }
      console.warn('[insights] an Analytics Engine call failed', {
        family: job.family,
        shard: shardKey(job.range),
        reason: answer.kind === 'queue' ? 'queue' : answer.reason,
      });
      counter.failed++;
      failed = true;
      return;
    }
    const rows = parseCoreRows(answer.data);
    try {
      if (rows.length > 0) {
        report.rowsWritten += await writeCoreRows(
          openDb(),
          job.family === 'core' ? '5m' : '1h',
          rows,
        );
        if (job.lane === 'settle') {
          const settled = rows.reduce((sum, row) => sum + row.measures.requests, 0);
          await settleDrift(job.span, job.range, settled);
        }
      }
    } catch (error) {
      console.error('[insights] writing a shard failed', {
        family: job.family,
        shard: shardKey(job.range),
        error,
      });
      counter.failed++;
      failed = true;
      return;
    }
    // Committed: only now does the watermark move.
    const [from, to] = job.span;
    updateShards(job.range, (shard) => {
      if (job.lane === 'catchUp') {
        const key = job.family === 'core' ? 'missingCore' : 'missingSettle';
        shard[key] = removeSpan(shard[key], [from, to]);
      } else if (job.family === 'core') {
        shard.coreThrough = Math.max(shard.coreThrough ?? to, to);
        shard.lastRows = rows.length;
      } else {
        shard.settleThrough = Math.max(shard.settleThrough ?? to, to);
      }
    });
    counter.ok++;
    if (answer.abrMultiplier !== null && answer.abrMultiplier > 1) {
      // Read-time sampling blurs small projects; a smaller shard reads them exactly next time.
      split(job.range);
    }
  };

  // Settle jobs are planned after CORE, so they see any shard CORE split.
  await runPool(coreJobs(state, boundary, capacity), concurrency, stopped, runJob);
  await runPool(settleJobs(state, boundary, capacity), concurrency, stopped, runJob);
  // Catch-up only from what is left: never past the soft cap, never on a low Ratelimit.
  if (!stopped() && !cap.skipLowLanes) {
    const room = Math.min(
      capacity.catchupPer5Min,
      cap.cap - report.calls,
      capacity.insightsSoftCap - (windowBefore + report.calls),
    );
    if (room > 0) {
      await runPool(catchUpJobs(state, room), 1, stopped, runJob);
    }
  }

  if (report.calls > 0) {
    state.calls.push([now, report.calls]);
  }
  state.calls = state.calls.filter(([at]) => at > now - HOUR_MS);
  state.gaps = state.gaps.slice(-MAX_GAPS);
  report.windowCalls = windowBefore + report.calls;
  if (blockedUntil > 0) {
    state.pausedUntil = Math.max(state.pausedUntil, blockedUntil);
  }
  state.lastTick = report;

  const nextLag = driftLagMs(state.drift);
  let nextAlarm = nextTickAt(now, nextLag);
  if (blockedUntil > 0) {
    nextAlarm = Math.max(nextAlarm, blockedUntil);
  } else if ((failed || report.held === 'budget') && state.retriedBoundary !== boundary) {
    state.retriedBoundary = boundary;
    nextAlarm = Math.min(nextAlarm, now + RETRY_MS);
  }
  return { state, report, nextAlarm };
}

// ---------------------------------------------------------------------------
// Analytics Engine through the shared counter.
// ---------------------------------------------------------------------------

const QUEUE_MESSAGE = 'Too many queries queued';

/**
 * One scheduled Analytics Engine call. A token 429 records the block for
 * every capped read and throws `PlatformBusyError`; the documented one-query
 * 429s come back as `split` (memory, time, too large) or `queue`.
 */
export async function queryInsightsAnalytics(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>,
  budget: Pick<ReadBudget, 'checkAnalyticsResponse'>,
  sql: string,
): Promise<InsightsAnswer> {
  let response: Response;
  try {
    response = await queryAnalyticsEngine(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      sql,
      AbortSignal.timeout(QUERY_TIMEOUT_MS),
    );
  } catch (error) {
    return { kind: 'failed', reason: String(error), ratelimit: null };
  }
  response = await budget.checkAnalyticsResponse(response);
  const ratelimit = response.headers.get('ratelimit');
  if (response.status === 429) {
    const message = (await readBoundedText(response, 16 * 1024)) ?? '';
    return message.includes(QUEUE_MESSAGE)
      ? { kind: 'queue', ratelimit }
      : { kind: 'split', reason: message, ratelimit };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { kind: 'failed', reason: `http_${response.status}`, ratelimit };
  }
  const text = await readBoundedText(response, MAX_ANSWER_BYTES, QUERY_TIMEOUT_MS);
  if (text === undefined) {
    return { kind: 'split', reason: 'answer over 16 MiB or too slow', ratelimit };
  }
  let data: unknown;
  try {
    data = (JSON.parse(text) as { data?: unknown }).data;
  } catch {
    return { kind: 'failed', reason: 'invalid JSON', ratelimit };
  }
  if (!Array.isArray(data)) {
    return { kind: 'failed', reason: 'no data array', ratelimit };
  }
  const multiplier = Number(response.headers.get('x-abr-multiplier'));
  return {
    kind: 'ok',
    data,
    ratelimit,
    abrMultiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : null,
  };
}

/** The same stop as the cron: a disabled or staged platform reads nothing. */
async function insightsWorkPaused(env: ApiEnv['Bindings']): Promise<boolean> {
  return (
    env.PLATFORM_TRAFFIC_STATE === 'staging' ||
    env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
    (Boolean(env.PLATFORM_INSTALLATION_ID) &&
      (await env.ROUTING.get(PLATFORM_DISABLED_KEY)) === PLATFORM_DISABLED_VALUE)
  );
}

/** The singleton stub. */
export function insightsScheduler(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>,
): DurableObjectStub<InsightsScheduler> | null {
  const namespace = env.INSIGHTS_SCHEDULER;
  return namespace ? namespace.get(namespace.idFromName('global')) : null;
}

/**
 * Hands the capacity to the scheduler and makes sure its alarm is armed. The
 * hourly cron calls it as the backstop for a killed alarm. Best effort.
 */
export async function pokeInsightsScheduler(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>,
  capacity?: InsightsCapacity,
): Promise<void> {
  const stub = insightsScheduler(env);
  if (!stub) {
    return;
  }
  const response = await stub.fetch('https://insights-scheduler/poke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(capacity ? { capacity } : {}),
  });
  await response.body?.cancel();
}

/**
 * Singleton DO (`idFromName('global')`) that runs the Insights jobs. It ships
 * on every install; it reads nothing while the platform is disabled or staged.
 */
export class InsightsScheduler extends DurableObject<ApiEnv['Bindings']> {
  private selfHosted(): boolean {
    return isSelfHostedPlatform(this.env);
  }

  private async capacity(): Promise<InsightsCapacity> {
    const stored = await this.ctx.storage.get<unknown>(CAPACITY_KEY);
    return stored === undefined
      ? defaultInsightsCapacity(this.selfHosted())
      : parseInsightsCapacity(stored, this.selfHosted());
  }

  private async state(): Promise<InsightsState> {
    const stored = await this.ctx.storage.get<InsightsState>(STATE_KEY);
    return stored?.version === 1 ? stored : emptyInsightsState();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/poke') {
      const body = await request.json().catch(() => null);
      if (typeof body === 'object' && body !== null && 'capacity' in body) {
        await this.ctx.storage.put(
          CAPACITY_KEY,
          parseInsightsCapacity(body.capacity, this.selfHosted()),
        );
      }
      const now = Date.now();
      const armed = await this.ctx.storage.getAlarm();
      // A missing alarm (a tick that failed every retry) runs now; a planned one is kept.
      if (armed === null) {
        await this.ctx.storage.setAlarm(now + POKE_DELAY_MS);
      }
      return Response.json({ ok: true });
    }
    if (request.method === 'GET' && url.pathname === '/status') {
      const state = await this.state();
      return Response.json({
        capacity: await this.capacity(),
        shards: state.shards.length,
        pausedUntil: state.pausedUntil,
        ratelimit: state.ratelimit,
        gaps: state.gaps,
        drift: state.drift,
        lastTick: state.lastTick,
      });
    }
    return new Response('not found', { status: 404 });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    if (await insightsWorkPaused(this.env)) {
      await this.ctx.storage.setAlarm(now + PAUSED_RECHECK_MS);
      return;
    }
    const capacity = await this.capacity();
    const state = await this.state();
    const lag = insightsAlarmLag(state);
    if (capacity.paused || !this.env.CF_ACCOUNT_ID || !this.env.CF_API_TOKEN) {
      await this.ctx.storage.setAlarm(nextTickAt(now, lag));
      return;
    }
    if (state.pausedUntil > now) {
      await this.ctx.storage.setAlarm(Math.max(state.pausedUntil, nextTickAt(now, lag)));
      return;
    }
    const budget = readBudget(this.env);
    try {
      const result = await runInsightsTick({
        now,
        state,
        capacity,
        dataset: getRequestsDataset(this.env),
        budget,
        query: (sql) => queryInsightsAnalytics(this.env, budget, sql),
        db: () => createDb(this.env.HYPERDRIVE.connectionString),
      });
      await this.ctx.storage.put(STATE_KEY, result.state);
      await this.ctx.storage.setAlarm(result.nextAlarm);
    } catch (error) {
      console.error('[insights] scheduler tick failed', error);
      await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    }
  }
}
