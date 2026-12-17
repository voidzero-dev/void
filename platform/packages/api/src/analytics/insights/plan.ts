/**
 * The Insights job plan (design doc 0101 "scheduler", D18): tick timing,
 * shards and their bundle slots, missed ranges, and the planned peak of a
 * 310 s budget window. Pure functions over plain data kept in the scheduler's
 * Durable Object storage.
 */
import type { InsightsCapacity } from './capacity.ts';
import { INSIGHT_TIER_MINUTES } from './capacity.ts';
import type { ShardRange } from './core-query.ts';

export const MINUTE_MS = 60_000;
export const TICK_MS = 5 * MINUTE_MS;
export const HOUR_MS = 60 * MINUTE_MS;
/** Ticks run this long after each 5-minute boundary (Phase 0 check 5: rows land in 42-86 s). */
export const ALARM_LAG_MS = 2 * MINUTE_MS;
/** The lag while SETTLE keeps finding late rows (drift over 1% for 3 hours). */
export const DRIFT_ALARM_LAG_MS = 5 * MINUTE_MS;
/** CORE re-reads this much before its tier window, so late rows land. */
export const CORE_OVERLAP_MS = 10 * MINUTE_MS;
/** Missed spans older than this are not caught up; they are recorded as gaps. */
export const CATCH_UP_HORIZON_MS = 24 * HOUR_MS;
/** One catch-up call covers at most this much (SETTLE groups up to 6 hours by hour). */
export const CATCH_UP_CHUNK_MS = 6 * HOUR_MS;
/** Calls in one hourly bundle per shard. Phase 3 runs SETTLE only; DIMS add D1-D5 later. */
export const BUNDLE_CALLS = 1;
/** The budget counts a unit for 300 s plus one 10 s slot (`cloudflare-read-budget-store.ts`). */
export const BUDGET_SPAN_MS = 310_000;

/** Half-open `[from, to)` in epoch ms. */
export type Span = [number, number];

export type ShardState = {
  lo: string | null;
  hi: string | null;
  /** CORE has written (or recorded as missing) every 5m bucket before this. */
  coreThrough: number | null;
  /** SETTLE has written (or recorded as missing) every hour before this. */
  settleThrough: number | null;
  /** Spans waiting for the catch-up lane, oldest first. */
  missingCore: Array<Span>;
  missingSettle: Array<Span>;
  /** Rows of the last good CORE answer, for the admin page. */
  lastRows: number;
};

export function newShard(range: ShardRange): ShardState {
  return {
    lo: range.lo,
    hi: range.hi,
    coreThrough: null,
    settleThrough: null,
    missingCore: [],
    missingSettle: [],
    lastRows: 0,
  };
}

/** The 5-minute boundary a tick at `now` covers: the last one at least the lag ago. */
export function tickBoundary(now: number, lagMs: number = ALARM_LAG_MS): number {
  return Math.floor((now - lagMs) / TICK_MS) * TICK_MS;
}

/** When the tick after `now` should run. */
export function nextTickAt(now: number, lagMs: number = ALARM_LAG_MS): number {
  return tickBoundary(now, lagMs) + TICK_MS + lagMs;
}

export function coreTierMs(capacity: Pick<InsightsCapacity, 'coreTier'>): number {
  return INSIGHT_TIER_MINUTES[capacity.coreTier] * MINUTE_MS;
}

/** CORE runs on boundaries that are multiples of its tier. */
export function coreDue(boundary: number, capacity: Pick<InsightsCapacity, 'coreTier'>): boolean {
  return boundary % coreTierMs(capacity) === 0;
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
  const copy = (range: ShardRange): ShardState => ({
    ...shard,
    ...range,
    missingCore: shard.missingCore.map((span): Span => [span[0], span[1]]),
    missingSettle: shard.missingSettle.map((span): Span => [span[0], span[1]]),
  });
  return [copy({ lo: shard.lo, hi: middle }), copy({ lo: middle, hi: shard.hi })];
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

/** Planned calls of the main lanes (CORE and the hourly bundle) at a boundary. */
export function plannedCalls(
  boundary: number,
  shardCount: number,
  capacity: Pick<InsightsCapacity, 'coreTier' | 'bundleSlots'>,
): number {
  const slot = slotOf(boundary);
  let bundles = 0;
  for (let index = 0; index < shardCount; index++) {
    if (bundleSlot(index, shardCount, capacity.bundleSlots) === slot) {
      bundles++;
    }
  }
  return (coreDue(boundary, capacity) ? shardCount : 0) + bundles * BUNDLE_CALLS;
}

/** The busiest 310 s window of the hour that holds `boundary`, from the plan alone. */
export function plannedPeak(
  boundary: number,
  shardCount: number,
  capacity: Pick<InsightsCapacity, 'coreTier' | 'bundleSlots'>,
): number {
  const hour = Math.floor(boundary / HOUR_MS) * HOUR_MS;
  let peak = 0;
  for (let slot = 0; slot < 12; slot++) {
    const at = hour + slot * TICK_MS;
    peak = Math.max(
      peak,
      plannedCalls(at, shardCount, capacity) + plannedCalls(at - TICK_MS, shardCount, capacity),
    );
  }
  return peak;
}

/** Calls this scheduler made inside the budget window that ends at `now`. */
export function recentCalls(record: ReadonlyArray<[number, number]>, now: number): number {
  let total = 0;
  for (const [at, calls] of record) {
    if (at + BUDGET_SPAN_MS > now) {
      total += calls;
    }
  }
  return total;
}
