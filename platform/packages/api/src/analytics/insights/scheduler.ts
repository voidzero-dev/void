import { CloudflareApiError } from '@void/deploy-cloudflare/api';
/**
 * `InsightsScheduler`: the single SQLite Durable Object that reads the newest
 * window from Analytics Engine for all projects at once and keeps the
 * Insights rollups (design doc 0107 "scheduler").
 *
 *   hourly cron ── poke (capacity) ──▶ alarm at :02 :07 … (boundary + 2 min)
 *   deploy live ── boost (project) ──┘
 *   gate: disabled / staging / sandbox-drain ─▶ look again in 10 min
 *   degrade ladder on the planned peak ─▶ mark missed spans ─▶ lanes:
 *     CORE > bundle (SETTLE + D1-D5, shard slot) > daily pass (hour 0 UTC)
 *     > fast provisional passes > new projects > deploy boost > catch-up/backfill
 *   each call: 1 `scheduled` unit ─▶ AE (25 s over headers and body) ─▶ one Postgres
 *   transaction ─▶ watermark moves only after the commit; no new call after 10 min
 *   then Postgres only: 30d/90d list rebuilds (a failing one goes to the back)
 *   every alarm, paused or not: minimal mode until done (strip stored path data
 *   and Tier 2 sensitive results); the daily prune once a UTC day until done
 *   after the tick, paused or not: the People lane (Postgres only, hourly,
 *   `people/stats.ts`)
 *
 * A shard with no rows opens no Postgres connection, and the capacity comes
 * with the hourly poke, so a quiet tick touches only Durable Object storage,
 * the platform-disabled KV flag and Analytics Engine. The People lane opens
 * Postgres on the first alarm of each hour, and again only while it has work left.
 */
import { BodyTooLarge, deadline, readText } from '@void/deploy-core/async';
import { DurableObject } from 'cloudflare:workers';
import { PlatformBusyError, readBudget } from '../../cloudflare-read-budget.ts';
import type { ReadBudget } from '../../cloudflare-read-budget.ts';
import { createDb } from '../../db.ts';
import type { Db } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { isProjectId } from '../../id.ts';
import { getRequestsDataset, queryAnalyticsEngine } from '../../routes/usage.ts';
import { securityWorkPaused } from '../../security/paused.ts';
import {
  clearSensitiveCustomReportResults,
  emptyTier2Counts,
  emptyTier2State,
  normalizeTier2State,
  runTier2Lane,
} from '../custom-reports/runner.ts';
import type { Tier2LaneCounts, Tier2State } from '../custom-reports/runner.ts';
import { peopleErrorCode, peopleLaneDueAt, runPeopleLane } from '../people/stats.ts';
import {
  defaultInsightsCapacity,
  isSelfHostedPlatform,
  parseInsightsCapacity,
  ratelimitRemaining,
  readInsightsCapacity,
  tickCallCap,
  tiersOf,
} from './capacity.ts';
import type { InsightsCapacity } from './capacity.ts';
import { buildCoreQuery, parseCoreRows } from './core-query.ts';
import type { CoreRow, ShardRange } from './core-query.ts';
import {
  compactCoreDay,
  compactCoreRows,
  shardHoldsSeveralProjects,
  sumCoreRequests,
  writeCoreRows,
} from './core-writer.ts';
import { DIMS_FAMILIES, MAX_IN_LIST, buildDimsQuery, parseDimsRows } from './dims-query.ts';
import type { DimsFamily } from './dims-query.ts';
import {
  CORE_RETENTION_MS,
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
  QUIET_MS,
  addSpan,
  bundleSlot,
  coreDue,
  dailySlot,
  degradeLadder,
  floorTo,
  insightsDayPlan,
  maxShards,
  mergeShards,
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
  shardWidth,
  slotOf,
  splitShard,
  TICK_MS,
  tickBoundary,
  tierMs,
  trimSpans,
} from './plan.ts';
import type { FastGroup, ShardState, Span } from './plan.ts';

/** An answer this large is not parsed; the shard splits (Phase 0 check 8: memory is the limit). */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
/**
 * A shard whose answers all stay under this may merge with a quiet neighbour; the joined
 * shard's answers then stay under a quarter of `MAX_ANSWER_BYTES`.
 */
const SMALL_ANSWER_BYTES = MAX_ANSWER_BYTES / 8;
/** Per Analytics Engine call, over the headers and the body together. */
export const QUERY_TIMEOUT_MS = 25_000;
/** A shard of 2+ projects whose calls run out of time this many times in a row splits. */
const SLOW_SPLIT_AFTER = 2;
/**
 * No new Analytics Engine call starts after this much of a tick; the rest waits for the
 * next one. Calls in flight (25 s) and the Postgres-only work still fit the 15-minute
 * Durable Object alarm limit.
 */
const TICK_TIME_MS = 10 * 60_000;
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
const MAX_BOOSTS = 100;
/** Boosts one owner may start per hour (plan "capacity"). */
const BOOSTS_PER_OWNER_PER_HOUR = 2;
/** 30d/90d list rebuilds per tick, and per Postgres round. */
const LIST_PROJECTS_PER_TICK = 100;
const LIST_PROJECTS_PER_ROUND = 25;
/** Prune rounds per alarm (each deletes up to 5,000 rows per grain). */
const PRUNE_ROUNDS_PER_ALARM = 4;
/** The People lane's budget per alarm. */
const PEOPLE_LANE_BUDGET_MS = 20_000;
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
/** The UTC day start whose daily prune finished. */
const PRUNE_DAY_KEY = 'insights:prune-day';

export type InsightsGap = Readonly<{
  family: 'core' | 'settle' | 'dims';
  from: number;
  to: number;
  /** Queued for catch-up: no data yet, but a later tick may still fill it. */
  pending?: boolean;
  /** The shard range it was recorded for; a gap without one holds every project. */
  lo?: string | null;
  hi?: string | null;
}>;

const LANES = [
  'core',
  'settle',
  'dims',
  'daily',
  'provisional',
  'newProjects',
  'boost',
  'catchUp',
] as const;
type Lane = (typeof LANES)[number];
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
  /** Why the tick stopped early: the per-tick cap, the budget window, a token 429 or its time. */
  held: 'cap' | 'budget' | 'blocked' | 'time' | null;
} & Record<Lane, LaneCount> & {
    /** Tier 2 custom reports: estimates and scheduled runs. */
    tier2: Tier2LaneCounts;
    rowsWritten: number;
    splits: number;
    /** Degrade ladder step (0 = none) and the tiers it left. */
    degradeStep: number;
    tiers: ReturnType<typeof tiersOf>;
  };

type InsightsBoost = {
  projectId: string;
  ownerId: string;
  startedAt: number;
  lastRunAt: number | null;
};

/** A 30d/90d rebuild still to do for a shard range after its daily pass. */
type ListWork = {
  lo: string | null;
  hi: string | null;
  dayEnd: number;
  after: string | null;
  /** Rebuilds of this work that threw; each sends it to the back of the queue. */
  failures?: number;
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
  /** Tier 2 lane: due time, round-robin cursor, its own call record and daily count. */
  tier2: Tier2State;
  /** The UTC day start whose daily shard re-plan (merging quiet neighbours) ran. */
  replannedDay: number | null;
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
    tier2: emptyTier2State(),
    replannedDay: null,
  };
}

/** Fills fields a state stored by an older scheduler does not have. */
function normalizeInsightsState(stored: Partial<InsightsState>): InsightsState {
  const state = { ...emptyInsightsState(), ...stored } as InsightsState;
  state.shards =
    Array.isArray(stored.shards) && stored.shards.length > 0
      ? stored.shards.map((shard) => normalizeShard(shard))
      : [newShard({ lo: null, hi: null })];
  state.tier2 = normalizeTier2State(stored.tier2);
  return state;
}

/** What one Analytics Engine call came back with. */
type InsightsAnswer = { ratelimit: string | null } & (
  | { kind: 'ok'; data: ReadonlyArray<unknown>; abrMultiplier: number | null; bytes: number }
  /** Too much memory, too slow or too large: split the shard. */
  | { kind: 'split'; reason: string }
  /** Analytics Engine's own per-account queue is full. */
  | { kind: 'queue' }
  /** No whole answer within the call's deadline. */
  | { kind: 'slow' }
  /** `status`: the HTTP status Analytics Engine answered with, if it answered. */
  | { kind: 'failed'; reason: string; status?: number }
);

type InsightsTickDeps = Readonly<{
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
  /** The wall clock for the tick's time limit (`Date.now`). */
  clock?: () => number;
}>;

type InsightsTickResult = Readonly<{
  state: InsightsState;
  report: InsightsTickReport;
  nextAlarm: number;
}>;

type Family = 'core' | 'settle' | 'coreDay' | DimsFamily;

function coreFamily(family: Family): family is 'core' | 'settle' | 'coreDay' {
  return family === 'core' || family === 'settle' || family === 'coreDay';
}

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

/** The alarm lag the scheduler uses now (2 min, or 5 min while SETTLE keeps drifting). */
function insightsAlarmLag(state: Pick<InsightsState, 'drift'>): number {
  const lastThree = state.drift.slice(-3);
  return lastThree.length === 3 && lastThree.every(([, ratio]) => ratio > DRIFT_LIMIT)
    ? DRIFT_ALARM_LAG_MS
    : ALARM_LAG_MS;
}

const dayStart = (at: number) => floorTo(at, DAY_MS);
const hourStart = (at: number) => floorTo(at, HOUR_MS);

/** The hour a fast pass at `boundary` fills: the current one, or the closed one on the hour. */
function fastPassSpan(boundary: number): Span {
  return [hourStart(boundary - 1), boundary];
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
      state.gaps.push({ family, from, to, lo: shard.lo, hi: shard.hi });
    }
  }
}

/**
 * Before any call, the shard plan. Past the shard cap (an older scheduler's splits, or a
 * lower soft cap) the neighbours that have been quiet longest merge until the plan fits.
 * Once a day, from the first tick of hour 1 (every daily pass is done), each pair of
 * neighbours whose answers stayed small for 7 days merges: one level a day, and a merged
 * shard that turns out too large splits again on its first answer.
 */
function replanShards(state: InsightsState, cap: number, boundary: number, now: number): void {
  for (const shard of state.shards) {
    shard.quietSince ??= now;
  }
  const newer = (index: number) =>
    Math.max(state.shards[index].quietSince ?? now, state.shards[index + 1].quietSince ?? now);
  const width = (index: number) =>
    shardWidth(state.shards[index]) + shardWidth(state.shards[index + 1]);
  if (state.shards.length > cap) {
    console.warn('[insights] more shards than the plan holds; merging neighbours', {
      shards: state.shards.length,
      cap,
    });
  }
  while (state.shards.length > cap) {
    // A tie (after an upgrade every shard is quiet since the same tick) goes to the
    // narrowest pair, so the merges spread instead of piling into the first shard.
    let pick = 0;
    for (let index = 1; index + 1 < state.shards.length; index++) {
      const quieter = newer(index) - newer(pick);
      if (quieter < 0 || (quieter === 0 && width(index) < width(pick))) {
        pick = index;
      }
    }
    state.shards.splice(pick, 2, mergeShards(state.shards[pick], state.shards[pick + 1]));
  }
  const today = dayStart(boundary);
  if (boundary - today < HOUR_MS || (state.replannedDay ?? -Infinity) >= today) {
    return;
  }
  state.replannedDay = today;
  for (let index = 0; index + 1 < state.shards.length; index++) {
    if (newer(index) <= now - QUIET_MS) {
      state.shards.splice(index, 2, mergeShards(state.shards[index], state.shards[index + 1]));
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
  const coreTierMs = tierMs(capacity.coreTier);
  const count = state.shards.length;
  state.shards.forEach((shard, index) => {
    const ownSlot = bundleSlot(index, count, capacity.bundleSlots);
    const bundleTarget = ownSlot < slot ? hourEnd : closedHour;
    if (shard.dailyThrough === null) {
      // First sight: the launch backfill covers closed days, and the catch-up lane the
      // hours of today before the first bundle, so today's 1d row sums every hour.
      // CORE starts at the open hour, so its 5m rows cover the hour SETTLE closes next.
      const firstHour = Math.min(today, closedHour);
      shard.settleThrough ??= firstHour;
      shard.dimsThrough ??= firstHour;
      shard.coreThrough ??= hourStart(boundary - 1);
    }
    const lanes = [
      ['settle', 'settleThrough', 'missingSettle', bundleTarget],
      ['dims', 'dimsThrough', 'missingDims', bundleTarget],
      ['core', 'coreThrough', 'missingCore', boundary - coreTierMs - CORE_OVERLAP_MS],
    ] as const;
    for (const [family, through, missing, target] of coreDue(boundary, capacity)
      ? lanes
      : lanes.slice(0, 2)) {
      const done = shard[through];
      if (done !== null && done < target) {
        const from = Math.max(done, horizonOf(family, horizon));
        if (done < from) {
          state.gaps.push({ family, from: done, to: from, lo: shard.lo, hi: shard.hi });
        }
        shard[missing] = addSpan(shard[missing], [from, target]);
        shard[through] = target;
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

/** The shard a job reads, for logs. */
function where(job: Job): string {
  return job.range ? shardKey(job.range) : 'projects';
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
  const clock = deps.clock ?? Date.now;
  const startedAt = clock();
  const minimal = deps.minimal === true;
  const state = normalizeInsightsState(structuredClone(deps.state));
  const lag = insightsAlarmLag(state);
  const boundary = tickBoundary(now, lag);
  const horizon = boundary - CATCH_UP_HORIZON_MS;
  const today = dayStart(boundary);
  const shardCap = maxShards(deps.capacity);
  replanShards(state, shardCap, boundary, now);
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
    ...(Object.fromEntries(LANES.map((lane) => [lane, { ok: 0, failed: 0 }])) as Record<
      Lane,
      LaneCount
    >),
    tier2: emptyTier2Counts(),
    rowsWritten: 0,
    splits: 0,
    degradeStep: ladder.step,
    tiers: tiersOf(capacity),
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
  const fail = (lane: Lane) => {
    report[lane].failed++;
    failed = true;
  };
  /** One Analytics Engine call; its `Ratelimit` header is kept for the admin meter. */
  const query = async (sql: string) => {
    const answer = await deps.query(sql);
    if (answer.ratelimit) {
      state.ratelimit = {
        header: answer.ratelimit,
        remaining: ratelimitRemaining(answer.ratelimit),
        at: now,
      };
    }
    return answer;
  };

  /** An answer of `range` was large: no shard inside or around it merges for 7 days. */
  const noteLarge = (range: ShardRange) => {
    for (const shard of state.shards) {
      if (contains(range, shard) || contains(shard, range)) {
        shard.quietSince = now;
      }
    }
  };

  const split = (range: ShardRange): Array<ShardRange> => {
    noteLarge(range);
    const index = state.shards.findIndex((shard) => shardKey(shard) === shardKey(range));
    if (index >= 0 && state.shards.length >= shardCap) {
      // Past the cap the plan cannot run every shard's CORE: the shard stays whole, and
      // the caller treats it like one that cannot be cut.
      console.warn('[insights] a shard needs a split, but the plan holds no more shards', {
        shard: shardKey(range),
        shards: state.shards.length,
      });
      return [];
    }
    const halves = index < 0 ? null : splitShard(state.shards[index]);
    if (!halves) {
      return [];
    }
    for (const half of halves) {
      half.slowCalls = {};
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
    if (clock() - startedAt >= TICK_TIME_MS) {
      report.held ??= 'time';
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
    if (coreFamily(job.family)) {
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

  /** Parses and writes one answer. */
  const write = async (job: Job, data: ReadonlyArray<unknown>): Promise<void> => {
    if (job.family === 'core' || job.family === 'settle') {
      const rows = parseCoreRows(data);
      if (rows.length === 0) {
        return;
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
      return;
    }
    if (job.family === 'coreDay') {
      const rows = parseCoreRows(data);
      if (rows.length === 0) {
        return;
      }
      const recent = rows.filter((row) => row.bucketStart >= now - CORE_RETENTION_MS['1h']);
      if (recent.length > 0) {
        report.rowsWritten += await writeCoreRows(openDb(), '1h', recent);
      }
      report.rowsWritten += await writeCoreRows(openDb(), '1d', compactCoreRows(rows, job.span[0]));
      return;
    }
    const rows = parseDimsRows(job.family, data);
    if (rows.length === 0) {
      return;
    }
    const minCount = floorOf(job);
    const records = buildDims(job.family, rows, { scale: job.scale, minimal, minCount });
    report.rowsWritten += await writeDimsRecords(
      openDb(),
      {
        grain: job.scale === 'daily' ? '1d' : '1h',
        bucketStart: job.scale === 'daily' ? dayStart(job.span[0]) : hourStart(job.span[0]),
        through: job.span[1],
        provisional: job.provisional,
        source: job.scale === 'daily' ? 'daily_pass' : 'hourly',
      },
      records.values(),
    );
  };

  /**
   * A call that ran out of time. The second in a row of one family (a commit of another
   * family of the shard does not reset it) splits a shard of 2+ projects for the next tick,
   * like a too-large answer; a shard of one project would be as slow split.
   */
  const noteSlow = async (range: ShardRange, key: string) => {
    noteLarge(range);
    const shard = shardAt(range);
    if (!shard) {
      return;
    }
    shard.slowCalls[key] = (shard.slowCalls[key] ?? 0) + 1;
    if (shard.slowCalls[key] < SLOW_SPLIT_AFTER) {
      return;
    }
    try {
      if (await shardHoldsSeveralProjects(openDb(), range)) {
        split(range);
      }
    } catch (error) {
      console.error('[insights] reading the projects of a slow shard failed', { error });
    }
  };

  /** Runs one call (and its split halves); `onCommit` hears every committed range. */
  const execute = async (job: Job, onCommit: (range: ShardRange | null) => void): Promise<void> => {
    if (stopped()) {
      return;
    }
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
      return fail(job.lane);
    }
    if (!(await take())) {
      return;
    }
    let answer: InsightsAnswer;
    try {
      answer = await query(sql);
    } catch (error) {
      if (error instanceof PlatformBusyError) {
        blockedUntil = Math.max(blockedUntil, now + error.retryAfterSeconds * 1000);
        report.held = 'blocked';
        report[job.lane].failed++;
        return;
      }
      // Any other error fails this call alone; the tick keeps what the others committed.
      answer = { kind: 'failed', reason: String(error), ratelimit: null };
    }
    if (answer.kind === 'split') {
      console.warn('[insights] an answer was too big', {
        family: job.family,
        shard: where(job),
        reason: answer.reason,
      });
      // A retried half still splits its shard here, for the next tick.
      const halves = job.range ? split(job.range) : [];
      if (job.retry || !job.range) {
        return fail(job.lane);
      }
      if (halves.length === 0) {
        // One prefix wide and still too big: a DIMS family drops its smallest groups.
        const shard = shardAt(job.range);
        if (shard && job.family === 'coreDay') {
          // The day cannot be read whole and the shard cannot be cut (one prefix wide, or at
          // the shard cap): its 1d row adds up its 1h rows, so the daily pass and a backfilled
          // day still finish. Rows that reached AE after their hour was settled are missed.
          try {
            report.rowsWritten += await compactCoreDay(openDb(), job.span[0], job.range);
          } catch (error) {
            console.error('[insights] adding up the 1h rows of a day failed', { error });
            return fail(job.lane);
          }
          console.error('[insights] a day is too large for a shard that cannot be split', {
            shard: shardKey(job.range),
            day: job.span[0],
          });
          report[job.lane].failed++;
          onCommit(job.range);
          return;
        }
        if (!shard || coreFamily(job.family)) {
          console.error('[insights] a shard cannot be split further', {
            shard: shardKey(job.range),
          });
          return fail(job.lane);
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
        shard: where(job),
        reason: answer.kind === 'failed' ? answer.reason : answer.kind,
      });
      if (answer.kind === 'slow' && job.range) {
        await noteSlow(job.range, `${job.family}:${job.scale}`);
      }
      return fail(job.lane);
    }
    // Read-time sampling blurs small projects: a shard of 2+ projects splits and each half
    // reads again now, so the sampled answer is never written. One busy project alone is
    // sampled however small its shard, so it is not split.
    const sampled =
      answer.abrMultiplier !== null &&
      answer.abrMultiplier > 1 &&
      holdsSeveralProjects(answer.data);
    if (job.range && (answer.bytes > SMALL_ANSWER_BYTES || (answer.abrMultiplier ?? 1) > 1)) {
      noteLarge(job.range);
    }
    if (sampled && job.range && !job.retry) {
      // The shard splits now, or an earlier job of this tick (D1 of the same bundle) already
      // split it: then the pieces inside the range read again.
      const range = job.range;
      const pieces = shardAt(range)
        ? split(range)
        : state.shards.filter((shard) => contains(range, shard)).map(rangeOf);
      if (pieces.length > 1) {
        for (const piece of pieces) {
          await execute({ ...job, range: piece, retry: true }, onCommit);
        }
        return;
      }
    }
    try {
      await write(job, answer.data);
    } catch (error) {
      console.error('[insights] writing a shard failed', {
        family: job.family,
        shard: where(job),
        error,
      });
      return fail(job.lane);
    }
    // Committed: only now may a watermark move.
    onCommit(job.range);
    report[job.lane].ok++;
    const shard = job.range ? shardAt(job.range) : undefined;
    if (shard) {
      delete shard.slowCalls[`${job.family}:${job.scale}`];
    }
    if (sampled && job.range) {
      // A half that is still sampled was written; it splits for the next tick.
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
        fail(group.lane);
        return false;
      }
    }
    const committed: Array<{ family: Family; range: ShardRange | null }> = [];
    for (const job of group.jobs) {
      if (stopped()) {
        break;
      }
      await execute(job, (range) => committed.push({ family: job.family, range }));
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

  /** CORE data of `target` up to `end` is in Postgres now. */
  const coreCommitted = (target: ShardState, end: number) => {
    target.coreDone = Math.max(target.coreDone ?? end, end);
    target.coreDoneAt = now;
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
          const span: Span = [boundary - tierMs(capacity.coreTier) - CORE_OVERLAP_MS, boundary];
          return {
            lane: 'core',
            range: rangeOf(shard),
            jobs: [makeJob({ family: 'core', lane: 'core', range: rangeOf(shard), span })],
            finish: (target) => {
              target.coreThrough = Math.max(target.coreThrough ?? boundary, boundary);
              coreCommitted(target, boundary);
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
    for (const [lane, through, jobs] of [
      [
        'settle',
        'settleThrough',
        [makeJob({ family: 'settle', lane: 'settle', range, span: closed })],
      ],
      ['dims', 'dimsThrough', dimsJobs('dims', range, closed)],
    ] as const) {
      if ((shard[through] ?? -Infinity) < hourEnd) {
        bundleGroups.push({
          lane,
          range,
          jobs,
          finish: (target) => {
            target[through] = Math.max(target[through] ?? hourEnd, hourEnd);
            if (through === 'dimsThrough') {
              target.dimsDone = Math.max(target.dimsDone ?? hourEnd, hourEnd);
            }
          },
        });
      }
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
      const day: Span = [yesterday, today];
      dailyGroups.push({
        lane: 'daily',
        range,
        // The 1h rows added up first, so the day has a 1d row even when its CORE call fails.
        before: async (open) => {
          report.rowsWritten += await compactCoreDay(open(), yesterday, range);
        },
        // CORE by hour over the closed day reads rows that reached AE after their hour was
        // settled, and writes those hours and the 1d row from the answer.
        jobs: [
          makeJob({ family: 'coreDay', lane: 'daily', range, span: day }),
          ...dimsJobs('daily', range, day, { scale: 'daily' }),
        ],
        finish: (target) => {
          target.dailyThrough = today;
          queueLists(target, today);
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

    // Deploy boost: D5 for one project every 15 min for 2 h, inside the boost cap. The
    // boost run longest ago (or never) goes first, so no admitted boost waits for ever.
    const boostBefore = recentCalls(state.boostCalls, now);
    let boostUsed = 0;
    const boostOrder = [...state.boosts].sort(
      (left, right) =>
        (left.lastRunAt ?? -Infinity) - (right.lastRunAt ?? -Infinity) ||
        left.startedAt - right.startedAt,
    );
    for (const boost of boostOrder) {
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
        insightsPlan: insightsDayPlan(deps.capacity, state.shards.length),
        dataset: deps.dataset,
        minimal,
        tickRoom: () => cap.cap - report.calls,
        take,
        query,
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
    type MissingKey = 'missingCore' | 'missingSettle' | 'missingDims' | 'missingDays';
    for (const shard of state.shards) {
      const range = rangeOf(shard);
      const add = (
        priority: number,
        cost: number,
        key: MissingKey,
        span: Span,
        jobs: Array<Job>,
        after?: (target: ShardState) => void,
      ) => {
        const finish = (target: ShardState) => {
          target[key] = removeSpan(target[key], span);
          if (key === 'missingCore') {
            coreCommitted(target, span[1]);
          } else if (key === 'missingDims') {
            target.dimsDone = Math.max(target.dimsDone ?? span[1], span[1]);
          }
          after?.(target);
        };
        candidates.push({
          priority,
          end: span[1],
          cost,
          group: { lane: 'catchUp', range, jobs, finish },
        });
      };
      const left = { missingCore: shard.missingCore, missingSettle: shard.missingSettle };
      for (let round = 0; round < capacity.catchupPer5Min; round++) {
        let any = false;
        for (const [family, key] of [
          ['core', 'missingCore'],
          ['settle', 'missingSettle'],
        ] as const) {
          const chunk = newestChunk(left[key]);
          if (chunk) {
            any = true;
            add(0, 1, key, chunk, [makeJob({ family, lane: 'catchUp', range, span: chunk })]);
            left[key] = removeSpan(left[key], chunk);
          }
        }
        if (!any) {
          break;
        }
      }
      let dims = shard.missingDims;
      for (let round = 0; round < 4; round++) {
        const hour = newestPiece(dims, HOUR_MS);
        if (!hour) {
          break;
        }
        add(0, DIMS_HOUR_CALLS, 'missingDims', hour, dimsJobs('catchUp', range, hour));
        dims = removeSpan(dims, hour);
      }
      let days = shard.missingDays;
      for (let round = 0; round < 3; round++) {
        const day = newestPiece(days, DAY_MS);
        if (!day) {
          break;
        }
        const daySpan: Span = [dayStart(day[0]), dayStart(day[0]) + DAY_MS];
        const jobs = [
          makeJob({ family: 'coreDay', lane: 'catchUp', range, span: daySpan }),
          ...dimsJobs('catchUp', range, daySpan, { scale: 'daily' }),
        ];
        add(1, DAY_JOB_CALLS, 'missingDays', daySpan, jobs, (target) => {
          if (target.missingDays.length === 0) {
            queueLists(target, target.dailyThrough ?? today);
          }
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

  // --- Postgres only: 30d/90d lists (the daily prune runs on its own) --------
  // Each work fails alone: one that throws counts the failure and goes to the back, so it
  // never holds the works behind it. A work already failed this tick ends the round.
  let listBudget = LIST_PROJECTS_PER_TICK;
  const failedLists = new Set<ListWork>();
  while (state.lists.length > 0 && listBudget > 0 && !failedLists.has(state.lists[0])) {
    const work = state.lists[0];
    const limit = Math.min(LIST_PROJECTS_PER_ROUND, listBudget);
    try {
      const result = await rebuildProjectLists(openDb(), {
        range: rangeOf(work),
        dayEnd: work.dayEnd,
        after: work.after,
        limit,
        minimal,
        tier: '1d',
      });
      listBudget -= Math.max(1, result.projects);
      report.rowsWritten += result.written;
      if (result.projects < limit) {
        state.lists.shift();
      } else {
        work.after = result.last;
      }
    } catch (error) {
      work.failures = (work.failures ?? 0) + 1;
      console.error('[insights] a 30d/90d list rebuild failed; it goes to the back', {
        range: shardKey(work),
        dayEnd: work.dayEnd,
        failures: work.failures,
        error,
      });
      listBudget -= limit;
      failedLists.add(work);
      state.lists.push(state.lists.shift() ?? work);
      failed = true;
    }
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

  let nextAlarm = nextTickAt(now, insightsAlarmLag(state));
  if (blockedUntil > 0) {
    nextAlarm = Math.max(nextAlarm, blockedUntil);
  } else if ((failed || report.held === 'budget') && state.retriedBoundary !== boundary) {
    state.retriedBoundary = boundary;
    nextAlarm = Math.min(nextAlarm, now + RETRY_MS);
  }
  return { state, report, nextAlarm };
}

/** An admitted boost waiting for the next tick. */
type QueuedBoost = Readonly<{ projectId: string; ownerId: string; at: number }>;
export type BoostDecision = Readonly<
  { ok: true } | { ok: false; reason: 'off' | 'owner_limit' | 'full' | 'invalid' }
>;

/**
 * Boosts that can run at once. Each needs one call per 15 minutes (3 ticks), and the boost
 * cap holds for every 310 s window (2 ticks), so 3 ticks run at most 3 × boostCap / 2 calls.
 */
export function boostSlots(boostCap: number): number {
  return Math.min(MAX_BOOSTS, Math.floor(((FAST_PASS_MS / TICK_MS) * boostCap) / 2));
}

/**
 * Admits a deploy boost: the platform switch must be on, an owner may start at
 * most 2 per hour (counted across all of their projects), and the boost cap must
 * have room to run it every 15 minutes ('full' otherwise: a boost is refused
 * rather than accepted and never run). A new boost for the same project restarts
 * its 2 hours.
 */
export function admitBoost(
  state: InsightsState,
  capacity: Pick<InsightsCapacity, 'deployBoost' | 'boostCap'>,
  request: Omit<QueuedBoost, 'at'>,
  now: number,
): BoostDecision {
  if (!isProjectId(request.projectId) || !request.ownerId || request.ownerId.length > 128) {
    return { ok: false, reason: 'invalid' };
  }
  if (!capacity.deployBoost || capacity.boostCap === 0) {
    return { ok: false, reason: 'off' };
  }
  state.boostLog = state.boostLog.filter(([, at]) => at > now - HOUR_MS);
  const started = state.boostLog.filter(([owner]) => owner === request.ownerId).length;
  if (started >= BOOSTS_PER_OWNER_PER_HOUR) {
    return { ok: false, reason: 'owner_limit' };
  }
  const running = state.boosts.filter(
    (boost) => boost.projectId !== request.projectId && boost.startedAt + BOOST_WINDOW_MS > now,
  ).length;
  if (running >= boostSlots(capacity.boostCap)) {
    return { ok: false, reason: 'full' };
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

// ---------------------------------------------------------------------------
// Analytics Engine through the shared counter.
// ---------------------------------------------------------------------------

const QUEUE_MESSAGE = 'Too many queries queued';

/** A documented one-query 429; the message says whether it was the queue or the query. */
class QueryRejected extends Error {}

/**
 * One scheduled Analytics Engine call. A token 429 records the block for
 * every capped read and throws `PlatformBusyError`; the documented one-query
 * 429s come back as `split` (memory, time, too large) or `queue`. One
 * deadline covers the headers and the body: a call past it is `slow`, and a
 * broken body is `failed`, so neither throws out of the tick.
 */
async function queryInsightsAnalytics(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN'>,
  budget: Pick<ReadBudget, 'checkAnalyticsResponse'>,
  sql: string,
): Promise<InsightsAnswer> {
  using signal = deadline(QUERY_TIMEOUT_MS);
  // Read off the answer before its body; the shared client returns only the 2xx body.
  const seen = { ratelimit: null as string | null, multiplier: null as string | null };
  try {
    const text = await queryAnalyticsEngine(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, sql, {
      signal,
      limit: MAX_ANSWER_BYTES,
      inspectResponse: async (answer, bodySignal) => {
        const response = await budget.checkAnalyticsResponse(answer);
        seen.ratelimit = response.headers.get('ratelimit');
        seen.multiplier = response.headers.get('x-abr-multiplier');
        if (response.status === 429) {
          const message = await readText(response, { limit: 16 * 1024, signal: bodySignal });
          throw new QueryRejected(message);
        }
        return response;
      },
    });
    const { ratelimit } = seen;
    let data: unknown;
    try {
      data = (JSON.parse(text) as { data?: unknown }).data;
    } catch {
      return { kind: 'failed', reason: 'invalid JSON', ratelimit };
    }
    if (!Array.isArray(data)) {
      return { kind: 'failed', reason: 'no data array', ratelimit };
    }
    const multiplier = Number(seen.multiplier);
    return {
      kind: 'ok',
      data,
      bytes: text.length,
      ratelimit,
      abrMultiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : null,
    };
  } catch (error) {
    const { ratelimit } = seen;
    if (error instanceof PlatformBusyError) {
      throw error;
    }
    if (error instanceof QueryRejected) {
      return error.message.includes(QUEUE_MESSAGE)
        ? { kind: 'queue', ratelimit }
        : { kind: 'split', reason: error.message, ratelimit };
    }
    if (error instanceof CloudflareApiError) {
      return {
        kind: 'failed',
        reason: `http_${error.status}`,
        status: error.status,
        ratelimit,
      };
    }
    if (error instanceof BodyTooLarge) {
      return { kind: 'split', reason: 'answer over 16 MiB', ratelimit };
    }
    return signal.aborted
      ? { kind: 'slow', ratelimit }
      : { kind: 'failed', reason: String(error), ratelimit };
  }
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
 * hourly cron calls it as the backstop for a killed alarm. Throws when the
 * scheduler did not take it (an error or a non-2xx answer); no binding is a no-op.
 */
export async function pokeInsightsScheduler(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>,
  capacity?: InsightsCapacity,
  signal?: AbortSignal,
): Promise<void> {
  const stub = insightsScheduler(env);
  if (!stub) {
    return;
  }
  const response = await stub.fetch('https://insights-scheduler/poke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(capacity ? { capacity } : {}),
    signal,
  });
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`the Insights scheduler answered ${response.status}`);
  }
}

/**
 * Singleton DO (`idFromName('global')`) that runs the Insights jobs. It ships
 * on every install; it reads nothing while the platform is disabled or staged.
 */
export class InsightsScheduler extends DurableObject<ApiEnv['Bindings']> {
  private async capacity(): Promise<InsightsCapacity> {
    const stored = await this.ctx.storage.get<unknown>(CAPACITY_KEY);
    const selfHosted = isSelfHostedPlatform(this.env);
    return stored === undefined
      ? defaultInsightsCapacity(selfHosted)
      : parseInsightsCapacity(stored, selfHosted);
  }

  /**
   * The capacity a tick runs with. Pokes store it, but a scheduler first woken by a
   * read, a submit or a deploy has none yet: it reads the saved setting once, so an
   * admin pause holds even when the poke of that save failed.
   */
  private async tickCapacity(): Promise<InsightsCapacity> {
    if ((await this.ctx.storage.get<unknown>(CAPACITY_KEY)) === undefined) {
      const saved = await readInsightsCapacity(
        createDb(this.env.HYPERDRIVE.connectionString),
        isSelfHostedPlatform(this.env),
      );
      // A poke that landed during the read is newer.
      if ((await this.ctx.storage.get<unknown>(CAPACITY_KEY)) === undefined) {
        await this.ctx.storage.put(CAPACITY_KEY, saved);
      }
    }
    return this.capacity();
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
    if (request.method === 'POST' && (url.pathname === '/poke' || url.pathname === '/tier2')) {
      const body = url.pathname === '/poke' ? await request.json().catch(() => null) : null;
      if (typeof body === 'object' && body !== null && 'capacity' in body) {
        await this.ctx.storage.put(
          CAPACITY_KEY,
          parseInsightsCapacity(body.capacity, isSelfHostedPlatform(this.env)),
        );
      }
      // /tier2: a report was submitted, approved or resumed. The hourly /poke also makes
      // the Tier 2 lane look at Postgres once (a backstop).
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
      // A read also starts a scheduler nothing has woken yet (a new install or upgrade).
      await this.armSoon();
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
      const strip = await stripMinimalInsights(db);
      const { more } = await clearSensitiveCustomReportResults(db);
      if (!strip.more && !more) {
        await this.ctx.storage.put(MINIMAL_CLEANED_KEY, true);
      }
    } catch (error) {
      console.error('[insights] minimal-mode cleanup failed', error);
    }
  }

  /**
   * The daily prune: Postgres only, so it has its own schedule (once a UTC day, from the
   * first alarm after midnight) and its own failure boundary. It runs whether or not the
   * scheduler is paused, held back by a 429 or without credentials, and whatever the daily
   * Analytics Engine pass or the list rebuilds did. Up to 4 rounds per alarm until done.
   */
  private async pruneDaily(capacity: InsightsCapacity, now: number): Promise<void> {
    const today = dayStart(now);
    if (((await this.ctx.storage.get<number>(PRUNE_DAY_KEY)) ?? -Infinity) >= today) {
      return;
    }
    try {
      const db = createDb(this.env.HYPERDRIVE.connectionString);
      let more = true;
      for (let round = 0; round < PRUNE_ROUNDS_PER_ALARM && more; round++) {
        ({ more } = await pruneInsights(db, now, capacity.coreDailyRetentionDays));
      }
      if (!more) {
        await this.ctx.storage.put(PRUNE_DAY_KEY, today);
      }
    } catch (error) {
      console.error('[insights] daily prune failed', error);
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    // The same stop as the cron: a disabled or staged platform reads nothing.
    if (await securityWorkPaused(this.env)) {
      await this.ctx.storage.setAlarm(now + PAUSED_RECHECK_MS);
      return;
    }
    await this.cleanUpMinimal();
    try {
      await this.tick(now);
    } finally {
      // After the tick has set its next alarm, on every exit path.
      await this.peopleLane();
    }
  }

  /**
   * People analytics (design doc 0108): Postgres only, so it runs paused, held back by a
   * 429 or without credentials. Its own budget and error handling keep it from holding up
   * or breaking the tick.
   */
  private async peopleLane(): Promise<void> {
    const minimal = this.env.PLATFORM_RUNTIME_LOGS === 'minimal';
    let more = false;
    try {
      ({ more } = await runPeopleLane({
        storage: this.ctx.storage,
        now: Date.now(),
        minimal,
        budgetMs: PEOPLE_LANE_BUDGET_MS,
        db: () => createDb(this.env.HYPERDRIVE.connectionString),
      }));
    } catch (error) {
      console.error('[people] lane failed', { code: peopleErrorCode(error) });
    }
    if (minimal) {
      return;
    }
    try {
      // A pause or a 429 can put the tick's alarm hours ahead. Bring it back to the lane's
      // next pass: a paused tick that wakes early reads nothing from Analytics Engine.
      // No alarm means the tick failed, and the runtime retries it.
      const due = peopleLaneDueAt(Date.now(), more);
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm !== null && alarm > due) {
        await this.ctx.storage.setAlarm(due);
      }
    } catch (error) {
      console.error('[people] alarm not set', { code: peopleErrorCode(error) });
    }
  }

  /** The Insights tick. Every exit sets the next alarm. */
  private async tick(now: number): Promise<void> {
    let capacity: InsightsCapacity;
    try {
      capacity = await this.tickCapacity();
    } catch (error) {
      // Without the saved setting a tick could ignore an admin pause: read nothing.
      console.error('[insights] capacity read failed', error);
      await this.ctx.storage.setAlarm(now + RETRY_MS);
      return;
    }
    await this.pruneDaily(capacity, now);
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
      });
      await this.ctx.storage.put(STATE_KEY, result.state);
      if (queued.length > 0) {
        // Keep what /boost queued while the tick ran; the rest is in the state now.
        const left = (await this.boostQueue()).filter(
          (boost) =>
            !queued.some(
              (taken) =>
                taken.projectId === boost.projectId &&
                taken.ownerId === boost.ownerId &&
                taken.at === boost.at,
            ),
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
