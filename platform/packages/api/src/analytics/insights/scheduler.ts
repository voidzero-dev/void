/**
 * `InsightsScheduler`: the single SQLite Durable Object that reads the newest
 * window from Analytics Engine for all projects at once and keeps the
 * Insights rollups (design doc 0101 "scheduler").
 *
 *   hourly cron ── poke (capacity) ──▶ alarm at :02 :07 … (boundary + 2 min)
 *   deploy live ── boost (project) ──┘
 *   gate: disabled / staging / sandbox-drain ─▶ look again in 10 min
 *   degrade ladder on the planned peak ─▶ mark missed spans ─▶ lanes:
 *     CORE > bundle (SETTLE + D1-D5, shard slot) > daily pass (hour 0 UTC)
 *     > fast provisional passes > new projects > deploy boost > catch-up/backfill
 *   each call: 1 `scheduled` unit ─▶ AE (25 s) ─▶ one Postgres transaction
 *   ─▶ watermark moves only after the commit
 *   then Postgres only: 30d/90d list rebuilds, daily prune
 *   minimal mode, every alarm until done (paused or not): strip stored path
 *   data and Tier 2 sensitive results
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
import { isProjectId } from '../../id.ts';
import { getRequestsDataset, queryAnalyticsEngine } from '../../routes/usage.ts';
import {
  clearSensitiveCustomReportResults,
  emptyTier2Counts,
  emptyTier2State,
  normalizeTier2State,
  runTier2Lane,
} from '../custom-reports/runner.ts';
import type { Tier2LaneCounts, Tier2State } from '../custom-reports/runner.ts';
import {
  defaultInsightsCapacity,
  isSelfHostedPlatform,
  parseInsightsCapacity,
  ratelimitRemaining,
  tickCallCap,
} from './capacity.ts';
import type { InsightTier, InsightsCapacity } from './capacity.ts';
import { buildCoreQuery, parseCoreRows } from './core-query.ts';
import type { CoreRow, ShardRange } from './core-query.ts';
import { sumCoreRequests, writeCoreRows } from './core-writer.ts';
import { DIMS_FAMILIES, MAX_IN_LIST, buildDimsQuery, parseDimsRows } from './dims-query.ts';
import type { DimsFamily } from './dims-query.ts';
import {
  CORE_RETENTION_MS,
  compactCoreDay,
  compactCoreRows,
  findNewProjects,
  pruneInsights,
  rebuildProjectLists,
  stripMinimalInsights,
  writeDimsRecords,
} from './dims-writer.ts';
import { computeInsightsFreshness } from './freshness.ts';
import { buildDims } from './lists.ts';
import {
  ALARM_LAG_MS,
  BACKFILL_DAYS,
  BOOST_WINDOW_MS,
  CATCH_UP_HORIZON_MS,
  CORE_OVERLAP_MS,
  DAY_JOB_CALLS,
  DAY_MS,
  DIMS_HOUR_CALLS,
  DRIFT_ALARM_LAG_MS,
  FAST_PASS_MS,
  HOUR_MS,
  NEW_PASS_CALLS,
  NEW_PROJECT_WINDOW_MS,
  addSpan,
  bundleSlot,
  coreDue,
  coreTierMs,
  dailySlot,
  degradeLadder,
  newShard,
  newestChunk,
  nextTickAt,
  normalizeShard,
  plannedCalls,
  plannedPeak,
  provisionalCheckpoint,
  recentCalls,
  removeSpan,
  shardKey,
  slotOf,
  splitShard,
  tickBoundary,
  trimSpans,
} from './plan.ts';
import type { FastGroup, ShardState, Span } from './plan.ts';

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
/** New projects tracked at once (2 IN lists), which keeps the stored state small. */
const MAX_NEW_PROJECTS = 2 * MAX_IN_LIST;
/** Boosts tracked at once. */
const MAX_BOOSTS = 100;
/** Boosts one owner may start per hour (plan "capacity"). */
export const BOOSTS_PER_OWNER_PER_HOUR = 2;
/** 30d/90d list rebuilds per tick, and per Postgres round. */
const LIST_PROJECTS_PER_TICK = 100;
const LIST_PROJECTS_PER_ROUND = 25;
/** Prune rounds per tick (each deletes up to 5,000 rows per grain). */
const PRUNE_ROUNDS_PER_TICK = 4;
/** A shard that cannot split raises a family's HAVING floor by this factor, from 2. */
const FLOOR_STEP = 4;

const STATE_KEY = 'insights:state';
const CAPACITY_KEY = 'insights:capacity';
/** The last Tier 2 poke (epoch ms), kept apart from the state so a tick never overwrites it. */
const TIER2_POKE_KEY = 'insights:tier2-poke';
/**
 * Admitted boosts the next tick has not taken yet. Kept apart from the state for the same
 * reason: a boost admitted while a tick waits on Analytics Engine must survive that tick.
 */
const BOOST_QUEUE_KEY = 'insights:boost-queue';
/** `true` once minimal mode's cleanup finished; reset when minimal mode is off. */
const MINIMAL_CLEANED_KEY = 'insights:minimal-cleaned';

export type InsightsGap = Readonly<{
  family: 'core' | 'settle' | 'dims';
  from: number;
  to: number;
}>;

type LaneCount = { ok: number; failed: number };

export type InsightsTickReport = {
  at: number;
  boundary: number;
  /** Analytics Engine calls this tick. */
  calls: number;
  /** Calls of this scheduler in the 310 s window, including this tick. */
  windowCalls: number;
  /** The busiest window of the hour by the plan (after the degrade ladder). */
  plannedPeak: number;
  overSoftCap: boolean;
  /** Why the tick stopped early: the per-tick cap, the budget window, or a token 429. */
  held: 'cap' | 'budget' | 'blocked' | null;
  core: LaneCount;
  settle: LaneCount;
  dims: LaneCount;
  daily: LaneCount;
  provisional: LaneCount;
  newProjects: LaneCount;
  boost: LaneCount;
  catchUp: LaneCount;
  /** Tier 2 custom reports: estimates and scheduled runs. */
  tier2: Tier2LaneCounts;
  rowsWritten: number;
  splits: number;
  /** Degrade ladder step (0 = none) and the tiers it left. */
  degradeStep: number;
  tiers: { core: InsightTier; d1d4: InsightTier; d5: InsightTier; bundleSlots: number };
};

export type InsightsBoost = {
  projectId: string;
  ownerId: string;
  startedAt: number;
  lastRunAt: number | null;
};

/** A 30d/90d rebuild still to do for a shard range after its daily pass. */
export type ListWork = {
  lo: string | null;
  hi: string | null;
  dayEnd: number;
  after: string | null;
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
  /** Projects whose first core row is under 2 h old. */
  newProjects: Array<{ id: string; firstSeen: number }>;
  boosts: Array<InsightsBoost>;
  /** `[owner, epoch ms]` of boosts started in the last hour. */
  boostLog: Array<[string, number]>;
  /** `[epoch ms, calls]` of boost calls, for the boost cap per window. */
  boostCalls: Array<[number, number]>;
  degradeStep: number;
  lists: Array<ListWork>;
  /** The UTC day start a daily pass finished for, which the prune follows. */
  pruneFor: number | null;
  /** The UTC day start whose prune finished. */
  pruneDay: number | null;
  /** Tier 2 lane: due time, round-robin cursor, its own call record and daily count. */
  tier2: Tier2State;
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
    newProjects: [],
    boosts: [],
    boostLog: [],
    boostCalls: [],
    degradeStep: 0,
    lists: [],
    pruneFor: null,
    pruneDay: null,
    tier2: emptyTier2State(),
  };
}

/** Fills fields a state stored by an older scheduler does not have. */
export function normalizeInsightsState(stored: Partial<InsightsState>): InsightsState {
  const state = { ...emptyInsightsState(), ...stored } as InsightsState;
  state.shards =
    Array.isArray(stored.shards) && stored.shards.length > 0
      ? stored.shards.map((shard) => normalizeShard(shard))
      : [newShard({ lo: null, hi: null })];
  state.tier2 = normalizeTier2State(stored.tier2);
  return state;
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
  /** `PLATFORM_RUNTIME_LOGS=minimal`: no path or referrer list is stored, and stored ones are stripped. */
  minimal?: boolean;
  budget: Pick<ReadBudget, 'beginScheduled'>;
  /** One Analytics Engine call. Throws `PlatformBusyError` after a token 429. */
  query(sql: string): Promise<InsightsAnswer>;
  /** Opened only when a shard has rows to write, or Postgres-only work is due. */
  db(): Db;
  /** The last Tier 2 poke (a route or the hourly cron); the lane reads Postgres after one. */
  tier2PokedAt?: number | null;
  /** Self-hosted installs take other default Tier 2 caps. */
  selfHosted?: boolean;
}>;

export type InsightsTickResult = Readonly<{
  state: InsightsState;
  report: InsightsTickReport;
  nextAlarm: number;
}>;

type Family = 'core' | 'settle' | 'coreDay' | DimsFamily;
type Lane =
  | 'core'
  | 'settle'
  | 'dims'
  | 'daily'
  | 'provisional'
  | 'newProjects'
  | 'boost'
  | 'catchUp';

type Job = Readonly<{
  family: Family;
  lane: Lane;
  /** The shard range, or `null` for a job over a list of projects. */
  range: ShardRange | null;
  projects: ReadonlyArray<string> | null;
  span: Span;
  /** DIMS: hourly K into a 1h row, or daily K into a 1d row. */
  scale: 'hourly' | 'daily';
  provisional: boolean;
  /** A split half runs once more in the same tick, never twice. */
  retry: boolean;
}>;

/** Calls that commit together: a shard's bundle DIMS, a daily pass, a backfilled day. */
type Group = Readonly<{
  lane: Lane;
  range: ShardRange | null;
  jobs: ReadonlyArray<Job>;
  /** Postgres work before the calls (the daily compaction). */
  before?: (db: () => Db) => Promise<void>;
  /** Every job committed for a shard inside `range`. */
  finish?: (shard: ShardState) => void;
  /** Every job committed (for every shard). */
  done?: () => void;
  /** Hears the rows of every committed call. */
  onRows?: (range: ShardRange | null, rows: number) => void;
}>;

const OPEN_LOW = '';
const OPEN_HIGH = '\u{10FFFF}';

function contains(outer: ShardRange, inner: ShardRange): boolean {
  return (
    (inner.lo ?? OPEN_LOW) >= (outer.lo ?? OPEN_LOW) &&
    (inner.hi ?? OPEN_HIGH) <= (outer.hi ?? OPEN_HIGH)
  );
}

function rangeOf(shard: ShardRange): ShardRange {
  return { lo: shard.lo, hi: shard.hi };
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

function dayStart(at: number): number {
  return Math.floor(at / DAY_MS) * DAY_MS;
}

function hourStart(at: number): number {
  return Math.floor(at / HOUR_MS) * HOUR_MS;
}

/** The hour a fast pass at `boundary` fills: the current one, or the closed one on the hour. */
function fastPassSpan(boundary: number): Span {
  const start = hourStart(boundary - 1);
  return [start, boundary];
}

/**
 * The catch-up horizon of a family, on its bucket edge. SETTLE and D1-D5 read
 * whole hours, so the hour the 5-minute horizon falls in is kept whole: a
 * clipped start cannot build a SETTLE query and would write a part hour as final.
 */
function horizonOf(family: InsightsGap['family'], horizon: number): number {
  return family === 'core' ? horizon : hourStart(horizon);
}

/** Records spans older than the catch-up horizon as gaps. */
function trimToHorizon(state: InsightsState, shard: ShardState, horizon: number): void {
  for (const [family, key] of [
    ['core', 'missingCore'],
    ['settle', 'missingSettle'],
    ['dims', 'missingDims'],
  ] as const) {
    const { kept, dropped } = trimSpans(shard[key], horizonOf(family, horizon));
    shard[key] = kept;
    for (const [from, to] of dropped) {
      state.gaps.push({ family, from, to });
    }
  }
}

/**
 * Before any call: spans a lane should have covered but did not (a killed
 * alarm, a failed call) become catch-up work. The watermark then counts them
 * as handled, so they are recorded once. A shard seen for the first time
 * queues the launch backfill of the last 90 closed days and the hourly
 * catch-up of today's earlier hours.
 */
function markMissed(
  state: InsightsState,
  boundary: number,
  capacity: InsightsCapacity,
  horizon: number,
): void {
  const hourEnd = hourStart(boundary);
  const closedHour = hourEnd - HOUR_MS;
  const slot = slotOf(boundary);
  const today = dayStart(boundary);
  const yesterday = today - DAY_MS;
  const oldestDay = today - BACKFILL_DAYS * DAY_MS;
  const count = state.shards.length;
  state.shards.forEach((shard, index) => {
    const ownSlot = bundleSlot(index, count, capacity.bundleSlots);
    const bundleTarget = ownSlot < slot ? hourEnd : closedHour;
    if (shard.dailyThrough === null) {
      // First sight: the launch backfill covers closed days, and the catch-up lane the
      // hours of today before the first bundle, so today's 1d row sums every hour.
      const firstHour = Math.min(today, closedHour);
      shard.settleThrough ??= firstHour;
      shard.dimsThrough ??= firstHour;
    }
    for (const [family, through, missing] of [
      ['settle', 'settleThrough', 'missingSettle'],
      ['dims', 'dimsThrough', 'missingDims'],
    ] as const) {
      const done = shard[through];
      if (done !== null && done < bundleTarget) {
        const from = Math.max(done, horizonOf(family, horizon));
        if (done < from) {
          state.gaps.push({ family, from: done, to: from });
        }
        shard[missing] = addSpan(shard[missing], [from, bundleTarget]);
        shard[through] = bundleTarget;
      }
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
    // Days: yesterday belongs to the daily pass during hour 0; anything older
    // (or yesterday once hour 0 is over) goes to the backfill lane.
    if (shard.dailyThrough === null) {
      shard.dailyThrough = today;
      shard.missingDays = addSpan(shard.missingDays, [oldestDay, today]);
    } else {
      const dailyTarget = boundary - today < HOUR_MS ? yesterday : today;
      if (shard.dailyThrough < dailyTarget) {
        shard.missingDays = addSpan(shard.missingDays, [
          Math.max(shard.dailyThrough, oldestDay),
          dailyTarget,
        ]);
        shard.dailyThrough = dailyTarget;
      }
    }
    shard.missingDays = trimSpans(shard.missingDays, oldestDay).kept;
    trimToHorizon(state, shard, horizon);
  });
}

/** The newest piece of at most `size` from sorted spans, aligned to `size` edges. */
function newestPiece(spans: ReadonlyArray<Span>, size: number): Span | null {
  const last = spans.at(-1);
  if (!last) {
    return null;
  }
  const end = last[1];
  const start = Math.max(last[0], Math.ceil(end / size) * size - size);
  return start < end ? [start, end] : null;
}

/** Runs `worker` over `items`, `size` at a time, until `stopped()`. */
async function runPool<T>(
  items: ReadonlyArray<T>,
  size: () => number,
  stopped: () => boolean,
  worker: (item: T) => Promise<boolean>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(size(), items.length) }, async (_, lane) => {
    while (next < items.length && !stopped() && lane < size()) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

function makeJob(
  fields: Omit<Job, 'retry' | 'projects' | 'provisional' | 'scale'> & Partial<Job>,
): Job {
  return {
    projects: null,
    provisional: false,
    scale: 'hourly',
    retry: false,
    ...fields,
  };
}

/** D1-D5 (or the given families) over one span. */
function dimsJobs(
  lane: Lane,
  range: ShardRange | null,
  span: Span,
  options: Partial<Pick<Job, 'scale' | 'provisional' | 'projects'>> & {
    families?: ReadonlyArray<DimsFamily>;
  } = {},
): Array<Job> {
  const { families = DIMS_FAMILIES, ...fields } = options;
  return families.map((family) => makeJob({ family, lane, range, span, ...fields }));
}

function laneCount(): LaneCount {
  return { ok: 0, failed: 0 };
}

/** Whether an answer has rows of more than one project (its `c_project` column). */
function holdsSeveralProjects(data: ReadonlyArray<unknown>): boolean {
  let first: unknown;
  for (const row of data) {
    const project = (row as { c_project?: unknown } | null)?.c_project;
    if (typeof project !== 'string') {
      continue;
    }
    if (first === undefined) {
      first = project;
    } else if (project !== first) {
      return true;
    }
  }
  return false;
}

/**
 * One scheduler tick. Returns the new state, what happened and when to run
 * next. Throws only for a bug or a storage failure; a failed call or write
 * keeps the last good data and leaves the watermark where it was.
 */
export async function runInsightsTick(deps: InsightsTickDeps): Promise<InsightsTickResult> {
  const { now } = deps;
  const minimal = deps.minimal === true;
  const state = normalizeInsightsState(structuredClone(deps.state));
  const lag = driftLagMs(state.drift);
  const boundary = tickBoundary(now, lag);
  const horizon = boundary - CATCH_UP_HORIZON_MS;
  const today = dayStart(boundary);
  const ladder = degradeLadder(deps.capacity, state.shards.length);
  const capacity = ladder.capacity;
  state.degradeStep = ladder.step;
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
    core: laneCount(),
    settle: laneCount(),
    dims: laneCount(),
    daily: laneCount(),
    provisional: laneCount(),
    newProjects: laneCount(),
    boost: laneCount(),
    catchUp: laneCount(),
    tier2: emptyTier2Counts(),
    rowsWritten: 0,
    splits: 0,
    degradeStep: ladder.step,
    tiers: {
      core: capacity.coreTier,
      d1d4: capacity.dimsTier.d1d4,
      d5: capacity.dimsTier.d5,
      bundleSlots: capacity.bundleSlots,
    },
  };
  if (ladder.step > 0) {
    console.warn('[insights] planned peak is over the soft cap; degraded', {
      step: ladder.step,
      peak: ladder.peak,
      softCap: capacity.insightsSoftCap,
    });
  }
  if (report.overSoftCap) {
    console.warn('[insights] this window is over the soft cap', {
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

  const split = (range: ShardRange): Array<ShardRange> => {
    const index = state.shards.findIndex((shard) => shardKey(shard) === shardKey(range));
    const halves = index < 0 ? null : splitShard(state.shards[index]);
    if (!halves) {
      return [];
    }
    state.shards.splice(index, 1, ...halves);
    report.splits++;
    return halves.map(rangeOf);
  };

  const shardAt = (range: ShardRange): ShardState | undefined =>
    state.shards.find((shard) => shardKey(shard) === shardKey(range));

  /** The HAVING floor a DIMS job of this shard and scale runs with. */
  const floorOf = (target: Job): number =>
    target.range ? (shardAt(target.range)?.floors[`${target.family}:${target.scale}`] ?? 0) : 0;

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

  const noteNewProjects = async (rows: ReadonlyArray<CoreRow>) => {
    const known = new Set(state.newProjects.map((entry) => entry.id));
    const ids = [...new Set(rows.map((row) => row.projectId))].filter((id) => !known.has(id));
    if (ids.length === 0) {
      return;
    }
    const found = await findNewProjects(openDb(), ids, boundary - NEW_PROJECT_WINDOW_MS);
    state.newProjects = [...state.newProjects, ...found]
      .sort((left, right) => left.firstSeen - right.firstSeen)
      .slice(-MAX_NEW_PROJECTS);
  };

  const queryFor = (job: Job): string => {
    const from = new Date(job.span[0]);
    const to = new Date(job.span[1]);
    if (job.family === 'core' || job.family === 'settle' || job.family === 'coreDay') {
      if (!job.range) {
        throw new TypeError('a CORE query needs a shard range');
      }
      return buildCoreQuery({
        dataset: deps.dataset,
        grainSeconds: job.family === 'core' ? 300 : 3600,
        from,
        to,
        shard: job.range,
      });
    }
    return buildDimsQuery({
      dataset: deps.dataset,
      family: job.family,
      from,
      to,
      target: job.range ? { shard: job.range } : { projects: job.projects ?? [] },
      minCount: floorOf(job),
    });
  };

  /** Parses and writes one answer. Returns the rows it read. */
  const write = async (job: Job, data: ReadonlyArray<unknown>): Promise<number> => {
    if (job.family === 'core' || job.family === 'settle') {
      const rows = parseCoreRows(data);
      if (rows.length === 0) {
        return 0;
      }
      report.rowsWritten += await writeCoreRows(
        openDb(),
        job.family === 'core' ? '5m' : '1h',
        rows,
      );
      if (job.lane === 'settle' && job.range) {
        const settled = rows.reduce((sum, row) => sum + row.measures.requests, 0);
        await settleDrift(job.span, job.range, settled);
      }
      if (job.family === 'settle' && job.lane === 'catchUp' && job.range) {
        // Late hours of a day the daily job already compacted: compact it again.
        const range = job.range;
        const dailyThrough =
          state.shards.find((shard) => contains(range, shard))?.dailyThrough ?? null;
        for (let day = dayStart(job.span[0]); day < job.span[1]; day += DAY_MS) {
          if (dailyThrough !== null && day + DAY_MS <= dailyThrough) {
            report.rowsWritten += await compactCoreDay(openDb(), day, job.range);
          }
        }
      }
      if (job.lane === 'core' && boundary % FAST_PASS_MS === 0) {
        await noteNewProjects(rows);
      }
      return rows.length;
    }
    if (job.family === 'coreDay') {
      const rows = parseCoreRows(data);
      if (rows.length === 0) {
        return 0;
      }
      const recent = rows.filter((row) => row.bucketStart >= now - CORE_RETENTION_MS['1h']);
      if (recent.length > 0) {
        report.rowsWritten += await writeCoreRows(openDb(), '1h', recent);
      }
      report.rowsWritten += await writeCoreRows(openDb(), '1d', compactCoreRows(rows, job.span[0]));
      return rows.length;
    }
    const rows = parseDimsRows(job.family, data);
    if (rows.length === 0) {
      return 0;
    }
    const minCount = floorOf(job);
    const records = buildDims(job.family, rows, { scale: job.scale, minimal, minCount });
    report.rowsWritten += await writeDimsRecords(
      openDb(),
      {
        grain: job.scale === 'daily' ? '1d' : '1h',
        bucketStart: job.scale === 'daily' ? dayStart(job.span[0]) : hourStart(job.span[0]),
        provisional: job.provisional,
        source: job.scale === 'daily' ? 'daily_pass' : 'hourly',
      },
      records.values(),
    );
    return rows.length;
  };

  /** Runs one call (and its split halves); `onCommit` hears every committed range. */
  const execute = async (
    job: Job,
    onCommit: (range: ShardRange | null, rows: number) => void,
  ): Promise<void> => {
    if (stopped()) {
      return;
    }
    const counter = report[job.lane];
    let sql: string;
    try {
      sql = queryFor(job);
    } catch (error) {
      // A bug in one job's span or target: it fails alone, before it takes a unit, and the
      // tick still saves what the other jobs committed.
      console.error('[insights] a query could not be built', {
        family: job.family,
        lane: job.lane,
        span: job.span,
        error,
      });
      counter.failed++;
      failed = true;
      return;
    }
    if (!(await take())) {
      return;
    }
    let answer: InsightsAnswer;
    try {
      answer = await deps.query(sql);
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
      console.warn('[insights] an answer was too big', {
        family: job.family,
        shard: job.range ? shardKey(job.range) : 'projects',
        reason: answer.reason,
      });
      const halves = job.range ? split(job.range) : [];
      if (job.retry || (halves.length === 0 && !job.range)) {
        counter.failed++;
        failed = true;
        return;
      }
      if (halves.length === 0) {
        // One prefix wide and still too big: a DIMS family drops its smallest groups.
        const shard = job.range ? shardAt(job.range) : undefined;
        if (
          !shard ||
          job.family === 'core' ||
          job.family === 'settle' ||
          job.family === 'coreDay'
        ) {
          console.error('[insights] a shard cannot be split further', {
            shard: job.range ? shardKey(job.range) : null,
          });
          counter.failed++;
          failed = true;
          return;
        }
        const floorKey = `${job.family}:${job.scale}`;
        shard.floors[floorKey] = Math.max(2, (shard.floors[floorKey] ?? 0) * FLOOR_STEP);
        await execute({ ...job, retry: true }, onCommit);
        return;
      }
      for (const half of halves) {
        await execute({ ...job, range: half, retry: true }, onCommit);
      }
      return;
    }
    if (answer.kind !== 'ok') {
      if (answer.kind === 'queue') {
        concurrency = 1;
      }
      console.warn('[insights] an Analytics Engine call failed', {
        family: job.family,
        shard: job.range ? shardKey(job.range) : 'projects',
        reason: answer.kind === 'queue' ? 'queue' : answer.reason,
      });
      counter.failed++;
      failed = true;
      return;
    }
    let rows: number;
    try {
      rows = await write(job, answer.data);
    } catch (error) {
      console.error('[insights] writing a shard failed', {
        family: job.family,
        shard: job.range ? shardKey(job.range) : 'projects',
        error,
      });
      counter.failed++;
      failed = true;
      return;
    }
    // Committed: only now may a watermark move.
    onCommit(job.range, rows);
    counter.ok++;
    if (
      job.range &&
      answer.abrMultiplier !== null &&
      answer.abrMultiplier > 1 &&
      holdsSeveralProjects(answer.data)
    ) {
      // Read-time sampling blurs small projects; a smaller shard reads them exactly next time.
      // One busy project alone is sampled however small its shard, so it is not split.
      split(job.range);
    }
  };

  const runGroup = async (group: Group): Promise<boolean> => {
    if (stopped()) {
      return false;
    }
    if (group.before) {
      try {
        await group.before(openDb);
      } catch (error) {
        console.error('[insights] Postgres work before a group failed', {
          lane: group.lane,
          error,
        });
        report[group.lane].failed++;
        failed = true;
        return false;
      }
    }
    const committed: Array<{ family: Family; range: ShardRange | null }> = [];
    for (const job of group.jobs) {
      if (stopped()) {
        break;
      }
      await execute(job, (range, rows) => {
        committed.push({ family: job.family, range });
        group.onRows?.(range, rows);
      });
    }
    const covered = (family: Family, shard: ShardRange | null) =>
      committed.some(
        (entry) =>
          entry.family === family &&
          (shard === null || (entry.range !== null && contains(entry.range, shard))),
      );
    if (group.range === null) {
      const all = group.jobs.every((job) => covered(job.family, null));
      if (all) {
        group.done?.();
      }
      return all;
    }
    let all = true;
    for (const shard of state.shards) {
      if (!contains(group.range, shard)) {
        continue;
      }
      if (group.jobs.every((job) => covered(job.family, shard))) {
        group.finish?.(shard);
      } else {
        all = false;
      }
    }
    if (all) {
      group.done?.();
    }
    return all;
  };

  const queueLists = (shard: ShardRange, dayEnd: number) => {
    state.lists = state.lists.filter((work) => !(work.dayEnd <= dayEnd && contains(shard, work)));
    state.lists.push({ lo: shard.lo, hi: shard.hi, dayEnd, after: null });
  };

  // --- CORE ---------------------------------------------------------------
  const coreGroups: Array<Group> = coreDue(boundary, capacity)
    ? state.shards
        .filter((shard) => (shard.coreThrough ?? -Infinity) < boundary)
        .map((shard) => {
          const span: Span = [boundary - coreTierMs(capacity) - CORE_OVERLAP_MS, boundary];
          return {
            lane: 'core',
            range: rangeOf(shard),
            jobs: [makeJob({ family: 'core', lane: 'core', range: rangeOf(shard), span })],
            finish: (target) => {
              target.coreThrough = Math.max(target.coreThrough ?? boundary, boundary);
            },
            onRows: (committed, rows) => {
              for (const target of state.shards) {
                if (committed && contains(committed, target)) {
                  target.lastRows = rows;
                }
              }
            },
          } satisfies Group;
        })
    : [];
  await runPool(coreGroups, () => concurrency, stopped, runGroup);

  // --- Bundle: SETTLE + D1-D5 of the closed hour, in each shard's slot -----
  // Planned after CORE, so they see any shard CORE split.
  const hourEnd = hourStart(boundary);
  const closed: Span = [hourEnd - HOUR_MS, hourEnd];
  const slot = slotOf(boundary);
  const bundleGroups: Array<Group> = [];
  state.shards.forEach((shard, index) => {
    if (bundleSlot(index, state.shards.length, capacity.bundleSlots) !== slot) {
      return;
    }
    const range = rangeOf(shard);
    if ((shard.settleThrough ?? -Infinity) < hourEnd) {
      bundleGroups.push({
        lane: 'settle',
        range,
        jobs: [makeJob({ family: 'settle', lane: 'settle', range, span: closed })],
        finish: (target) => {
          target.settleThrough = Math.max(target.settleThrough ?? hourEnd, hourEnd);
        },
      });
    }
    if ((shard.dimsThrough ?? -Infinity) < hourEnd) {
      bundleGroups.push({
        lane: 'dims',
        range,
        jobs: dimsJobs('dims', range, closed),
        finish: (target) => {
          target.dimsThrough = Math.max(target.dimsThrough ?? hourEnd, hourEnd);
        },
      });
    }
  });
  await runPool(bundleGroups, () => concurrency, stopped, runGroup);

  // --- Daily pass: hour 0 UTC, 10 min after each shard's bundle -----------
  const yesterday = today - DAY_MS;
  const dailyGroups: Array<Group> = [];
  if (boundary - today < HOUR_MS) {
    state.shards.forEach((shard, index) => {
      if (
        shard.dailyThrough !== yesterday ||
        dailySlot(index, state.shards.length, capacity.bundleSlots) > slot
      ) {
        return;
      }
      const range = rangeOf(shard);
      dailyGroups.push({
        lane: 'daily',
        range,
        before: async (open) => {
          report.rowsWritten += await compactCoreDay(open(), yesterday, range);
        },
        jobs: dimsJobs('daily', range, [yesterday, today], { scale: 'daily' }),
        finish: (target) => {
          target.dailyThrough = today;
          queueLists(target, today);
        },
        done: () => {
          state.pruneFor = today;
        },
      });
    });
  }
  await runPool(dailyGroups, () => concurrency, stopped, runGroup);

  // --- Fast provisional passes (D5 at 30m hosted; D1-D4 if set faster than 1h)
  const provisionalGroups: Array<Group> = [];
  state.shards.forEach((shard, index) => {
    for (const group of ['d5', 'd1d4'] as const satisfies ReadonlyArray<FastGroup>) {
      const checkpoint = provisionalCheckpoint(
        group,
        boundary,
        index,
        state.shards.length,
        capacity,
      );
      if (checkpoint === null || shard.provisional[group] >= checkpoint) {
        continue;
      }
      const range = rangeOf(shard);
      provisionalGroups.push({
        lane: 'provisional',
        range,
        jobs: dimsJobs('provisional', range, [hourStart(checkpoint), checkpoint], {
          provisional: true,
          families: group === 'd5' ? ['d5'] : ['d1', 'd2', 'd3', 'd4'],
        }),
        finish: (target) => {
          target.provisional[group] = checkpoint;
        },
      });
    }
  });
  await runPool(provisionalGroups, () => concurrency, stopped, runGroup);

  // --- Low lanes: new projects, deploy boost, catch-up and backfill --------
  const softRoom = () =>
    Math.min(
      cap.cap - report.calls,
      capacity.insightsSoftCap - (windowBefore + report.calls - report.tier2.calls),
    );
  state.newProjects = state.newProjects.filter(
    (entry) => entry.firstSeen + NEW_PROJECT_WINDOW_MS > boundary,
  );
  state.boosts = state.boosts.filter((boost) => boost.startedAt + BOOST_WINDOW_MS > now);
  state.boostLog = state.boostLog.filter(([, at]) => at > now - HOUR_MS);
  state.boostCalls = state.boostCalls.filter(([at]) => at > now - HOUR_MS);

  if (!stopped() && !cap.skipLowLanes) {
    // New projects: provisional D1-D4 every 15 min for their first 2 hours.
    if (boundary % FAST_PASS_MS === 0 && state.newProjects.length > 0) {
      const ids = state.newProjects.map((entry) => entry.id);
      for (let start = 0; start < ids.length; start += MAX_IN_LIST) {
        if (stopped() || softRoom() < NEW_PASS_CALLS) {
          break;
        }
        await runGroup({
          lane: 'newProjects',
          range: null,
          jobs: dimsJobs('newProjects', null, fastPassSpan(boundary), {
            provisional: true,
            projects: ids.slice(start, start + MAX_IN_LIST),
            families: ['d1', 'd2', 'd3', 'd4'],
          }),
        });
      }
    }

    // Deploy boost: D5 for one project every 15 min for 2 h, inside the boost cap.
    const boostBefore = recentCalls(state.boostCalls, now);
    let boostUsed = 0;
    for (const boost of state.boosts) {
      if (stopped()) {
        break;
      }
      if (boost.lastRunAt !== null && boundary - boost.lastRunAt < FAST_PASS_MS) {
        continue;
      }
      if (boostBefore + boostUsed >= capacity.boostCap || cap.cap - report.calls < 1) {
        break;
      }
      const before = report.calls;
      await runGroup({
        lane: 'boost',
        range: null,
        jobs: dimsJobs('boost', null, fastPassSpan(boundary), {
          provisional: true,
          projects: [boost.projectId],
          families: ['d5'],
        }),
        done: () => {
          boost.lastRunAt = boundary;
        },
      });
      boostUsed += report.calls - before;
    }
    if (boostUsed > 0) {
      state.boostCalls.push([now, boostUsed]);
    }

    // Tier 2: inside its share of what Insights and the boost leave, round-robin by owner.
    try {
      const lane = await runTier2Lane({
        now,
        boundary,
        state: state.tier2,
        pokedAt: deps.tier2PokedAt ?? null,
        capacity,
        plannedPeak: report.plannedPeak,
        ordinaryPeak: ladder.peak,
        dataset: deps.dataset,
        minimal,
        selfHosted: deps.selfHosted === true,
        tickRoom: () => cap.cap - report.calls,
        take,
        query: async (sql) => {
          const answer = await deps.query(sql);
          if (answer.ratelimit) {
            state.ratelimit = {
              header: answer.ratelimit,
              remaining: ratelimitRemaining(answer.ratelimit),
              at: now,
            };
          }
          return answer;
        },
        db: openDb,
        stopped,
      });
      report.tier2 = lane.counts;
      if (lane.blockedSeconds !== null) {
        blockedUntil = Math.max(blockedUntil, now + lane.blockedSeconds * 1000);
        report.held = 'blocked';
      }
    } catch (error) {
      console.error('[insights] the Tier 2 lane failed', error);
      failed = true;
    }

    // Catch-up and backfill: newest first, only from what is left.
    let room = Math.min(capacity.catchupPer5Min, softRoom());
    /** Priority 0: hourly catch-up of the last 24 h; 1: whole days (backfill). */
    type Candidate = { priority: number; end: number; cost: number; group: Group };
    const candidates: Array<Candidate> = [];
    for (const shard of state.shards) {
      const range = rangeOf(shard);
      let core = shard.missingCore;
      let settle = shard.missingSettle;
      for (let round = 0; round < capacity.catchupPer5Min; round++) {
        const coreChunk = newestChunk(core);
        const settleChunk = newestChunk(settle);
        if (!coreChunk && !settleChunk) {
          break;
        }
        if (coreChunk) {
          candidates.push({
            priority: 0,
            end: coreChunk[1],
            cost: 1,
            group: {
              lane: 'catchUp',
              range,
              jobs: [makeJob({ family: 'core', lane: 'catchUp', range, span: coreChunk })],
              finish: (target) => {
                target.missingCore = removeSpan(target.missingCore, coreChunk);
              },
            },
          });
          core = removeSpan(core, coreChunk);
        }
        if (settleChunk) {
          candidates.push({
            priority: 0,
            end: settleChunk[1],
            cost: 1,
            group: {
              lane: 'catchUp',
              range,
              jobs: [makeJob({ family: 'settle', lane: 'catchUp', range, span: settleChunk })],
              finish: (target) => {
                target.missingSettle = removeSpan(target.missingSettle, settleChunk);
              },
            },
          });
          settle = removeSpan(settle, settleChunk);
        }
      }
      let dims = shard.missingDims;
      for (let round = 0; round < 4; round++) {
        const hour = newestPiece(dims, HOUR_MS);
        if (!hour) {
          break;
        }
        candidates.push({
          priority: 0,
          end: hour[1],
          cost: DIMS_HOUR_CALLS,
          group: {
            lane: 'catchUp',
            range,
            jobs: dimsJobs('catchUp', range, hour),
            finish: (target) => {
              target.missingDims = removeSpan(target.missingDims, hour);
            },
          },
        });
        dims = removeSpan(dims, hour);
      }
      let days = shard.missingDays;
      for (let round = 0; round < 3; round++) {
        const day = newestPiece(days, DAY_MS);
        if (!day) {
          break;
        }
        const daySpan: Span = [dayStart(day[0]), dayStart(day[0]) + DAY_MS];
        candidates.push({
          priority: 1,
          end: daySpan[1],
          cost: DAY_JOB_CALLS,
          group: {
            lane: 'catchUp',
            range,
            jobs: [
              makeJob({ family: 'coreDay', lane: 'catchUp', range, span: daySpan }),
              ...dimsJobs('catchUp', range, daySpan, { scale: 'daily' }),
            ],
            finish: (target) => {
              target.missingDays = removeSpan(target.missingDays, daySpan);
              if (target.missingDays.length === 0) {
                queueLists(target, target.dailyThrough ?? today);
              }
            },
          },
        });
        days = removeSpan(days, daySpan);
      }
    }
    candidates.sort((left, right) => left.priority - right.priority || right.end - left.end);
    for (const candidate of candidates) {
      if (stopped() || room <= 0) {
        break;
      }
      if (candidate.cost > room) {
        continue;
      }
      room -= candidate.cost;
      await runGroup(candidate.group);
    }
  }

  // --- Postgres only: 30d/90d lists, then the daily prune ------------------
  try {
    let budget = LIST_PROJECTS_PER_TICK;
    while (state.lists.length > 0 && budget > 0) {
      const work = state.lists[0];
      const limit = Math.min(LIST_PROJECTS_PER_ROUND, budget);
      const result = await rebuildProjectLists(openDb(), {
        range: rangeOf(work),
        dayEnd: work.dayEnd,
        after: work.after,
        limit,
        minimal,
        tier: '1d',
      });
      budget -= Math.max(1, result.projects);
      report.rowsWritten += result.written;
      if (result.projects < limit) {
        state.lists.shift();
      } else {
        work.after = result.last;
      }
    }
    if (state.pruneFor !== null && (state.pruneDay ?? -Infinity) < state.pruneFor) {
      let more = true;
      for (let round = 0; round < PRUNE_ROUNDS_PER_TICK && more; round++) {
        ({ more } = await pruneInsights(openDb(), now, deps.capacity.coreDailyRetentionDays));
      }
      if (!more) {
        state.pruneDay = state.pruneFor;
      }
    }
  } catch (error) {
    console.error('[insights] list rebuild or prune failed', error);
    failed = true;
  }

  // Tier 2 calls have their own record (state.tier2.calls), so they never count against
  // the Insights soft cap or the catch-up lane.
  const insightsCalls = report.calls - report.tier2.calls;
  if (insightsCalls > 0) {
    state.calls.push([now, insightsCalls]);
  }
  state.calls = state.calls.filter(([at]) => at > now - HOUR_MS);
  state.gaps = state.gaps.slice(-MAX_GAPS);
  report.windowCalls = windowBefore + insightsCalls;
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

export type BoostRequest = Readonly<{ projectId: string; ownerId: string }>;
/** An admitted boost waiting for the next tick. */
export type QueuedBoost = Readonly<{ projectId: string; ownerId: string; at: number }>;
export type BoostDecision = Readonly<
  { ok: true } | { ok: false; reason: 'off' | 'owner_limit' | 'invalid' }
>;

/**
 * Admits a deploy boost: the platform switch must be on, and an owner may
 * start at most 2 per hour (counted across all of their projects). A new
 * boost for the same project restarts its 2 hours.
 */
export function admitBoost(
  state: InsightsState,
  capacity: Pick<InsightsCapacity, 'deployBoost'>,
  request: BoostRequest,
  now: number,
): BoostDecision {
  if (!isProjectId(request.projectId) || !request.ownerId || request.ownerId.length > 128) {
    return { ok: false, reason: 'invalid' };
  }
  if (!capacity.deployBoost) {
    return { ok: false, reason: 'off' };
  }
  state.boostLog = state.boostLog.filter(([, at]) => at > now - HOUR_MS);
  const started = state.boostLog.filter(([owner]) => owner === request.ownerId).length;
  if (started >= BOOSTS_PER_OWNER_PER_HOUR) {
    return { ok: false, reason: 'owner_limit' };
  }
  startBoost(state, { ...request, at: now });
  return { ok: true };
}

function startBoost(state: InsightsState, boost: QueuedBoost): void {
  state.boostLog.push([boost.ownerId, boost.at]);
  state.boosts = [
    ...state.boosts.filter((entry) => entry.projectId !== boost.projectId),
    { projectId: boost.projectId, ownerId: boost.ownerId, startedAt: boost.at, lastRunAt: null },
  ].slice(-MAX_BOOSTS);
}

/**
 * Moves queued boosts into the state, oldest first. Boosts over 2 h old, and boosts of a
 * project the state already started later, are skipped. The alarm writes the state and the
 * trimmed queue with no other I/O between them, so Durable Object storage commits both together.
 */
function takeQueuedBoosts(
  state: InsightsState,
  queue: ReadonlyArray<QueuedBoost>,
  now: number,
): void {
  for (const boost of [...queue].sort((left, right) => left.at - right.at)) {
    const held = state.boosts.some(
      (entry) => entry.projectId === boost.projectId && entry.startedAt > boost.at,
    );
    if (!held && boost.at + BOOST_WINDOW_MS > now) {
      startBoost(state, boost);
    }
  }
}

function sameBoost(left: QueuedBoost, right: QueuedBoost): boolean {
  return (
    left.projectId === right.projectId && left.ownerId === right.ownerId && left.at === right.at
  );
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
    return stored?.version === 1 ? normalizeInsightsState(stored) : emptyInsightsState();
  }

  private async boostQueue(): Promise<Array<QueuedBoost>> {
    const stored = await this.ctx.storage.get<Array<QueuedBoost>>(BOOST_QUEUE_KEY);
    return Array.isArray(stored) ? stored : [];
  }

  private async armSoon(): Promise<void> {
    // A missing alarm (a tick that failed every retry) runs now; a planned one is kept.
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + POKE_DELAY_MS);
    }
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
      // The hourly poke also makes the Tier 2 lane look at Postgres once (a backstop).
      await this.ctx.storage.put(TIER2_POKE_KEY, Date.now());
      await this.armSoon();
      return Response.json({ ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/tier2') {
      // A report was submitted, approved or resumed: the next tick reads the due work.
      await this.ctx.storage.put(TIER2_POKE_KEY, Date.now());
      await this.armSoon();
      return Response.json({ ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/boost') {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const now = Date.now();
      // Admission counts the stored log and the queue; only the queue is written, so a
      // tick in flight (which writes the state when it ends) cannot drop this boost.
      const state = await this.state();
      const queue = (await this.boostQueue()).filter((boost) => boost.at + BOOST_WINDOW_MS > now);
      takeQueuedBoosts(state, queue, now);
      const projectId = typeof body?.projectId === 'string' ? body.projectId : '';
      const ownerId = typeof body?.ownerId === 'string' ? body.ownerId : '';
      const decision = admitBoost(state, await this.capacity(), { projectId, ownerId }, now);
      if (decision.ok) {
        queue.push({ projectId, ownerId, at: now });
        await this.ctx.storage.put(BOOST_QUEUE_KEY, queue.slice(-MAX_BOOSTS));
        await this.armSoon();
      }
      return Response.json(decision);
    }
    if (request.method === 'GET' && url.pathname === '/status') {
      // The admin status page (/admin/insights): counts, the last tick and the watermarks.
      const state = await this.state();
      takeQueuedBoosts(state, await this.boostQueue(), Date.now());
      const capacity = await this.capacity();
      const alarmLagMs = insightsAlarmLag(state);
      return Response.json({
        capacity,
        alarmLagMs,
        freshness: computeInsightsFreshness(state, capacity, null, Date.now(), alarmLagMs),
        shards: state.shards.length,
        degradeStep: state.degradeStep,
        newProjects: state.newProjects.length,
        boosts: state.boosts.length,
        listBacklog: state.lists.length,
        missingDays: state.shards.reduce(
          (total, shard) =>
            total + shard.missingDays.reduce((sum, [from, to]) => sum + (to - from) / DAY_MS, 0),
          0,
        ),
        pausedUntil: state.pausedUntil,
        ratelimit: state.ratelimit,
        tier2: {
          dueAt: state.tier2.dueAt,
          dayCalls: state.tier2.dayCalls,
          windowCalls: recentCalls(state.tier2.calls, Date.now()),
        },
        gaps: state.gaps,
        drift: state.drift,
        lastTick: state.lastTick,
      });
    }
    if (request.method === 'GET' && url.pathname === '/freshness') {
      // The read path's meta fields: one shard's watermarks, tiers and next runs.
      const project = url.searchParams.get('project');
      const state = await this.state();
      return Response.json(
        computeInsightsFreshness(
          state,
          await this.capacity(),
          project !== null && isProjectId(project) ? project : null,
          Date.now(),
          insightsAlarmLag(state),
        ),
      );
    }
    return new Response('not found', { status: 404 });
  }

  /**
   * Minimal mode: strips stored path and referrer data from the rollups and clears
   * Tier 2 sensitive results. Postgres only, so it runs whether or not the scheduler
   * is paused, held back by a 429 or without credentials, every alarm until no
   * backlog is left; then no alarm opens Postgres for it.
   */
  private async cleanUpMinimal(): Promise<void> {
    const minimal = this.env.PLATFORM_RUNTIME_LOGS === 'minimal';
    const cleaned = (await this.ctx.storage.get<boolean>(MINIMAL_CLEANED_KEY)) === true;
    if (!minimal || cleaned) {
      if (!minimal && cleaned) {
        await this.ctx.storage.put(MINIMAL_CLEANED_KEY, false);
      }
      return;
    }
    try {
      const db = createDb(this.env.HYPERDRIVE.connectionString);
      await stripMinimalInsights(db);
      const { more } = await clearSensitiveCustomReportResults(db);
      if (!more) {
        await this.ctx.storage.put(MINIMAL_CLEANED_KEY, true);
      }
    } catch (error) {
      console.error('[insights] minimal-mode cleanup failed', error);
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    if (await insightsWorkPaused(this.env)) {
      await this.ctx.storage.setAlarm(now + PAUSED_RECHECK_MS);
      return;
    }
    await this.cleanUpMinimal();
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
    const queued = await this.boostQueue();
    takeQueuedBoosts(state, queued, now);
    try {
      const result = await runInsightsTick({
        now,
        state,
        capacity,
        dataset: getRequestsDataset(this.env),
        minimal: this.env.PLATFORM_RUNTIME_LOGS === 'minimal',
        budget,
        query: (sql) => queryInsightsAnalytics(this.env, budget, sql),
        db: () => createDb(this.env.HYPERDRIVE.connectionString),
        tier2PokedAt: (await this.ctx.storage.get<number>(TIER2_POKE_KEY)) ?? null,
        selfHosted: this.selfHosted(),
      });
      await this.ctx.storage.put(STATE_KEY, result.state);
      if (queued.length > 0) {
        // Keep what /boost queued while the tick ran; the rest is in the state now.
        const left = (await this.boostQueue()).filter(
          (boost) => !queued.some((taken) => sameBoost(taken, boost)),
        );
        await this.ctx.storage.put(BOOST_QUEUE_KEY, left);
      }
      await this.ctx.storage.setAlarm(result.nextAlarm);
    } catch (error) {
      console.error('[insights] scheduler tick failed', error);
      await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    }
  }
}
