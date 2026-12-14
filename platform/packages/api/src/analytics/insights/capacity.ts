/**
 * Insights capacity settings (`platform_settings['insights:capacity']`, design
 * doc 0101 "capacity") and the per-tick call cap.
 *
 * The stored value is a partial object: every field that is missing or out of
 * range falls back to its default, so an older or hand-edited row never stops
 * the scheduler. The hourly cron reads it from Postgres and hands it to the
 * scheduler with its poke, so a tick with no traffic needs no Postgres
 * connection.
 */
import { SCHEDULED_LIMIT_RANGE } from '../../cloudflare-read-budget-store.ts';
import type { DbOrTx } from '../../db.ts';
import { getPlatformSetting } from '../../platform-settings.ts';

export const INSIGHTS_CAPACITY_SETTING = 'insights:capacity';

/** The 5 refresh tiers, in minutes. */
export const INSIGHT_TIERS = ['5m', '15m', '30m', '1h', '1d'] as const;
export type InsightTier = (typeof INSIGHT_TIERS)[number];
export const INSIGHT_TIER_MINUTES: Readonly<Record<InsightTier, number>> = {
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '1d': 1440,
};

/** CORE may run at 5m, 15m, 30m or 1h. */
const CORE_TIERS: ReadonlyArray<InsightTier> = ['5m', '15m', '30m', '1h'];
/** DIMS never run slower than 1h. */
const DIMS_TIERS: ReadonlyArray<InsightTier> = ['15m', '30m', '1h'];

export type InsightsCapacity = Readonly<{
  /** Scheduled units per 5 min in the shared counter (50-300). */
  scheduledWindow: number;
  /** Soft cap on the planned Insights peak per 310 s window. */
  insightsSoftCap: number;
  boostCap: number;
  tier2Per5Min: number;
  tier2PerDay: number;
  /** Catch-up and backfill calls per 5 min, taken only from unused units. */
  catchupPer5Min: number;
  coreTier: InsightTier;
  dimsTier: Readonly<{ d1d4: InsightTier; d5: InsightTier }>;
  /** 5-minute slots the hourly bundles spread over (10, or 11 at the last degrade step). */
  bundleSlots: number;
  deployBoost: boolean;
  autoApprove: boolean;
  /** Projects per shard to aim for; `null` lets splits decide. */
  shardSize: number | null;
  /** An administrator paused the scheduler. */
  paused: boolean;
  coreDailyRetentionDays: number;
}>;

/** Defaults: hosted (no `PLATFORM_INSTALLATION_ID`) and self-hosted differ in a few tiers. */
export function defaultInsightsCapacity(selfHosted: boolean): InsightsCapacity {
  return {
    scheduledWindow: 150,
    insightsSoftCap: 80,
    boostCap: 10,
    tier2Per5Min: 60,
    tier2PerDay: 10_000,
    catchupPer5Min: 20,
    // A ~10-min write gap lets a scale-to-zero Postgres sleep on self-hosted installs.
    coreTier: selfHosted ? '15m' : '5m',
    dimsTier: { d1d4: '1h', d5: selfHosted ? '1h' : '30m' },
    bundleSlots: 10,
    deployBoost: true,
    autoApprove: !selfHosted,
    shardSize: null,
    paused: false,
    coreDailyRetentionDays: 91,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integerIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

function tierIn(
  value: unknown,
  allowed: ReadonlyArray<InsightTier>,
  fallback: InsightTier,
): InsightTier {
  return typeof value === 'string' && (allowed as ReadonlyArray<string>).includes(value)
    ? (value as InsightTier)
    : fallback;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Reads a stored value field by field; anything invalid takes its default. */
export function parseInsightsCapacity(value: unknown, selfHosted: boolean): InsightsCapacity {
  const defaults = defaultInsightsCapacity(selfHosted);
  const stored = isRecord(value) ? value : {};
  const dims = isRecord(stored.dimsTier) ? stored.dimsTier : {};
  const scheduledWindow = integerIn(
    stored.scheduledWindow,
    SCHEDULED_LIMIT_RANGE.min,
    SCHEDULED_LIMIT_RANGE.max,
    defaults.scheduledWindow,
  );
  return {
    scheduledWindow,
    insightsSoftCap: integerIn(
      stored.insightsSoftCap,
      1,
      scheduledWindow,
      Math.min(defaults.insightsSoftCap, scheduledWindow),
    ),
    boostCap: integerIn(stored.boostCap, 0, scheduledWindow, defaults.boostCap),
    tier2Per5Min: integerIn(stored.tier2Per5Min, 0, scheduledWindow, defaults.tier2Per5Min),
    tier2PerDay: integerIn(stored.tier2PerDay, 0, 100_000, defaults.tier2PerDay),
    catchupPer5Min: integerIn(stored.catchupPer5Min, 0, scheduledWindow, defaults.catchupPer5Min),
    coreTier: tierIn(stored.coreTier, CORE_TIERS, defaults.coreTier),
    dimsTier: {
      d1d4: tierIn(dims.d1d4, DIMS_TIERS, defaults.dimsTier.d1d4),
      d5: tierIn(dims.d5, DIMS_TIERS, defaults.dimsTier.d5),
    },
    bundleSlots: integerIn(stored.bundleSlots, 10, 11, defaults.bundleSlots),
    deployBoost: booleanOr(stored.deployBoost, defaults.deployBoost),
    autoApprove: booleanOr(stored.autoApprove, defaults.autoApprove),
    shardSize:
      stored.shardSize === null || stored.shardSize === undefined
        ? defaults.shardSize
        : integerIn(stored.shardSize, 10, 100_000, 0) || defaults.shardSize,
    paused: booleanOr(stored.paused, defaults.paused),
    coreDailyRetentionDays: integerIn(
      stored.coreDailyRetentionDays,
      91,
      181,
      defaults.coreDailyRetentionDays,
    ),
  };
}

export function isSelfHostedPlatform(env: { PLATFORM_INSTALLATION_ID?: string }): boolean {
  return Boolean(env.PLATFORM_INSTALLATION_ID);
}

/** The saved capacity, or the defaults when the row was never written. */
export async function readInsightsCapacity(
  db: DbOrTx,
  selfHosted: boolean,
): Promise<InsightsCapacity> {
  return parseInsightsCapacity(await getPlatformSetting(db, INSIGHTS_CAPACITY_SETTING), selfHosted);
}

// ---------------------------------------------------------------------------
// Rate-limit backoff (Phase 0 check 6). Analytics Engine SQL answers carry
// `ratelimit: "default";r=1199;t=1`, but `r` did not count down the 5-minute
// window, so the scheduler uses a fixed per-tick cap and reads the header only
// as a cheap extra stop.
// ---------------------------------------------------------------------------

/** Below this remaining count the low-priority lanes skip a tick. */
const RATELIMIT_LOW_REMAINING = 200;

/**
 * The `r` parameter of a `Ratelimit` header (`"default";r=1199;t=1`), or
 * `null` when the header is missing or has none. Parsed by hand: split on `;`,
 * then on the first `=`.
 */
export function ratelimitRemaining(header: string | null | undefined): number | null {
  if (!header) {
    return null;
  }
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals < 0 || part.slice(0, equals).trim() !== 'r') {
      continue;
    }
    const text = part.slice(equals + 1).trim();
    if (text.length === 0 || text.length > 9) {
      return null;
    }
    for (const char of text) {
      if (char < '0' || char > '9') {
        return null;
      }
    }
    return Number(text);
  }
  return null;
}

/**
 * The per-tick cap. Two ticks fit in one 310 s window, so half the window per
 * tick can never take the whole window. A last `Ratelimit` remaining under
 * 200 also makes the Tier 2, boost, new-project and catch-up lanes sit out.
 */
export function tickCallCap(
  capacity: Pick<InsightsCapacity, 'scheduledWindow'>,
  lastRemaining: number | null,
) {
  return {
    cap: Math.floor(capacity.scheduledWindow / 2),
    skipLowLanes: lastRemaining !== null && lastRemaining < RATELIMIT_LOW_REMAINING,
    mode: 'fixed' as const,
  };
}

/** The tiers in use, as the tick report and the freshness answer show them. */
export function tiersOf(capacity: InsightsCapacity) {
  const { coreTier: core, dimsTier, bundleSlots } = capacity;
  return { core, d1d4: dimsTier.d1d4, d5: dimsTier.d5, bundleSlots };
}
