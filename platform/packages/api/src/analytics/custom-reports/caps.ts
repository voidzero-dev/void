/**
 * Tier 2 caps (design doc 0107 "Phase 8 as built", plan decision D16).
 *
 * Void has no built-in per-owner limits: a platform administrator sets them
 * per plan. Per OWNER, across all of their projects, because hosted plans
 * have no project-count limit. Stored in
 * `platform_settings['plans:insights-caps']` as `{ <planId>: { reports,
 * tiers, runsPerDay, previewsPerHour, submitsPerHour, boost } }`, read
 * whenever a cap is checked. A plan without an entry (or a field that is
 * missing or invalid) takes the default below, on hosted and self-hosted
 * platforms alike.
 *
 *   plan   reports  tiers  runs/day  previews/h  submits/h  boost
 *   any    0        all 5  0         0           0          yes
 *
 * 0 means no limit in every number field. The platform-wide Tier 2 share and
 * daily cap ('insights:capacity') still apply to every owner.
 */
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { getPlatformSetting, setPlatformSetting } from '../../platform-settings.ts';
import { INSIGHT_TIERS, INSIGHT_TIER_MINUTES } from '../insights/capacity.ts';
import type { InsightTier, InsightsCapacity } from '../insights/capacity.ts';

export const INSIGHTS_CAPS_SETTING = 'plans:insights-caps';

export type Tier2Caps = Readonly<{
  /** Reports that may run at once; 0 = no limit. */
  reports: number;
  tiers: ReadonlyArray<InsightTier>;
  /** Scheduled runs a day; 0 = no limit. */
  runsPerDay: number;
  /** Previews an hour; 0 = no limit. */
  previewsPerHour: number;
  /** Submits an hour; 0 = no limit. */
  submitsPerHour: number;
  /** Deploy boost of the Insights path lists after a deploy goes live. */
  boost: boolean;
}>;

/** Scheduled runs a day per tier. */
export const TIER_RUNS_PER_DAY: Readonly<Record<InsightTier, number>> = {
  '5m': 288,
  '15m': 96,
  '30m': 48,
  '1h': 24,
  '1d': 1,
};

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;

/** The longest window a tier may read: 5m ≤ 24h; 15m, 30m ≤ 7d; 1h ≤ 30d; 1d ≤ 90d. */
export const TIER_MAX_WINDOW_SECONDS: Readonly<Record<InsightTier, number>> = {
  '5m': DAY_SECONDS,
  '15m': 7 * DAY_SECONDS,
  '30m': 7 * DAY_SECONDS,
  '1h': 30 * DAY_SECONDS,
  '1d': 90 * DAY_SECONDS,
};

export const DEFAULT_REPORT_TIER: InsightTier = '1h';
export const DEFAULT_REPORT_WINDOW_SECONDS = 7 * DAY_SECONDS;
/** A preview reads 1 hour by default and 24 hours at most, and returns at most 100 rows. */
export const DEFAULT_PREVIEW_WINDOW_SECONDS = HOUR_SECONDS;
export const MAX_PREVIEW_WINDOW_SECONDS = DAY_SECONDS;
export const PREVIEW_MAX_ROWS = 100;
/** Default and highest row cap of a scheduled run. */
export const MAX_ROW_CAP = 10_000;
/** Units the Tier 2 share leaves for retries and splits (plan "capacity"). */
const TIER2_HEADROOM = 10;

/** The caps of a plan the setting holds no entry for: no limit. */
export const DEFAULT_TIER2_CAPS: Tier2Caps = {
  reports: 0,
  tiers: INSIGHT_TIERS,
  runsPerDay: 0,
  previewsPerHour: 0,
  submitsPerHour: 0,
  boost: true,
};

/** Whether `used + more` stays within `limit`, where a limit of 0 means no limit. */
export function withinLimit(limit: number, used: number, more = 1): boolean {
  return limit === 0 || used + more <= limit;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wholeIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

function tiersOr(value: unknown, fallback: ReadonlyArray<InsightTier>): ReadonlyArray<InsightTier> {
  if (!Array.isArray(value)) {
    return fallback;
  }
  const tiers = INSIGHT_TIERS.filter((tier) => value.includes(tier));
  return tiers.length > 0 ? tiers : fallback;
}

/** One stored entry, field by field over `fallback`. */
function parseTier2Caps(value: unknown, fallback: Tier2Caps): Tier2Caps {
  const stored = isRecord(value) ? value : {};
  return {
    reports: wholeIn(stored.reports, 0, 10_000, fallback.reports),
    tiers: tiersOr(stored.tiers, fallback.tiers),
    runsPerDay: wholeIn(stored.runsPerDay, 0, 1_000_000, fallback.runsPerDay),
    previewsPerHour: wholeIn(stored.previewsPerHour, 0, 10_000, fallback.previewsPerHour),
    submitsPerHour: wholeIn(stored.submitsPerHour, 0, 10_000, fallback.submitsPerHour),
    boost: typeof stored.boost === 'boolean' ? stored.boost : fallback.boost,
  };
}

/** The caps of `planId` from a stored setting value. */
export function tier2CapsFor(stored: unknown, planId: string): Tier2Caps {
  const entry = isRecord(stored) && Object.hasOwn(stored, planId) ? stored[planId] : undefined;
  return entry === undefined ? DEFAULT_TIER2_CAPS : parseTier2Caps(entry, DEFAULT_TIER2_CAPS);
}

/** The raw stored setting: one entry per plan, each read by `tier2CapsFor`. */
export async function readStoredTier2Caps(db: DbOrTx): Promise<Record<string, unknown>> {
  const value = await getPlatformSetting(db, INSIGHTS_CAPS_SETTING);
  return isRecord(value) ? value : {};
}

/** The owner's plan and caps; `null` when the owner is gone. */
export async function readOwnerTier2Caps(
  db: DbOrTx,
  ownerId: string,
): Promise<{ plan: string; caps: Tier2Caps } | null> {
  const result = await db.execute<{ plan: string; value: unknown }>(sql`
    SELECT u.plan, s.value FROM users u
    LEFT JOIN platform_settings s ON s.key = ${INSIGHTS_CAPS_SETTING}
    WHERE u.id = ${ownerId}`);
  const row = result.rows[0];
  return row ? { plan: row.plan, caps: tier2CapsFor(row.value, row.plan) } : null;
}

/** Saves one plan's caps, keeping the other entries. */
export async function writeTier2Caps(db: DbOrTx, planId: string, caps: Tier2Caps): Promise<void> {
  const next = {
    ...(await readStoredTier2Caps(db)),
    [planId]: { ...caps, tiers: [...caps.tiers] },
  };
  await setPlatformSetting(
    db,
    INSIGHTS_CAPS_SETTING,
    next as Parameters<typeof setPlatformSetting>[2],
  );
}

/** Average scheduled calls per 5 minutes of one report at `tier`. */
export function tier2LoadPer5Min(tier: InsightTier): number {
  return 5 / INSIGHT_TIER_MINUTES[tier];
}

/**
 * The Tier 2 share of one 5-minute window: what the Insights peak, the
 * deploy boost and 10 units of headroom leave, at most `tier2Per5Min`.
 * Tier 2 never takes Insights' share.
 */
export function tier2Share(
  capacity: Pick<InsightsCapacity, 'scheduledWindow' | 'boostCap' | 'tier2Per5Min'>,
  insightsPeak: number,
): number {
  return Math.max(
    0,
    Math.min(
      capacity.tier2Per5Min,
      capacity.scheduledWindow - insightsPeak - capacity.boostCap - TIER2_HEADROOM,
    ),
  );
}

/**
 * Tier 2 calls each tick of a UTC day may make, from the Insights calls planned in each
 * tick (`insightsDayPlan`). A 310 s window holds two ticks, so a tick takes half the share
 * its busier window leaves; two neighbouring ticks then stay within their window's share,
 * and no estimate, retry or late run of one tick can take the next tick's room. A tick
 * also leaves the per-tick cap room for its own Insights calls, the boost and the
 * headroom. Admission checks a report's run times against these numbers and the lane
 * spends at most the number of its tick, so an admitted run fits its tick.
 */
export function tier2TickShares(
  capacity: Pick<InsightsCapacity, 'scheduledWindow' | 'boostCap' | 'tier2Per5Min'>,
  insights: ReadonlyArray<number>,
): Array<number> {
  const ticks = insights.length;
  const tickCap = Math.floor(capacity.scheduledWindow / 2);
  return insights.map((calls, tick) => {
    const busier = Math.max(
      insights[(tick + ticks - 1) % ticks] + calls,
      calls + insights[(tick + 1) % ticks],
    );
    return Math.max(
      0,
      Math.min(
        Math.floor(tier2Share(capacity, busier) / 2),
        tickCap - calls - capacity.boostCap - TIER2_HEADROOM,
      ),
    );
  });
}

export function isInsightTier(value: unknown): value is InsightTier {
  return typeof value === 'string' && (INSIGHT_TIERS as ReadonlyArray<string>).includes(value);
}

/**
 * A window like `24h`, `7d` or `90d`, in seconds, or `null`. Parsed by hand:
 * digits, then one unit letter (`m`, `h` or `d`).
 */
export function parseWindowText(value: unknown): number | null {
  if (typeof value !== 'string' || value.length < 2 || value.length > 6) {
    return null;
  }
  const unit = value.at(-1);
  const digits = value.slice(0, -1);
  for (const char of digits) {
    if (char < '0' || char > '9') {
      return null;
    }
  }
  const amount = Number(digits);
  if (!Number.isSafeInteger(amount) || amount < 1 || digits.startsWith('0')) {
    return null;
  }
  const scale = unit === 'm' ? 60 : unit === 'h' ? HOUR_SECONDS : unit === 'd' ? DAY_SECONDS : 0;
  return scale === 0 ? null : amount * scale;
}

/** `604800` → `7d`, `3600` → `1h`, `1800` → `30m`. */
export function formatWindow(seconds: number): string {
  if (seconds % DAY_SECONDS === 0) {
    return `${seconds / DAY_SECONDS}d`;
  }
  if (seconds % HOUR_SECONDS === 0) {
    return `${seconds / HOUR_SECONDS}h`;
  }
  return `${Math.round(seconds / 60)}m`;
}
