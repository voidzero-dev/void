/**
 * The Insights job plan (design doc 0107 "scheduler", D18): tick timing,
 * shards and their bundle slots, missed ranges, and the planned peak of a
 * 310 s budget window. Pure functions over plain data kept in the scheduler's
 * Durable Object storage.
 */
import { COUNTED_SPAN_MS } from '../../cloudflare-read-budget-store.ts';
import type { InsightTier, InsightsCapacity } from './capacity.ts';
import { INSIGHT_TIER_MINUTES } from './capacity.ts';
import type { ShardRange } from './core-query.ts';

export const MINUTE_MS = 60_000;
export const TICK_MS = 5 * MINUTE_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** Ticks run this long after each 5-minute boundary (Phase 0 check 5: rows land in 42-86 s). */
export const ALARM_LAG_MS = 2 * MINUTE_MS;
/** The lag while SETTLE keeps finding late rows (drift over 1% for 3 hours). */
export const DRIFT_ALARM_LAG_MS = 5 * MINUTE_MS;
/** CORE re-reads this much before its tier window, so late rows land. */
export const CORE_OVERLAP_MS = 10 * MINUTE_MS;
/**
 * Reads take 5m core rows only for hours this close to the current one; an older hour needs
 * SETTLE's 1h row.
 */
export const FIVE_MINUTE_READ_MS = 6 * HOUR_MS;
/** Missed spans older than this are not caught up; they are recorded as gaps. */
export const CATCH_UP_HORIZON_MS = 24 * HOUR_MS;
/** One catch-up call covers at most this much (SETTLE groups up to 6 hours by hour). */
const CATCH_UP_CHUNK_MS = 6 * HOUR_MS;
/** Calls in one hourly bundle per shard: SETTLE plus D1-D5. */
export const BUNDLE_CALLS = 6;
/** Calls of one shard's daily AE pass: CORE grouped by hour plus D1-D5 over the closed UTC day. */
export const DAILY_CALLS = 6;
/** Calls of one backfilled day: CORE grouped by hour plus D1-D5. */
export const DAY_JOB_CALLS = 6;
/** Calls of one caught-up DIMS hour: D1-D5. */
export const DIMS_HOUR_CALLS = 5;
/** Calls of one new-project pass per IN list: D1-D4. */
export const NEW_PASS_CALLS = 4;
/** A project whose first core row is younger than this gets the new-project pass. */
export const NEW_PROJECT_WINDOW_MS = 2 * HOUR_MS;
/** The new-project pass and a deploy boost run this often. */
export const FAST_PASS_MS = 15 * MINUTE_MS;
/** A deploy boost lasts this long. */
export const BOOST_WINDOW_MS = 2 * HOUR_MS;
/** The launch backfill reaches back this many closed days. */
export const BACKFILL_DAYS = 90;
/** Neighbours whose answers stayed small this long merge in the daily re-plan (a weekly cycle). */
export const QUIET_MS = 7 * DAY_MS;
/** No plan of more shards is looked at; a soft cap of 300 at the slowest tiers fits far fewer. */
const SHARD_LIMIT = 512;

/** Half-open `[from, to)` in epoch ms. */
export type Span = [number, number];

export type ShardState = {
  lo: string | null;
  hi: string | null;
  /**
   * Scheduled up to: CORE has written (or queued as missing) every 5m bucket before this.
   * Reads show `coreDone`, which only a commit moves.
   */
  coreThrough: number | null;
  /** The end of the newest CORE data committed to Postgres. */
  coreDone: number | null;
  /** Epoch ms of the tick that last committed CORE data of this shard. */
  coreDoneAt: number | null;
  /** SETTLE has written (or queued as missing) every hour before this. */
  settleThrough: number | null;
  /** Spans waiting for the catch-up lane, oldest first. */
  missingCore: Array<Span>;
  missingSettle: Array<Span>;
  /** Scheduled up to: D1-D5 have written (or queued as missing) every hour before this. */
  dimsThrough: number | null;
  /** The end of the newest hour of D1-D5 lists committed to Postgres. */
  dimsDone: number | null;
  /** Hours waiting for DIMS catch-up. */
  missingDims: Array<Span>;
  /** The daily pass has run every UTC day before this. */
  dailyThrough: number | null;
  /** Whole UTC days waiting for the backfill lane (launch backfill and missed daily passes). */
  missingDays: Array<Span>;
  /** The provisional checkpoint (epoch ms) each fast pass last covered. */
  provisional: { d1d4: number; d5: number };
  /**
   * HAVING floor a DIMS family needed to fit one answer when the shard cannot
   * split further, keyed `<family>:<hourly|daily>`.
   */
  floors: Record<string, number>;
  /**
   * Calls in a row that ran out of time, keyed `<family>:<hourly|daily>` like `floors`; the
   * second of one family splits a shard of 2+ projects. Only a commit of that family resets it.
   */
  slowCalls: Record<string, number>;
  /**
   * Since when every answer of this shard was small: no split signal (too large, sampled,
   * slow) and no answer over `SMALL_ANSWER_BYTES`. `null` until its first tick.
   */
  quietSince: number | null;
};

export function newShard(range: ShardRange): ShardState {
  return {
    lo: range.lo,
    hi: range.hi,
    coreThrough: null,
    coreDone: null,
    coreDoneAt: null,
    settleThrough: null,
    missingCore: [],
    missingSettle: [],
    dimsThrough: null,
    dimsDone: null,
    missingDims: [],
    dailyThrough: null,
    missingDays: [],
    provisional: { d1d4: 0, d5: 0 },
    floors: {},
    slowCalls: {},
    quietSince: null,
  };
}

/** Where committed data ends: before a missing span that reaches the scheduled watermark. */
function doneBefore(through: number | null, missing: ReadonlyArray<Span>): number | null {
  const last = missing.at(-1);
  return through !== null && last !== undefined && last[1] >= through ? last[0] : through;
}

/** Fills fields a shard stored before they existed. */
export function normalizeShard(shard: Partial<ShardState> & ShardRange): ShardState {
  const full = { ...newShard({ lo: shard.lo, hi: shard.hi }), ...shard };
  // Stored as one count for the whole shard before it was kept per family.
  if (typeof full.slowCalls !== 'object' || full.slowCalls === null) {
    full.slowCalls = {};
  }
  // Stored before the committed watermarks existed: derive them from the missing spans.
  if (shard.coreDone === undefined) {
    full.coreDone = doneBefore(full.coreThrough, full.missingCore);
  }
  if (shard.dimsDone === undefined) {
    full.dimsDone = doneBefore(full.dimsThrough, full.missingDims);
  }
  return full;
}

export function floorTo(at: number, sizeMs: number): number {
  return Math.floor(at / sizeMs) * sizeMs;
}

/** The 5-minute boundary a tick at `now` covers: the last one at least the lag ago. */
export function tickBoundary(now: number, lagMs: number = ALARM_LAG_MS): number {
  return floorTo(now - lagMs, TICK_MS);
}

/** The first run of a `sizeMs` cadence after `now`, `lagMs` after its boundary. */
export function nextRunAt(now: number, sizeMs: number, lagMs: number): number {
  return floorTo(now - lagMs, sizeMs) + sizeMs + lagMs;
}

/** When the tick after `now` should run. */
export function nextTickAt(now: number, lagMs: number = ALARM_LAG_MS): number {
  return nextRunAt(now, TICK_MS, lagMs);
}

export function tierMs(tier: InsightTier): number {
  return INSIGHT_TIER_MINUTES[tier] * MINUTE_MS;
}

/** CORE runs on boundaries that are multiples of its tier. */
export function coreDue(boundary: number, capacity: Pick<InsightsCapacity, 'coreTier'>): boolean {
  return boundary % tierMs(capacity.coreTier) === 0;
}

/** The 5-minute slot of the hour (0..11) a boundary falls in. */
export function slotOf(boundary: number): number {
  return Math.floor((boundary % HOUR_MS) / TICK_MS);
}

/** Shard `index` of `count` runs its hourly bundle in this slot: floor(i × slots / s). */
export function bundleSlot(index: number, count: number, slots: number): number {
  return Math.floor((index * slots) / count);
}

// ---------------------------------------------------------------------------
// Shard ranges. Project IDs are `proj_` + 12 characters of 0-9a-z (id.ts), so a
// bound is `proj_` + a 4-character base-36 prefix; 36^4 cut points are plenty.
// ---------------------------------------------------------------------------

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const PREFIX_LENGTH = 4;
const PREFIX_SPACE = 36 ** PREFIX_LENGTH;

function boundValue(bound: string | null, open: number): number {
  if (bound === null) {
    return open;
  }
  let value = 0;
  for (const char of bound.slice(5).padEnd(PREFIX_LENGTH, '0')) {
    value = value * 36 + ALPHABET.indexOf(char);
  }
  return value;
}

function boundText(value: number): string {
  let text = '';
  let rest = value;
  for (let index = 0; index < PREFIX_LENGTH; index++) {
    text = ALPHABET[rest % 36] + text;
    rest = Math.floor(rest / 36);
  }
  return `proj_${text}`;
}

/**
 * How many 4-character prefixes a shard covers. Project IDs are random, so this follows the
 * number of projects in it.
 */
export function shardWidth(range: ShardRange): number {
  return boundValue(range.hi, PREFIX_SPACE) - boundValue(range.lo, 0);
}

/**
 * Halves a shard's range. Both halves keep its watermarks and missed spans.
 * `null` when the range is one prefix wide and cannot be cut.
 */
export function splitShard(shard: ShardState): [ShardState, ShardState] | null {
  const lo = boundValue(shard.lo, 0);
  const hi = boundValue(shard.hi, PREFIX_SPACE);
  if (hi - lo < 2) {
    return null;
  }
  const middle = boundText(Math.floor((lo + hi) / 2));
  const copy = (range: ShardRange): ShardState => ({ ...structuredClone(shard), ...range });
  return [copy({ lo: shard.lo, hi: middle }), copy({ lo: middle, hi: shard.hi })];
}

/** The older of two watermarks; `null` (not started) wins, so the joined shard starts over. */
function older(left: number | null, right: number | null): number | null {
  return left === null || right === null ? null : Math.min(left, right);
}

/**
 * Joins two neighbouring shards. The joined shard keeps the older watermark of every lane
 * and every missed span of both, so nothing either one still owes is lost. What only one
 * of them had read is read again for both, and the upserts write the same rows.
 */
export function mergeShards(left: ShardState, right: ShardState): ShardState {
  const spans = (key: 'missingCore' | 'missingSettle' | 'missingDims' | 'missingDays') =>
    right[key].reduce((all, span) => addSpan(all, span), left[key]);
  return {
    lo: left.lo,
    hi: right.hi,
    coreThrough: older(left.coreThrough, right.coreThrough),
    coreDone: older(left.coreDone, right.coreDone),
    coreDoneAt: older(left.coreDoneAt, right.coreDoneAt),
    settleThrough: older(left.settleThrough, right.settleThrough),
    missingCore: spans('missingCore'),
    missingSettle: spans('missingSettle'),
    dimsThrough: older(left.dimsThrough, right.dimsThrough),
    dimsDone: older(left.dimsDone, right.dimsDone),
    missingDims: spans('missingDims'),
    dailyThrough: older(left.dailyThrough, right.dailyThrough),
    missingDays: spans('missingDays'),
    provisional: {
      d1d4: Math.min(left.provisional.d1d4, right.provisional.d1d4),
      d5: Math.min(left.provisional.d5, right.provisional.d5),
    },
    floors: {},
    slowCalls: {},
    quietSince:
      left.quietSince === null || right.quietSince === null
        ? null
        : Math.max(left.quietSince, right.quietSince),
  };
}

export function shardKey(shard: ShardRange): string {
  return `${shard.lo ?? ''}..${shard.hi ?? ''}`;
}

// ---------------------------------------------------------------------------
// Missed spans.
// ---------------------------------------------------------------------------

/** Adds `span` to a sorted list of spans, merging overlaps. */
export function addSpan(spans: ReadonlyArray<Span>, span: Span): Array<Span> {
  if (span[0] >= span[1]) {
    return spans.map((entry): Span => [entry[0], entry[1]]);
  }
  const merged: Array<Span> = [];
  let current: Span = [span[0], span[1]];
  for (const entry of [...spans].sort((left, right) => left[0] - right[0])) {
    if (entry[1] < current[0] || entry[0] > current[1]) {
      merged.push([entry[0], entry[1]]);
    } else {
      current = [Math.min(current[0], entry[0]), Math.max(current[1], entry[1])];
    }
  }
  merged.push(current);
  return merged.sort((left, right) => left[0] - right[0]);
}

/** Removes `span` from a list of spans. */
export function removeSpan(spans: ReadonlyArray<Span>, span: Span): Array<Span> {
  const kept: Array<Span> = [];
  for (const entry of spans) {
    if (entry[1] <= span[0] || entry[0] >= span[1]) {
      kept.push([entry[0], entry[1]]);
      continue;
    }
    if (entry[0] < span[0]) {
      kept.push([entry[0], span[0]]);
    }
    if (entry[1] > span[1]) {
      kept.push([span[1], entry[1]]);
    }
  }
  return kept;
}

/** Splits spans at `horizon`: the parts from it on are kept, older parts are gaps. */
export function trimSpans(spans: ReadonlyArray<Span>, horizon: number) {
  const kept: Array<Span> = [];
  const dropped: Array<Span> = [];
  for (const [from, to] of spans) {
    if (to <= horizon) {
      dropped.push([from, to]);
    } else if (from < horizon) {
      dropped.push([from, horizon]);
      kept.push([horizon, to]);
    } else {
      kept.push([from, to]);
    }
  }
  return { kept, dropped };
}

/** The newest chunk of at most `CATCH_UP_CHUNK_MS` from the spans, if any. */
export function newestChunk(spans: ReadonlyArray<Span>): Span | null {
  const last = spans.at(-1);
  if (!last) {
    return null;
  }
  return [Math.max(last[0], last[1] - CATCH_UP_CHUNK_MS), last[1]];
}

// ---------------------------------------------------------------------------
// Load. A 310 s window holds two ticks, so the peak is the busiest pair of
// neighbouring ticks in the hour.
// ---------------------------------------------------------------------------

/** Shard `index` of `count` runs its daily pass in this slot of hour 0 UTC: 10 min after its bundle. */
export function dailySlot(index: number, count: number, slots: number): number {
  return Math.min(11, bundleSlot(index, count, slots) + 2);
}

/** A fast (provisional) pass group: D1-D4 at the `d1d4` tier, D5 at the `d5` tier. */
export type FastGroup = 'd1d4' | 'd5';
const FAST_GROUP_CALLS: Readonly<Record<FastGroup, number>> = { d1d4: 4, d5: 1 };

function fastTierMinutes(
  group: FastGroup,
  capacity: Pick<InsightsCapacity, 'dimsTier'>,
): number | null {
  const minutes = INSIGHT_TIER_MINUTES[capacity.dimsTier[group]];
  return minutes < 60 ? minutes : null;
}

/**
 * Provisional checkpoints of a fast tier T (15 or 30 min): every T minutes
 * inside the hour. Shard `index` runs the checkpoint at minute m in slot
 * m/5 + 1 + floor(index × (T/5 − 1) / count), so a 30m D5 pass runs at
 * :35 … :55 and its shards spread over those slots.
 */
function provisionalRuns(
  group: FastGroup,
  index: number,
  count: number,
  capacity: Pick<InsightsCapacity, 'dimsTier'>,
): Array<{ minute: number; slot: number }> {
  const tier = fastTierMinutes(group, capacity);
  if (tier === null) {
    return [];
  }
  const width = tier / 5 - 1;
  const runs: Array<{ minute: number; slot: number }> = [];
  for (let minute = tier; minute < 60; minute += tier) {
    runs.push({ minute, slot: minute / 5 + 1 + Math.floor((index * width) / count) });
  }
  return runs;
}

/**
 * The newest provisional checkpoint (epoch ms) of this hour whose run slot
 * is at or before the boundary's slot, or `null`. A shard whose last covered
 * checkpoint is older runs the pass now; a missed checkpoint is never
 * replayed after its hour.
 */
export function provisionalCheckpoint(
  group: FastGroup,
  boundary: number,
  index: number,
  count: number,
  capacity: Pick<InsightsCapacity, 'dimsTier'>,
): number | null {
  const hour = floorTo(boundary, HOUR_MS);
  const slot = slotOf(boundary);
  let checkpoint: number | null = null;
  for (const run of provisionalRuns(group, index, count, capacity)) {
    if (run.slot <= slot) {
      checkpoint = hour + run.minute * MINUTE_MS;
    }
  }
  return checkpoint;
}

type PlanCapacity = Pick<InsightsCapacity, 'coreTier' | 'bundleSlots' | 'dimsTier'>;

/**
 * Planned calls of the main lanes at a boundary: CORE, the hourly bundles,
 * the fast provisional passes and (hour 0 UTC, unless `daily` is false) the
 * daily pass. New-project, boost, Tier 2 and catch-up calls are not planned;
 * they run only from what is left.
 */
export function plannedCalls(
  boundary: number,
  shardCount: number,
  capacity: PlanCapacity,
  options: Readonly<{ daily?: boolean }> = {},
): number {
  const slot = slotOf(boundary);
  const hourOfDay = Math.floor((boundary % DAY_MS) / HOUR_MS);
  let calls = coreDue(boundary, capacity) ? shardCount : 0;
  for (let index = 0; index < shardCount; index++) {
    if (bundleSlot(index, shardCount, capacity.bundleSlots) === slot) {
      calls += BUNDLE_CALLS;
    }
    for (const group of ['d1d4', 'd5'] as const) {
      for (const run of provisionalRuns(group, index, shardCount, capacity)) {
        if (run.slot === slot) {
          calls += FAST_GROUP_CALLS[group];
        }
      }
    }
    if (
      options.daily !== false &&
      hourOfDay === 0 &&
      dailySlot(index, shardCount, capacity.bundleSlots) === slot
    ) {
      calls += DAILY_CALLS;
    }
  }
  return calls;
}

/** The busiest 310 s window of the hour that holds `boundary`, from the plan alone. */
export function plannedPeak(
  boundary: number,
  shardCount: number,
  capacity: PlanCapacity,
  options: Readonly<{ daily?: boolean }> = {},
): number {
  const hour = floorTo(boundary, HOUR_MS);
  let peak = 0;
  for (let slot = 0; slot < 12; slot++) {
    const at = hour + slot * TICK_MS;
    peak = Math.max(
      peak,
      plannedCalls(at, shardCount, capacity, options) +
        plannedCalls(at - TICK_MS, shardCount, capacity, options),
    );
  }
  return peak;
}

/** An hour that is not hour 0 UTC, for the peak of an ordinary hour. */
const ORDINARY_HOUR = 12 * HOUR_MS;

type DegradeResult<C> = Readonly<{
  /** The capacity with the ladder steps applied. */
  capacity: C;
  /** 0 = none; 1 fast DIMS → 1h; 2 CORE 5m → 15m; 3 CORE 15m → 30m; 4 bundles over 11 slots. */
  step: number;
  /** The planned peak of an ordinary hour after the steps. */
  peak: number;
}>;

/**
 * The degrade ladder (plan "capacity"): while the planned peak of an
 * ordinary hour is over the soft cap, take the next step and look again.
 * The daily pass never degrades and is not part of this peak (it adds to
 * hour 0 only); DIMS never go slower than 1h.
 */
export function degradeLadder<C extends PlanCapacity & Pick<InsightsCapacity, 'insightsSoftCap'>>(
  capacity: C,
  shardCount: number,
): DegradeResult<C> {
  const peakOf = (value: C) => plannedPeak(ORDINARY_HOUR, shardCount, value, { daily: false });
  const steps: Array<(value: C) => C | null> = [
    (value) =>
      value.dimsTier.d5 === '1h' && value.dimsTier.d1d4 === '1h'
        ? null
        : { ...value, dimsTier: { d1d4: '1h', d5: '1h' } },
    (value) => (value.coreTier === '5m' ? { ...value, coreTier: '15m' } : null),
    (value) => (value.coreTier === '15m' ? { ...value, coreTier: '30m' } : null),
    (value) => (value.bundleSlots < 11 ? { ...value, bundleSlots: 11 } : null),
  ];
  let current = capacity;
  let step = 0;
  let peak = peakOf(current);
  for (let index = 0; index < steps.length && peak > capacity.insightsSoftCap; index++) {
    const next = steps[index](current);
    if (next) {
      current = next;
      step = index + 1;
      peak = peakOf(current);
    }
  }
  return { capacity: current, step, peak };
}

/** 5-minute ticks in a UTC day. */
export const DAY_TICKS = DAY_MS / TICK_MS;

/** The tick of its UTC day (0..287) a boundary falls in. */
export function tickOfDay(boundary: number): number {
  return Math.floor((boundary % DAY_MS) / TICK_MS);
}

/**
 * Planned Insights calls of each tick of a UTC day after the degrade ladder (hour 0 adds
 * the daily pass). The Tier 2 share of each tick is fitted around them.
 */
export function insightsDayPlan(
  capacity: PlanCapacity & Pick<InsightsCapacity, 'insightsSoftCap'>,
  shardCount: number,
): Array<number> {
  const planned = degradeLadder(capacity, shardCount).capacity;
  return Array.from({ length: DAY_TICKS }, (_, tick) =>
    plannedCalls(tick * TICK_MS, shardCount, planned),
  );
}

/**
 * The most shards the plan carries: with the ladder steps a tick takes at that count, the
 * busiest window of an ordinary hour stays within the soft cap, and no window or tick of the
 * day (hour 0 adds the daily pass) passes the scheduled window or the per-tick cap. The first
 * count that does not fit ends the search, so every count up to the cap fits. Past it, CORE
 * of the last shards would never run, so splits stop here and the quietest neighbours merge
 * back.
 */
export function maxShards(
  capacity: PlanCapacity & Pick<InsightsCapacity, 'insightsSoftCap' | 'scheduledWindow'>,
): number {
  const tickCap = Math.floor(capacity.scheduledWindow / 2);
  const fits = (count: number) => {
    // The same ladder a tick runs: it stops at the first step that fits the soft cap, so a
    // less degraded step can plan more in hour 0 than the slowest one.
    const ladder = degradeLadder(capacity, count);
    if (ladder.peak > capacity.insightsSoftCap) {
      return false;
    }
    // Hour 0 and the first tick of hour 1 hold every heavier window and tick of the day.
    for (let tick = 0; tick <= 12; tick++) {
      const calls = plannedCalls(DAY_MS + tick * TICK_MS, count, ladder.capacity);
      const window = calls + plannedCalls(DAY_MS + (tick - 1) * TICK_MS, count, ladder.capacity);
      if (calls > tickCap || window > capacity.scheduledWindow) {
        return false;
      }
    }
    return true;
  };
  let count = 1;
  while (count < SHARD_LIMIT && fits(count + 1)) {
    count++;
  }
  return count;
}

/** Calls this scheduler made inside the budget window that ends at `now`. */
export function recentCalls(record: ReadonlyArray<[number, number]>, now: number): number {
  let total = 0;
  for (const [at, calls] of record) {
    if (at + COUNTED_SPAN_MS > now) {
      total += calls;
    }
  }
  return total;
}
