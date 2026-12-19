import type { VisitRangeId } from '@void/edge/visit-analytics';

/**
 * Replies of the project visit analytics routes, as the CLI reads them. They mirror
 * `ProjectAnalyticsBody`, `ProjectAnalyticsBreakdownBody` and `ProjectAnalyticsSettingsBody` in
 * `platform/packages/api/src/analytics/visit-queries.ts`, and the People switch reply; SDK
 * packages cannot import from `platform/`. The Insights report bodies keep only the fields the
 * CLI reads; the full shapes are in `platform/packages/api/src/analytics/insights/report-types.ts`.
 */

export type VisitTraffic = 'human' | 'bots' | 'all';

export const INSIGHT_TIERS = ['5m', '15m', '30m', '1h', '1d'] as const;
/** The 5 Insights refresh tiers. */
export type InsightTier = (typeof INSIGHT_TIERS)[number];

/**
 * Freshness fields of a body served from the Insights rollups. Older platforms and the live
 * `--path` read leave them out.
 */
export type InsightsMeta = {
  /** The platform's last update run; `null` before the first. */
  generatedAt: string | null;
  dataThrough: string | null;
  tier: InsightTier;
  /** Some number is an estimate: merged percentiles, a day spread over buckets, a cut list. */
  estimated: boolean;
  /** The project's oldest stored data, when it starts after the range does. */
  since?: string;
  gaps: Array<{ from: string; to: string }>;
  nextUpdateAt: string | null;
  lists?: {
    tier: InsightTier;
    dataThrough: string | null;
    nextUpdateAt: string | null;
    complete: boolean;
    provisional: boolean;
  };
};

/** `GET /projects/:id/analytics`. */
export type ProjectAnalyticsBody = Partial<InsightsMeta> & {
  projectId: string;
  range: VisitRangeId;
  from: string;
  to: string;
  bucketSeconds: number;
  /** The platform samples busy datasets, so counts are estimates. */
  estimated: boolean;
  enabled: boolean;
  /**
   * The saved setting is on, but the last change did not finish, so new page
   * views are not recorded yet. Older platforms leave it out.
   */
  settingPending?: boolean;
  /** The platform records no paths or referrers (minimal runtime logs). */
  pathsHidden: boolean;
  hosts: Array<string>;
  /** `traffic` filters only the five top lists. */
  filter: { host: string | null; path: string | null; traffic: VisitTraffic };
  /**
   * Humans and bots, whatever `filter.traffic` is: `views` = `humanViews` + `botViews`.
   * From the Insights rollups, `documentViews` and `navViews` split the views of the hours
   * the hourly lists hold, so they can add up to less than `views` in the current hour.
   */
  totals: {
    views: number;
    humanViews: number;
    botViews: number;
    documentViews: number;
    navViews: number;
  };
  series: Array<{ t: string; views: number; botViews: number }>;
  bots: {
    labels: Array<{ key: string; name: string; category: string; views: number }>;
    series: Array<{ t: string; human: number; byLabel: Record<string, number> }>;
  };
  /** `null` when paths are not recorded. */
  topPages: Array<{ path: string; views: number }> | null;
  /** `host: ''` is a direct visit or an unknown referrer; `null` when not recorded. */
  referrers: Array<{ host: string; views: number }> | null;
  countries: Array<{ code: string; views: number }>;
  devices: Array<{ device: string; views: number }>;
  browsers: Array<{ browser: string; views: number }>;
  /**
   * People analytics: the switch and the newest day's counts. Older platforms leave it out;
   * the counts are left out while it is off or before the first hourly update.
   */
  people?: {
    enabled: boolean;
    startedAt?: string;
    daily?: number;
    weekly?: number;
    monthly?: number;
  };
  /**
   * Set when the platform is busy and these are the last numbers it saved. Older
   * platforms leave it out.
   */
  stale?: { cachedAt: string; reason: 'rate_limited'; retryAfterSeconds: number };
};

/** `PUT /projects/:id/analytics/settings`. */
export type ProjectAnalyticsSettingsBody = {
  projectId: string;
  enabled: boolean;
};

/**
 * `PUT /projects/:id/analytics/people`. `startedAt` is when People was turned on, `null` while
 * off, as in the report's `people.startedAt`.
 */
export type ProjectPeopleSettingsBody = {
  projectId: string;
  enabled: boolean;
  startedAt: string | null;
};

export type ProjectAnalyticsQuery = {
  range: VisitRangeId;
  host: string;
  path: string;
  /** `null` leaves it out: the platform default (`human`, or a report's own). */
  traffic: VisitTraffic | null;
  /** One Insights report instead of the overview. */
  report?: InsightReportName;
};

export const INSIGHT_REPORTS = [
  'traffic',
  'pages',
  'sources',
  'audience',
  'bots',
  'errors',
  'performance',
  'deploys',
  'people',
] as const;
export type InsightReportName = (typeof INSIGHT_REPORTS)[number];

/** Common fields of `GET /projects/:id/analytics?report=<name>`. */
type InsightsReportBase = InsightsMeta & {
  range: VisitRangeId;
  pathsHidden: boolean;
  /** The filters applied; `traffic` is the report's own when it takes one value. */
  filter: { host: string | null; traffic: VisitTraffic };
  stale?: { retryAfterSeconds: number };
};

/** Why a list is `null`: minimal runtime logs, or the analytics switch is off. */
type InsightsHidden = 'not_recorded' | 'analytics_off' | null;

type TrafficReportBody = InsightsReportBase & {
  report: 'traffic';
  requestsWholeProject: boolean;
  viewsHidden: boolean;
  totals: {
    requests: number;
    bytes: number;
    views: number;
    visits: number;
    apiRequests: number;
    botShare: number;
    cachedShare: number | null;
    change: {
      requests: number | null;
      bytes: number | null;
      views: number | null;
      visits: number | null;
    };
  };
  series: Array<{ byType: Record<string, { requests: number }> }>;
};

type PageEntry = { host: string; path: string; views: number; visits: number };

type PagesReportBody = InsightsReportBase & {
  report: 'pages';
  hidden: InsightsHidden;
  pages: Array<PageEntry> | null;
  landing: Array<PageEntry> | null;
};

type ReferrerGroup = 'direct' | 'search' | 'social' | 'ai' | 'other';

type SourcesReportBody = InsightsReportBase & {
  report: 'sources';
  hidden: InsightsHidden;
  referrers: Array<{
    referrer: string;
    group: ReferrerGroup;
    views: number;
    visits: number;
  }> | null;
  groups: Record<ReferrerGroup, { views: number }> | null;
};

type AudienceReportBody = InsightsReportBase & {
  report: 'audience';
  countries: Array<{ code: string; views: number; requests: number }>;
  devices: Array<{ device: string; views: number }>;
  browsers: Array<{ browser: string; views: number }>;
};

export type BotsReportBody = InsightsReportBase & {
  report: 'bots';
  hidden: InsightsHidden;
  crawlers: Array<{
    label: string;
    group: string;
    requests: number;
    views: number;
    bytes: number;
    lastSeen: string | null;
    status: { s2xx: number; s3xx: number; s4xx: number; s5xx: number };
    classes: Record<string, number>;
  }>;
  groups: Array<{ group: string; requests: number; views: number }>;
  series: Array<{ t: string; byGroup: Record<string, number> }>;
  files: Array<{
    host: string;
    label: string;
    path: string;
    class: string;
    statusClass: string;
    requests: number;
    views: number;
    bytes: number;
    lastSeen: string | null;
  }> | null;
  cards: { llms: { requests: number }; robots: { requests: number } };
};

type FailingPath = {
  path: string;
  type: string;
  status: string;
  requests: number;
  lastSeen: string | null;
};

export type ErrorsReportBody = InsightsReportBase & {
  report: 'errors';
  /** Totals, rates and series count all traffic; `filter.traffic` applies to `topPaths` only. */
  totalsAllTraffic: boolean;
  totals: {
    requests: number;
    s4xx: number;
    s404: number;
    s5xx: number;
    botS4xx: number;
    platformFailures: number;
  };
  rate5xx: number;
  rate4xxExcl404: number;
  count404: number;
  bot4xxShare: number;
  series: Array<{ t: string; requests: number; s4xx: number; s404: number; s5xx: number }>;
  topPaths: { s5xx: Array<FailingPath>; s404: Array<FailingPath> } | null;
};

type PerformanceReportBody = InsightsReportBase & {
  report: 'performance';
  byType: Array<{ type: string; requests: number; p50: number | null; p95: number | null }>;
  slowPaths: Array<{ path: string; type: string; requests: number; p95: number | null }> | null;
};

type DeploysReportBody = InsightsReportBase & {
  report: 'deploys';
  deploys: Array<{
    id: string;
    deployedAt: string;
    commit: string | null;
    requestsPerHour: number | null;
    rate5xx: number | null;
    p95Approx: number | null;
    vsPrevious: {
      enoughTraffic: boolean;
      before: { rate5xx: number } | null;
      after: { rate5xx: number } | null;
    };
  }>;
  rollbacks: Array<{ t: string; from: string; to: string }>;
};

type PeopleActive = { day: string; daily: number; weekly: number; monthly: number };

/** People signed in through Cloudflare Access, per UTC day. Counts are exact. */
export type PeopleReportBody = InsightsReportBase & {
  report: 'people';
  /**
   * `startedAt` is when People was last turned on, `null` while off. While it is on,
   * `accessProtected` says whether Project Zero Trust protects the project; older platforms
   * leave it out.
   */
  people: { enabled: boolean; startedAt: string | null; accessProtected?: boolean };
  active: PeopleActive | null;
  series: Array<PeopleActive & { new: number; partial?: boolean }>;
  newByWeek: Array<{ week: string; people: number }>;
  /** `null` is a group under 5. */
  cohorts: Array<{ week: string; people: number; weeks: Array<number | null> }>;
  areas: Array<{ area: string; people: number }> | null;
  areasHidden: number;
};

export type InsightsReportBody =
  | TrafficReportBody
  | PagesReportBody
  | SourcesReportBody
  | AudienceReportBody
  | BotsReportBody
  | ErrorsReportBody
  | PerformanceReportBody
  | DeploysReportBody
  | PeopleReportBody;

/** A column `--by` groups views on. The CLI's `ua` is `userAgent`. */
export type AnalyticsBreakdownColumn = 'path' | 'userAgent';

/** `GET /projects/:id/analytics/breakdown`: views grouped by page path, raw user agent, or both. */
export type ProjectAnalyticsBreakdownBody = {
  projectId: string;
  range: VisitRangeId;
  from: string;
  to: string;
  by: Array<AnalyticsBreakdownColumn>;
  limit: number;
  /** The platform samples busy datasets, so counts are estimates. */
  estimated: boolean;
  enabled: boolean;
  settingPending?: boolean;
  /** The platform records no paths or user agents (minimal runtime logs); `rows` is `null`. */
  pathsHidden: boolean;
  hosts: Array<string>;
  filter: { host: string | null; path: string | null; traffic: VisitTraffic };
  /**
   * Most viewed first; only the `by` columns are set. `userAgent: ''` is a view with no stored
   * user agent: recorded before the platform kept them, or sent without the header.
   */
  rows: Array<{ path?: string; userAgent?: string; views: number }> | null;
  /** The least viewed rows were left out to keep the response small. Missing on older platforms. */
  truncated?: boolean;
  stale?: { cachedAt: string; reason: 'rate_limited'; retryAfterSeconds: number };
};

export type ProjectAnalyticsBreakdownQuery = ProjectAnalyticsQuery & {
  by: ReadonlyArray<AnalyticsBreakdownColumn>;
  limit: number;
};
