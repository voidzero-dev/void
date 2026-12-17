/**
 * Tier 2 caps (design doc 0101 "Phase 8 as built", plan decision D16).
 *
 * Per OWNER, across all of their projects, because hosted plans have no
 * project-count limit. Stored in `platform_settings['plans:insights-caps']`
 * as `{ <planId>: { reports, tiers, runsPerDay, previewsPerHour,
 * submitsPerHour, boost } }`, read whenever a cap is checked. A plan without
 * an entry (or a field that is missing or invalid) takes the default below.
 *
 *   plan              reports  tiers             runs/day  previews/h  submits/h  boost
 *   free (hosted)     2        1h, 1d            48        10          5          no
 *   solo (hosted)     5        15m, 30m, 1h, 1d  500       20          10         yes
 *   pro (hosted)      20       all 5             2,000     40          20         yes
 *   other (hosted)    0 = ∞    all 5             2,000     40          20         yes
 *   any (self-hosted) 0 = ∞    all 5             2,000     40          20         yes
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
  runsPerDay: number;
  previewsPerHour: number;
  submitsPerHour: number;
  /** Deploy boost of the Insights path lists after a deploy goes live. */
  boost: boolean;
}>;

export type StoredTier2Caps = Readonly<Record<string, Tier2Caps>>;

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
export const TIER2_HEADROOM = 10;

const ALL_TIERS: ReadonlyArray<InsightTier> = INSIGHT_TIERS;

const UNLIMITED: Tier2Caps = {
  reports: 0,
  tiers: ALL_TIERS,
  runsPerDay: 2000,
  previewsPerHour: 40,
  submitsPerHour: 20,
  boost: true,
};

const HOSTED_DEFAULTS = new Map<string, Tier2Caps>([
  [
    'free',
    {
      reports: 2,
      tiers: ['1h', '1d'],
      runsPerDay: 48,
      previewsPerHour: 10,
      submitsPerHour: 5,
      boost: false,
    },
  ],
  [
    'solo',
    {
      reports: 5,
      tiers: ['15m', '30m', '1h', '1d'],
      runsPerDay: 500,
      previewsPerHour: 20,
      submitsPerHour: 10,
      boost: true,
    },
  ],
  ['pro', { ...UNLIMITED, reports: 20 }],
]);

/** The caps a plan has when the setting holds no entry for it. */
export function defaultTier2Caps(planId: string, selfHosted: boolean): Tier2Caps {
  if (selfHosted) {
    return UNLIMITED;
  }
  return HOSTED_DEFAULTS.get(planId) ?? UNLIMITED;
}

function isRecord(value: unknown): value is Record<string, unknown> {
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
  const tiers = ALL_TIERS.filter((tier) => value.includes(tier));
  return tiers.length > 0 ? tiers : fallback;
}

/** One stored entry, field by field over `fallback`. */
export function parseTier2Caps(value: unknown, fallback: Tier2Caps): Tier2Caps {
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
export function tier2CapsFor(stored: unknown, planId: string, selfHosted: boolean): Tier2Caps {
  const fallback = defaultTier2Caps(planId, selfHosted);
  const entry = isRecord(stored) && Object.hasOwn(stored, planId) ? stored[planId] : undefined;
  return entry === undefined ? fallback : parseTier2Caps(entry, fallback);
}

/** The raw stored setting: one entry per plan, each read by `tier2CapsFor`. */
export type StoredTier2CapsValue = Readonly<Record<string, unknown>>;

export async function readStoredTier2Caps(db: DbOrTx): Promise<StoredTier2CapsValue> {
  const value = await getPlatformSetting(db, INSIGHTS_CAPS_SETTING);
  return isRecord(value) ? value : {};
}

/** The owner's plan and caps; `null` when the owner is gone. */
export async function readOwnerTier2Caps(
  db: DbOrTx,
  ownerId: string,
  selfHosted: boolean,
): Promise<{ plan: string; caps: Tier2Caps } | null> {
  const result = await db.execute<{ plan: string; value: unknown }>(sql`
    SELECT u.plan, s.value FROM users u
    LEFT JOIN platform_settings s ON s.key = ${INSIGHTS_CAPS_SETTING}
    WHERE u.id = ${ownerId}`);
  const row = result.rows[0];
  return row ? { plan: row.plan, caps: tier2CapsFor(row.value, row.plan, selfHosted) } : null;
}

/** Saves one plan's caps, keeping the other entries. */
export async function writeTier2Caps(
  db: DbOrTx,
  planId: string,
  caps: Tier2Caps,
): Promise<StoredTier2Caps> {
  const stored = await readStoredTier2Caps(db);
  const next: Record<string, unknown> = isRecord(stored) ? { ...stored } : {};
  next[planId] = {
    reports: caps.reports,
    tiers: [...caps.tiers],
    runsPerDay: caps.runsPerDay,
    previewsPerHour: caps.previewsPerHour,
    submitsPerHour: caps.submitsPerHour,
    boost: caps.boost,
  };
  await setPlatformSetting(
    db,
    INSIGHTS_CAPS_SETTING,
    next as Parameters<typeof setPlatformSetting>[2],
  );
  return next as StoredTier2Caps;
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

export function isInsightTier(value: unknown): value is InsightTier {
  return typeof value === 'string' && (ALL_TIERS as ReadonlyArray<string>).includes(value);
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
