// Text for the Insights tabs that depends on the platform's schedule: the
// freshness line, the first-update empty states and the daily-list note. Pure
// functions, so the loader and tests can call them.
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { InsightTier, InsightsReportBody } from './api.ts';

type Meta = Pick<
  InsightsReportBody,
  'generatedAt' | 'tier' | 'since' | 'gaps' | 'nextUpdateAt' | 'lists'
>;
type Lists = NonNullable<InsightsReportBody['lists']>;

export const NOT_RECORDED = 'Not recorded on this platform (minimal runtime logs).';
export const VIEWS_OFF = 'Page views are off for this project.';
export const INCOMPLETE = 'Top list may miss items.';

const TIER_TEXT: Readonly<Record<InsightTier, string>> = {
  '5m': '5 min',
  '15m': '15 min',
  '30m': '30 min',
  '1h': 'hour',
  '1d': 'day',
};

/** "5 min", "15 min", "30 min", "hour" or "day". */
export function tierText(tier: InsightTier): string {
  return TIER_TEXT[tier] ?? tier;
}

/** "every 5 min" or "hourly". */
function cadence(tier: InsightTier): string {
  return tier === '1h' ? 'hourly' : tier === '1d' ? 'daily' : `every ${tierText(tier)}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** `HH:MM UTC` of an ISO time, or `null` for a value that is not a time. */
export function clock(iso: string | null | undefined): string | null {
  const time = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(time)) {
    return null;
  }
  const date = new Date(time);
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** `Dec 1`, in UTC. */
export function shortDate(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time)
    ? new Date(time).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      })
    : iso;
}

/** "less than a minute ago", "4 min ago", "3 hours ago" or "2 days ago". */
export function ago(iso: string, now: number): string {
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) {
    return 'less than a minute ago';
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  }
  return `${Math.floor(hours / 24)} days ago`;
}

/**
 * "Updated 4 min ago · every 5 min · lists hourly", with where the data starts and
 * how many spans have no data. Before the first run: "Not updated yet · first update
 * at 10:20 UTC · every 5 min".
 */
export function freshnessLine(meta: Meta, now: number): string {
  const parts: Array<string> = [];
  if (meta.generatedAt) {
    parts.push(`Updated ${ago(meta.generatedAt, now)}`);
  } else {
    parts.push('Not updated yet');
    const first = clock(meta.nextUpdateAt);
    if (first) {
      parts.push(`first update at ${first}`);
    }
  }
  parts.push(cadence(meta.tier));
  if (meta.lists && meta.lists.tier !== meta.tier) {
    parts.push(`lists ${cadence(meta.lists.tier)}`);
  }
  if (meta.since) {
    parts.push(`data since ${shortDate(meta.since)}`);
  }
  const gaps = meta.gaps.length;
  if (gaps > 0) {
    parts.push(gaps === 1 ? '1 span has no data' : `${gaps} spans have no data`);
  }
  return parts.join(' · ');
}

/** The Traffic empty state for a project with no request yet. */
export function trafficEmptyText(tier: InsightTier, nextUpdateAt: string | null): string {
  const next = clock(nextUpdateAt);
  return `Traffic appears within ${tierText(tier)} of the first request.${next ? ` Next update at ${next}.` : ''}`;
}

/**
 * The empty state of a list: before its first pass, "Top pages: first update at
 * 10:20 UTC, then hourly"; after it, `emptyText`.
 */
export function listEmptyText(title: string, lists: Lists | undefined, emptyText: string): string {
  if (lists && lists.dataThrough === null) {
    const next = clock(lists.nextUpdateAt);
    return next
      ? `${title}: first update at ${next}, then ${cadence(lists.tier)}.`
      : `${title}: the first update has not run yet.`;
  }
  return emptyText;
}

/** 30d and 90d lists before the first daily build are merged from what is stored. */
export function dailyListNote(range: VisitRangeId, lists: Lists | undefined): string | null {
  if ((range !== '30d' && range !== '90d') || !lists || lists.prebuilt) {
    return null;
  }
  return 'Lists are merged from the days stored so far. The full daily list is built after 00:10 UTC.';
}

/** `0.034` as `3.4%`; `null` as `–`. */
export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '–';
  }
  const scaled = value * 100;
  if (scaled > 0 && scaled < 0.1) {
    return '<0.1%';
  }
  return `${scaled.toFixed(scaled < 10 ? 1 : 0)}%`;
}

/** A change against the previous period, such as `+12%`, or `''`. */
export function change(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '';
  }
  return `${value > 0 ? '+' : ''}${percent(value)} vs previous`;
}

/** `1.2 MB`. */
export function bytes(value: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit++;
  }
  return `${unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

/** `120 ms` or `1.4 s`; `null` as `–`. */
export function ms(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '–';
  }
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
}
