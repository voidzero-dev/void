// Analytics Engine SQL for visit analytics, read from the `void_requests` rows
// dispatch writes (see platform/packages/dispatch/README.md, "Request rows"):
//
//   blob1 project ID · blob7 view kind · blob8 path · blob9 host
//   blob10 referrer host · blob11 country · blob12 device · blob13 browser
//   blob14 bot label · blob15 bot group ('' = human) · double5 = 1 for a view
//
// Every count is SUM(_sample_interval * double5) over rows with double5 > 0, so
// rows that are not page views (and rows written before the view fields
// existed) never count. Every string reaches the SQL through
// `analyticsStringLiteral`; column names and filters come from fixed tables.

import type { VisitRange, VisitRangeId } from '@void/edge/visit-analytics';
import { analyticsStringLiteral, formatAnalyticsDate } from '../routes/usage.ts';

export type VisitTraffic = 'human' | 'bots' | 'all';

const TRAFFIC_FILTERS: Readonly<Record<VisitTraffic, string>> = {
  human: "\n      AND blob15 = ''",
  bots: "\n      AND blob15 != ''",
  all: '',
};

export function isVisitTraffic(value: string): value is VisitTraffic {
  return Object.hasOwn(TRAFFIC_FILTERS, value);
}

/** Rows in each top list. */
export const VISIT_TOP_LIMIT = 10;
/** Named bot labels kept in `bots.labels`; the rest fold into `other`. */
export const VISIT_BOT_LABEL_LIMIT = 6;

export type VisitTopListName = 'pages' | 'referrers' | 'countries' | 'devices' | 'browsers';
export type VisitQueryName = 'series' | VisitTopListName;

// Fixed column per top list; nothing user-supplied picks a column.
const TOP_LIST_COLUMNS: Readonly<Record<VisitTopListName, string>> = {
  pages: 'blob8',
  referrers: 'blob10',
  countries: 'blob11',
  devices: 'blob12',
  browsers: 'blob13',
};

export interface VisitWindow {
  /** Start of the first bucket. */
  from: Date;
  to: Date;
  bucketSeconds: number;
  /** Unix seconds of every bucket start, oldest first. */
  buckets: ReadonlyArray<number>;
}

/** Buckets aligned to UTC multiples of the bucket size; the last one holds `now`. */
export function visitWindow(range: VisitRange, now: Date): VisitWindow {
  const size = range.bucketSeconds;
  const last = Math.floor(now.getTime() / 1000 / size) * size;
  const first = last - (range.buckets - 1) * size;
  const buckets = Array.from({ length: range.buckets }, (_, index) => first + index * size);
  return { from: new Date(first * 1000), to: now, bucketSeconds: size, buckets };
}

export interface VisitQueryInput {
  dataset: string;
  projectId: string;
  window: VisitWindow;
  host: string | null;
  path: string | null;
  traffic: VisitTraffic;
  /**
   * `PLATFORM_RUNTIME_LOGS=minimal`: no path or referrer is stored, so neither
   * is queried (rows written before the switch still hold them).
   */
  pathsHidden: boolean;
  /** Referrer rows to ask for; the caller drops the project's own hosts afterwards. */
  referrerLimit: number;
}

export interface VisitQuery {
  name: VisitQueryName;
  sql: string;
}

function baseWhere(input: VisitQueryInput): string {
  let where = `blob1 = ${analyticsStringLiteral(input.projectId)}
      AND double5 > 0
      AND timestamp >= toDateTime(${analyticsStringLiteral(formatAnalyticsDate(input.window.from))})`;
  if (input.host !== null) {
    where += `\n      AND blob9 = ${analyticsStringLiteral(input.host)}`;
  }
  if (input.path !== null) {
    where += `\n      AND blob8 = ${analyticsStringLiteral(input.path)}`;
  }
  return where;
}

/**
 * The series query (Q1) and the top lists (Q2-Q6). Only the top lists follow
 * `traffic`; the series is grouped by bot label and never filtered by it, so
 * the totals and both charts always count humans and bots.
 */
export function buildVisitQueries(input: VisitQueryInput): Array<VisitQuery> {
  const where = baseWhere(input);
  const size = input.window.bucketSeconds;
  const queries: Array<VisitQuery> = [
    {
      name: 'series',
      sql: `
    SELECT
      intDiv(toUnixTimestamp(timestamp), ${size}) * ${size} AS bucket,
      blob7 AS kind,
      blob14 AS bot_label,
      blob15 AS bot_group,
      SUM(_sample_interval * double5) AS views
    FROM ${input.dataset}
    WHERE ${where}
    GROUP BY bucket, kind, bot_label, bot_group
  `,
    },
  ];
  for (const name of Object.keys(TOP_LIST_COLUMNS) as Array<VisitTopListName>) {
    if (input.pathsHidden && (name === 'pages' || name === 'referrers')) {
      continue;
    }
    const limit = name === 'referrers' ? input.referrerLimit : VISIT_TOP_LIMIT;
    queries.push({
      name,
      sql: `
    SELECT
      ${TOP_LIST_COLUMNS[name]} AS value,
      SUM(_sample_interval * double5) AS views
    FROM ${input.dataset}
    WHERE ${where}${TRAFFIC_FILTERS[input.traffic]}
    GROUP BY value
    ORDER BY views DESC
    LIMIT ${limit}
  `,
    });
  }
  return queries;
}

// Rows as Analytics Engine returns them. Numbers can arrive as strings (64-bit
// integers are quoted in JSON), so every field is read through count() or text().
export interface VisitSeriesRow {
  bucket?: unknown;
  kind?: unknown;
  bot_label?: unknown;
  bot_group?: unknown;
  views?: unknown;
}

export interface VisitTopRow {
  value?: unknown;
  views?: unknown;
}

export interface VisitRows {
  series: ReadonlyArray<VisitSeriesRow>;
  pages: ReadonlyArray<VisitTopRow> | null;
  referrers: ReadonlyArray<VisitTopRow> | null;
  countries: ReadonlyArray<VisitTopRow>;
  devices: ReadonlyArray<VisitTopRow>;
  browsers: ReadonlyArray<VisitTopRow>;
}

export const EMPTY_VISIT_ROWS: VisitRows = {
  series: [],
  pages: [],
  referrers: [],
  countries: [],
  devices: [],
  browsers: [],
};

export interface VisitBotLabel {
  key: string;
  name: string;
  category: string;
  views: number;
}

/** `GET /projects/:id/analytics`. */
export interface ProjectAnalyticsBody {
  projectId: string;
  range: VisitRangeId;
  from: string;
  to: string;
  bucketSeconds: number;
  /** Analytics Engine samples busy datasets, so counts are estimates. */
  estimated: boolean;
  /**
   * Whether dispatch records new page views: the saved setting is on and the
   * ROUTING off marker is gone.
   */
  enabled: boolean;
  /**
   * The saved setting is on but dispatch still finds the off marker, so new
   * page views are not recorded: the last settings change failed part way.
   * Saving the setting again makes the two agree.
   */
  settingPending: boolean;
  /** `PLATFORM_RUNTIME_LOGS=minimal`: paths and referrers are not shown. */
  pathsHidden: boolean;
  hosts: Array<string>;
  /** `traffic` filters only the five top lists. */
  filter: { host: string | null; path: string | null; traffic: VisitTraffic };
  /** Humans and bots, whatever `filter.traffic` is: `views` = `humanViews` + `botViews`. */
  totals: {
    views: number;
    humanViews: number;
    botViews: number;
    documentViews: number;
    navViews: number;
  };
  /** `views` counts humans and bots; `botViews` is the bot part of it. */
  series: Array<{ t: string; views: number; botViews: number }>;
  bots: {
    labels: Array<VisitBotLabel>;
    series: Array<{ t: string; human: number; byLabel: Record<string, number> }>;
  };
  /** `null` when paths are not recorded (`pathsHidden`). */
  topPages: Array<{ path: string; views: number }> | null;
  /**
   * `host: ''` is a direct visit or an unknown referrer. `null` when referrers
   * are not recorded (`pathsHidden`).
   */
  referrers: Array<{ host: string; views: number }> | null;
  countries: Array<{ code: string; views: number }>;
  devices: Array<{ device: string; views: number }>;
  browsers: Array<{ browser: string; views: number }>;
  /**
   * Set when the platform is busy (its Cloudflare read budget is used up, or
   * Cloudflare rate limited it) and this is the last copy, from `cachedAt`.
   * `enabled` and `settingPending` are always current.
   */
  stale?: VisitStale;
}

export interface VisitStale {
  /** ISO time the numbers were read. */
  cachedAt: string;
  reason: 'rate_limited';
  /** Seconds until fresh numbers can load. */
  retryAfterSeconds: number;
}

/** `PUT /projects/:id/analytics/settings`. */
export interface ProjectAnalyticsSettingsBody {
  projectId: string;
  enabled: boolean;
}

const OTHER_BOTS_KEY = 'other';

function count(value: unknown): number {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(number) ? number : 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** ISO time without milliseconds, as `2026-11-29T12:00:00Z`. */
export function visitTime(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function withoutWww(host: string): string {
  return host.startsWith('www.') ? host.slice(4) : host;
}

/**
 * Keep the top bot labels by views (ties by name) and fold the rest into one
 * `other` entry. A label's category is the group it was seen with most.
 */
export function foldBotLabels(
  totals: ReadonlyMap<string, ReadonlyMap<string, number>>,
  limit = VISIT_BOT_LABEL_LIMIT,
): Array<VisitBotLabel> {
  const labels: Array<VisitBotLabel> = [];
  for (const [key, groups] of totals) {
    let views = 0;
    let category = OTHER_BOTS_KEY;
    let categoryViews = -1;
    for (const [group, groupViews] of groups) {
      views += groupViews;
      if (groupViews > categoryViews) {
        category = group;
        categoryViews = groupViews;
      }
    }
    labels.push({ key, name: key, category, views });
  }
  labels.sort((a, b) => b.views - a.views || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const kept = labels.slice(0, limit);
  const rest = labels.slice(limit);
  const restViews = rest.reduce((sum, label) => sum + label.views, 0);
  if (rest.length > 0) {
    kept.push({ key: OTHER_BOTS_KEY, name: 'Other bots', category: 'other', views: restViews });
  }
  return kept;
}

export interface VisitBodyInput {
  projectId: string;
  range: VisitRangeId;
  window: VisitWindow;
  enabled: boolean;
  /** Defaults to false. */
  settingPending?: boolean;
  pathsHidden: boolean;
  hosts: ReadonlyArray<string>;
  filter: ProjectAnalyticsBody['filter'];
  rows: VisitRows;
}

function rounded(value: number): number {
  return Math.round(value);
}

function topList(rows: ReadonlyArray<VisitTopRow>): Array<{ value: string; views: number }> {
  return rows.map((row) => ({ value: text(row.value), views: rounded(count(row.views)) }));
}

/** Shape the query rows into the response, filling every empty bucket with zeros. */
export function buildVisitBody(input: VisitBodyInput): ProjectAnalyticsBody {
  const { window, rows, filter } = input;
  const index = new Map(window.buckets.map((bucket, position) => [bucket, position]));
  const human = window.buckets.map(() => 0);
  const bot = window.buckets.map(() => 0);
  const byLabel = window.buckets.map(() => new Map<string, number>());
  const labelGroups = new Map<string, Map<string, number>>();
  let documentViews = 0;
  let navViews = 0;

  for (const row of rows.series) {
    const position = index.get(count(row.bucket));
    const views = count(row.views);
    if (position === undefined || views <= 0) {
      continue;
    }
    const group = text(row.bot_group);
    const isBot = group !== '';
    if (isBot) {
      bot[position] += views;
      const label = text(row.bot_label) || 'Other bot';
      const perBucket = byLabel[position];
      perBucket.set(label, (perBucket.get(label) ?? 0) + views);
      const groups = labelGroups.get(label) ?? new Map<string, number>();
      groups.set(group, (groups.get(group) ?? 0) + views);
      labelGroups.set(label, groups);
    } else {
      human[position] += views;
    }
    if (text(row.kind) === 'nav') {
      navViews += views;
    } else {
      documentViews += views;
    }
  }

  const labels = foldBotLabels(labelGroups);
  const namedKeys = new Set(labels.map((label) => label.key));
  namedKeys.delete(OTHER_BOTS_KEY);
  const hasOther = labels.some((label) => label.key === OTHER_BOTS_KEY);
  const humanViews = human.reduce((sum, value) => sum + value, 0);
  const botViews = bot.reduce((sum, value) => sum + value, 0);
  const times = window.buckets.map((bucket) => visitTime(new Date(bucket * 1000)));
  const ownHosts = new Set(input.hosts.map(withoutWww));

  return {
    projectId: input.projectId,
    range: input.range,
    from: visitTime(window.from),
    to: visitTime(window.to),
    bucketSeconds: window.bucketSeconds,
    estimated: true,
    enabled: input.enabled,
    settingPending: input.settingPending ?? false,
    pathsHidden: input.pathsHidden,
    hosts: [...input.hosts],
    filter,
    totals: {
      views: rounded(humanViews + botViews),
      humanViews: rounded(humanViews),
      botViews: rounded(botViews),
      documentViews: rounded(documentViews),
      navViews: rounded(navViews),
    },
    series: times.map((t, position) => ({
      t,
      views: rounded(human[position] + bot[position]),
      botViews: rounded(bot[position]),
    })),
    bots: {
      labels: labels.map((label) => ({ ...label, views: rounded(label.views) })),
      series: times.map((t, position) => {
        const counts: Record<string, number> = {};
        for (const key of namedKeys) {
          counts[key] = 0;
        }
        if (hasOther) {
          counts[OTHER_BOTS_KEY] = 0;
        }
        for (const [label, views] of byLabel[position]) {
          const key = namedKeys.has(label) ? label : OTHER_BOTS_KEY;
          counts[key] += views;
        }
        for (const key of Object.keys(counts)) {
          counts[key] = rounded(counts[key]);
        }
        return { t, human: rounded(human[position]), byLabel: counts };
      }),
    },
    topPages: input.pathsHidden
      ? null
      : topList(rows.pages ?? []).map(({ value, views }) => ({ path: value, views })),
    referrers: input.pathsHidden
      ? null
      : topList(rows.referrers ?? [])
          .filter(({ value }) => value === '' || !ownHosts.has(withoutWww(value)))
          .slice(0, VISIT_TOP_LIMIT)
          .map(({ value, views }) => ({ host: value, views })),
    countries: topList(rows.countries).map(({ value, views }) => ({ code: value, views })),
    devices: topList(rows.devices).map(({ value, views }) => ({ device: value, views })),
    browsers: topList(rows.browsers).map(({ value, views }) => ({ browser: value, views })),
  };
}
