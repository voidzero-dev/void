import type { VisitRangeId } from '@void/edge/visit-analytics';

/**
 * Replies of the project visit analytics routes, as the CLI reads them. They mirror
 * `ProjectAnalyticsBody`, `ProjectAnalyticsBreakdownBody` and `ProjectAnalyticsSettingsBody` in
 * `platform/packages/api/src/analytics/visit-queries.ts` and the Insights report bodies in
 * `platform/packages/api/src/analytics/insights/report-types.ts`; SDK packages cannot import
 * from `platform/`.
 */

export type VisitTraffic = 'human' | 'bots' | 'all';

/** The 5 Insights refresh tiers. */
export type InsightTier = '5m' | '15m' | '30m' | '1h' | '1d';

/**
 * Freshness fields of a body served from the Insights rollups. Mirrors `InsightsMeta` in
 * `platform/packages/api/src/analytics/insights/report-types.ts`. Older platforms and the live
 * `--path` read leave them out.
 */
export type InsightsMeta = {
  /** The platform's last update run; `null` before the first. */
  generatedAt: string | null;
  dataThrough: string | null;
  tier: InsightTier;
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
    /** 30d/90d lists from the daily build; older platforms leave it out. */
    prebuilt?: boolean;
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
  /** Humans and bots, whatever `filter.traffic` is: `views` = `humanViews` + `botViews`. */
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
  referrers: Array<{ host: string; views: number; visits?: number }> | null;
  countries: Array<{ code: string; views: number }>;
  devices: Array<{ device: string; views: number }>;
  browsers: Array<{ browser: string; views: number }>;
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

export type ProjectAnalyticsQuery = {
  range: VisitRangeId;
  host: string;
  path: string;
  traffic: VisitTraffic;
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
] as const;
export type InsightReportName = (typeof INSIGHT_REPORTS)[number];

type Stale = { cachedAt: string; reason: 'rate_limited'; retryAfterSeconds: number };

/** Common fields of `GET /projects/:id/analytics?report=<name>`. */
export type InsightsReportBase = InsightsMeta & {
  projectId: string;
  range: VisitRangeId;
  from: string;
  to: string;
  bucketSeconds: number;
  enabled: boolean;
  settingPending: boolean;
  pathsHidden: boolean;
  hosts: Array<string>;
  filter: { host: string | null; path: null; traffic: VisitTraffic };
  stale?: Stale;
  /** Production deploys that went live inside the range; older platforms leave it out. */
  markers?: Array<{ id: string; deployedAt: string }>;
};

/** Why a list is `null`: minimal runtime logs, or the analytics switch is off. */
export type InsightsHidden = 'not_recorded' | 'analytics_off' | null;

export type TrafficReportBody = InsightsReportBase & {
  report: 'traffic';
  requestsWholeProject: boolean;
  viewsHidden: boolean;
  totals: {
    requests: number;
    bytes: number;
    views: number;
    visits: number;
    botRequests: number;
    botViews: number;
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
  series: Array<{
    t: string;
    requests: number;
    bytes: number;
    views: number;
    botViews: number;
    visits: number;
    byType: Record<string, { requests: number; bytes: number }>;
    cache: { hit: number; stale: number; miss: number; bypass: number; storage: number };
  }>;
};

export type PageEntry = { host: string; path: string; views: number; visits: number };

export type PagesReportBody = InsightsReportBase & {
  report: 'pages';
  hidden: InsightsHidden;
  pages: Array<PageEntry> | null;
  landing: Array<PageEntry> | null;
  kinds: { document: number; nav: number } | null;
  other: { views: number; visits: number } | null;
};

export type ReferrerGroup = 'direct' | 'search' | 'social' | 'ai' | 'other';

export type SourcesReportBody = InsightsReportBase & {
  report: 'sources';
  hidden: InsightsHidden;
  referrers: Array<{
    referrer: string;
    group: ReferrerGroup;
    views: number;
    visits: number;
  }> | null;
  groups: Record<ReferrerGroup, { views: number; visits: number }> | null;
  directShare: number | null;
  refPages: Array<{ referrer: string; path: string; views: number; visits: number }> | null;
};

type AudienceEntry = { views: number; requests: number };

export type AudienceReportBody = InsightsReportBase & {
  report: 'audience';
  countries: Array<AudienceEntry & { code: string }>;
  devices: Array<AudienceEntry & { device: string }>;
  browsers: Array<AudienceEntry & { browser: string }>;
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

type LatencyPoint = { p50: number | null; p95: number | null; exact: boolean };

export type PerformanceReportBody = InsightsReportBase & {
  report: 'performance';
  byType: Array<{ type: string; requests: number; p50: number | null; p95: number | null }>;
  series: Array<{ t: string; byType: Record<string, LatencyPoint> }>;
  slowPaths: Array<{
    path: string;
    type: string;
    requests: number;
    p50: number | null;
    p95: number | null;
  }> | null;
};

type DeployWindowStats = { requests: number; rate4xx: number; rate5xx: number; p95: number | null };

export type DeploysReportBody = InsightsReportBase & {
  report: 'deploys';
  deploys: Array<{
    id: string;
    deployedAt: string;
    commit: string | null;
    firstSeen: string | null;
    lastSeen: string | null;
    requests: number;
    requestsPerHour: number | null;
    rate4xx: number | null;
    rate5xx: number | null;
    p50Approx: number | null;
    p95Approx: number | null;
    vsPrevious: {
      window: '60m';
      enoughTraffic: boolean;
      before: DeployWindowStats | null;
      after: DeployWindowStats | null;
    };
  }>;
  series48h: Array<{ t: string; byDeploy: Record<string, number> }>;
  rollbacks: Array<{ t: string; from: string; to: string }>;
};

export type InsightsReportBody =
  | TrafficReportBody
  | PagesReportBody
  | SourcesReportBody
  | AudienceReportBody
  | BotsReportBody
  | ErrorsReportBody
  | PerformanceReportBody
  | DeploysReportBody;

export type ProjectAnalyticsReportQuery = Omit<ProjectAnalyticsQuery, 'path'> & {
  report: InsightReportName;
};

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
