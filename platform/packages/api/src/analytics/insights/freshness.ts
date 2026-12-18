/**
 * How fresh the Insights rollups are, for the read path (design doc 0107 D22).
 *
 *   InsightsScheduler (DO) ── GET /freshness?project= ──▶ watermarks, tiers, next runs, held back
 *   API read path ── 30 s cache per isolate, 2 s timeout ──▶ meta fields on every body
 *
 * Asking the scheduler is a Durable Object call, not a Cloudflare API read, so it spends
 * no read budget. When the scheduler is not bound or does not answer, the read path
 * falls back to what Postgres shows (newest row, saved capacity) and never sets `stale`.
 */
import type { ApiEnv } from '../../env.ts';
import { isProjectId } from '../../id.ts';
import { boundedSchedulerCall } from '../custom-reports/scheduler-client.ts';
import { INSIGHT_TIER_MINUTES, tiersOf } from './capacity.ts';
import type { InsightTier, InsightsCapacity } from './capacity.ts';
import {
  FIVE_MINUTE_READ_MS,
  HOUR_MS,
  TICK_MS,
  addSpan,
  bundleSlot,
  floorTo,
  nextRunAt,
  tickBoundary,
  tierMs,
} from './plan.ts';
import type { ShardState, Span } from './plan.ts';
import type { InsightsGap, InsightsState } from './scheduler.ts';

type InsightsHeldBack = Readonly<{
  /**
   * A token 429, an administrator pause, CORE calls that keep failing (the newest
   * window is queued for catch-up), or the degrade ladder.
   */
  reason: 'rate_limited' | 'paused' | 'failing' | 'degraded';
  /** Epoch ms of the next run that can bring fresh numbers. */
  until: number;
}>;

/** What the scheduler knows about one project's rollups (or all, for the project list). */
export type InsightsFreshness = Readonly<{
  /** Epoch ms of the last tick that committed CORE data, or `null` before the first. */
  updatedAt: number | null;
  /** The newest CORE data committed to Postgres ends here (epoch ms). */
  coreThrough: number | null;
  /** The newest hour of committed lists ends here. */
  dimsThrough: number | null;
  /** The daily pass covers every UTC day before this. */
  dailyThrough: number | null;
  /** Tiers in use after the degrade ladder. */
  tiers: Readonly<{ core: InsightTier; d1d4: InsightTier; d5: InsightTier }>;
  nextCoreAt: number;
  nextDimsAt: number;
  heldBack: InsightsHeldBack | null;
  /** Recorded gaps, then the spans queued for catch-up (`pending`). */
  gaps: ReadonlyArray<InsightsGap>;
}>;

function shardHolds(shard: ShardState, projectId: string): boolean {
  return (
    (shard.lo === null || projectId >= shard.lo) && (shard.hi === null || projectId < shard.hi)
  );
}

/** A gap of the shard range that holds `projectId`; one recorded without a range holds all. */
function gapHolds(gap: InsightsGap, projectId: string): boolean {
  const lo = gap.lo ?? null;
  const hi = gap.hi ?? null;
  return (lo === null || projectId >= lo) && (hi === null || projectId < hi);
}

function oldest(values: ReadonlyArray<number | null>): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value === null) {
      return null;
    }
    result = result === null ? value : Math.min(result, value);
  }
  return result;
}

/** Whether the newest CORE window failed past its overlap: its span is queued for catch-up. */
function coreFailing(shard: ShardState): boolean {
  const last = shard.missingCore.at(-1);
  return last !== undefined && shard.coreThrough !== null && last[1] >= shard.coreThrough;
}

/**
 * The spans queued for catch-up, merged across `shards`, as pending gaps. A queued SETTLE
 * hour is a gap only once reads stop filling it from 5m rows (`FIVE_MINUTE_READ_MS`); before
 * then a missing 5m row is a CORE gap of its own.
 */
function pendingGaps(shards: ReadonlyArray<ShardState>, now: number): Array<InsightsGap> {
  const settleEnd = floorTo(now, HOUR_MS) - FIVE_MINUTE_READ_MS;
  const gaps: Array<InsightsGap> = [];
  for (const [family, key] of [
    ['core', 'missingCore'],
    ['settle', 'missingSettle'],
    ['dims', 'missingDims'],
  ] as const) {
    let spans: Array<Span> = [];
    for (const shard of shards) {
      for (const span of shard[key]) {
        spans = addSpan(spans, span);
      }
    }
    for (const [from, end] of spans) {
      const to = family === 'settle' ? Math.min(end, settleEnd) : end;
      if (from < to) {
        gaps.push({ family, from, to, pending: true });
      }
    }
  }
  return gaps;
}

/**
 * The scheduler's view for `projectId` (its shard), or for every shard when `projectId`
 * is null (the oldest watermark wins). Runs inside the Durable Object.
 */
export function computeInsightsFreshness(
  state: InsightsState,
  capacity: InsightsCapacity,
  projectId: string | null,
  now: number,
  lagMs: number,
): InsightsFreshness {
  const index =
    projectId === null ? -1 : state.shards.findIndex((shard) => shardHolds(shard, projectId));
  const shards = index >= 0 ? [state.shards[index]] : state.shards;
  const tiers = state.lastTick?.tiers ?? tiersOf(capacity);
  // Reads show what is committed; the scheduled watermarks only plan the next runs.
  const coreThrough = oldest(shards.map((shard) => shard.coreDone));
  const dimsThrough = oldest(shards.map((shard) => shard.dimsDone));
  const dimsPlanned = oldest(shards.map((shard) => shard.dimsThrough));
  let nextCoreAt = nextRunAt(now, tierMs(tiers.core), lagMs);
  // The hourly bundle for the hour ending at `dimsThrough + 1h` runs in the shard's slot.
  const slot = bundleSlot(Math.max(0, index), state.shards.length, tiers.bundleSlots);
  let nextDimsAt = (dimsPlanned ?? floorTo(now, HOUR_MS)) + HOUR_MS + slot * TICK_MS + lagMs;
  while (nextDimsAt <= now) {
    nextDimsAt += HOUR_MS;
  }
  if (tiers.d1d4 !== '1h') {
    nextDimsAt = Math.min(nextDimsAt, nextRunAt(now, tierMs(tiers.d1d4), lagMs));
  }
  let heldBack: InsightsHeldBack | null = null;
  if (state.pausedUntil > now) {
    heldBack = { reason: 'rate_limited', until: state.pausedUntil };
  } else if (capacity.paused) {
    heldBack = { reason: 'paused', until: nextCoreAt };
  } else if (shards.some(coreFailing)) {
    heldBack = { reason: 'failing', until: nextCoreAt };
  } else if (
    state.degradeStep > 0 &&
    INSIGHT_TIER_MINUTES[tiers.core] > INSIGHT_TIER_MINUTES[capacity.coreTier]
  ) {
    // Only a slower CORE counts: the legacy `stale` field makes released CLIs print
    // "platform is busy", which must stay true. Slower lists or a wider spread do not.
    heldBack = { reason: 'degraded', until: nextCoreAt };
  }
  if (heldBack && heldBack.until > nextCoreAt) {
    nextCoreAt = heldBack.until;
    nextDimsAt = Math.max(nextDimsAt, heldBack.until);
  }
  return {
    updatedAt: oldest(shards.map((shard) => shard.coreDoneAt)),
    coreThrough,
    dimsThrough,
    dailyThrough: oldest(shards.map((shard) => shard.dailyThrough)),
    tiers: { core: tiers.core, d1d4: tiers.d1d4, d5: tiers.d5 },
    nextCoreAt,
    nextDimsAt,
    heldBack,
    // One shard's gap is not missing data of a project in another shard; pending gaps come
    // from `shards`, which is already the project's own shard.
    gaps: [
      ...(projectId === null ? state.gaps : state.gaps.filter((gap) => gapHolds(gap, projectId))),
      ...pendingGaps(shards, now),
    ],
  };
}

// ---------------------------------------------------------------------------
// API side.
// ---------------------------------------------------------------------------

const FRESHNESS_CACHE_TTL_MS = 30_000;
const FRESHNESS_CACHE_MAX = 1000;
const freshnessCache = new Map<string, { at: number; value: InsightsFreshness | null }>();

/** Empties the per-isolate cache (tests). */
export function clearInsightsFreshnessCache(): void {
  freshnessCache.clear();
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isTier(value: unknown): value is InsightTier {
  return typeof value === 'string' && Object.hasOwn(INSIGHT_TIER_MINUTES, value);
}

/** Reads a `/freshness` answer leniently; anything malformed is `null`. */
function parseInsightsFreshness(value: unknown): InsightsFreshness | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const body = value as Record<string, unknown>;
  const tiers = (body.tiers ?? {}) as Record<string, unknown>;
  if (
    !isNumberOrNull(body.updatedAt) ||
    !isNumberOrNull(body.coreThrough) ||
    !isNumberOrNull(body.dimsThrough) ||
    !isNumberOrNull(body.dailyThrough) ||
    typeof body.nextCoreAt !== 'number' ||
    typeof body.nextDimsAt !== 'number' ||
    !isTier(tiers.core) ||
    !isTier(tiers.d1d4) ||
    !isTier(tiers.d5)
  ) {
    return null;
  }
  const held = body.heldBack as Record<string, unknown> | null | undefined;
  const reason = held?.reason;
  const heldBack: InsightsHeldBack | null =
    held &&
    (reason === 'rate_limited' ||
      reason === 'paused' ||
      reason === 'failing' ||
      reason === 'degraded') &&
    typeof held.until === 'number'
      ? { reason, until: held.until }
      : null;
  const gaps: Array<InsightsGap> = Array.isArray(body.gaps)
    ? body.gaps.flatMap((gap: unknown): Array<InsightsGap> => {
        const entry = gap as Record<string, unknown> | null;
        const family = entry?.family;
        return entry &&
          (family === 'core' || family === 'settle' || family === 'dims') &&
          typeof entry.from === 'number' &&
          typeof entry.to === 'number'
          ? [
              {
                family,
                from: entry.from,
                to: entry.to,
                ...(entry.pending === true ? { pending: true } : {}),
              },
            ]
          : [];
      })
    : [];
  return {
    updatedAt: body.updatedAt,
    coreThrough: body.coreThrough,
    dimsThrough: body.dimsThrough,
    dailyThrough: body.dailyThrough,
    tiers: { core: tiers.core, d1d4: tiers.d1d4, d5: tiers.d5 },
    nextCoreAt: body.nextCoreAt,
    nextDimsAt: body.nextDimsAt,
    heldBack,
    gaps,
  };
}

/**
 * The scheduler's freshness for `projectId` (or all projects), cached 30 s per isolate.
 * `null` when the scheduler is not bound, fails or takes over 2 s.
 */
export async function readInsightsFreshness(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>,
  projectId: string | null,
  now: number,
): Promise<InsightsFreshness | null> {
  const namespace = env.INSIGHTS_SCHEDULER;
  if (!namespace || (projectId !== null && !isProjectId(projectId))) {
    return null;
  }
  const key = projectId ?? '*';
  const hit = freshnessCache.get(key);
  if (hit && now >= hit.at && now - hit.at < FRESHNESS_CACHE_TTL_MS) {
    return hit.value;
  }
  let value: InsightsFreshness | null = null;
  try {
    const stub = namespace.get(namespace.idFromName('global'));
    const query = projectId === null ? '' : `?project=${projectId}`;
    value = await boundedSchedulerCall(async (signal) => {
      const response = await stub.fetch(`https://insights-scheduler/freshness${query}`, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return parseInsightsFreshness(await response.json());
    });
  } catch (error) {
    console.warn('[insights] scheduler freshness read failed', error);
  }
  freshnessCache.delete(key);
  freshnessCache.set(key, { at: now, value });
  while (freshnessCache.size > FRESHNESS_CACHE_MAX) {
    const first = freshnessCache.keys().next().value;
    if (first === undefined) {
      break;
    }
    freshnessCache.delete(first);
  }
  return value;
}

/**
 * Five-minute buckets of the project list end here: the scheduler's CORE watermark or,
 * without one, the newest boundary CORE has written by now (it runs 2 min after each).
 */
export function projectListEnd(freshness: InsightsFreshness | null, now: number): number {
  const current = floorTo(now, TICK_MS);
  const through = freshness?.coreThrough;
  if (through === null || through === undefined) {
    return tickBoundary(now);
  }
  // A stalled scheduler shows zeros rather than old traffic as recent; a slower CORE tier
  // (the degrade ladder) is not a stall.
  const allowed = Math.max(4 * TICK_MS, tierMs(freshness?.tiers.core ?? '5m') + 2 * TICK_MS);
  return Math.max(current - allowed, Math.min(current, floorTo(through, TICK_MS)));
}
