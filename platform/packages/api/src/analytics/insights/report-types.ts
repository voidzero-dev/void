/**
 * Response shapes of `GET /projects/:id/analytics` served from the Insights rollups
 * (design doc 0101 "apiAndCli"). Mirrored by hand in
 * `packages/void/src/cli/analytics-api-types.ts`; SDK packages cannot import `platform/`.
 */
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { InsightTier } from './capacity.ts';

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

export function isInsightReport(value: string): value is InsightReportName {
  return (INSIGHT_REPORTS as ReadonlyArray<string>).includes(value);
}

export type InsightsGapBody = { from: string; to: string };

/** Freshness of a set of lists, when it differs from the body's own series. */
export type InsightsListMeta = {
  tier: InsightTier;
  /** End of the newest hour the lists cover; `null` before the first hourly pass. */
  dataThrough: string | null;
  nextUpdateAt: string | null;
  /** Nothing was trimmed: every entry is listed and exact. */
  complete: boolean;
  /** Some hour is a provisional pass (a new project or a partial hour). */
  provisional: boolean;
  /**
   * Every list came from the daily build of 30d/90d lists. `false` for 24h and 7d (merged at
   * read time), and for 30d/90d before the first daily build.
   */
  prebuilt: boolean;
};

/** A production deploy that went live inside the range, for chart markers. */
export type InsightsDeployMarker = { id: string; deployedAt: string };

/**
 * Fields every Insights body carries. `generatedAt` is the scheduler's last run and
 * `dataThrough` the end of the newest data; both are `null` before the first run.
 * `estimated` is always true: Analytics Engine samples busy datasets.
 */
export type InsightsMeta = {
  generatedAt: string | null;
  dataThrough: string | null;
  tier: InsightTier;
  estimated: boolean;
  /** The project's oldest stored data, when it starts after the range does. */
  since?: string;
  /** Spans the scheduler could not read; their numbers are missing. */
  gaps: Array<InsightsGapBody>;
  nextUpdateAt: string | null;
  lists?: InsightsListMeta;
};

/** Set only while the scheduler is held back (a token 429, a pause, or the degrade ladder). */
export type InsightsStale = {
  cachedAt: string;
  reason: 'rate_limited';
  retryAfterSeconds: number;
};

export type InsightsTraffic = 'human' | 'bots' | 'all';

/** Common fields of the eight report bodies. */
export type InsightsReportBase = InsightsMeta & {
  projectId: string;
  range: VisitRangeId;
  from: string;
  to: string;
  bucketSeconds: number;
  enabled: boolean;
  settingPending: boolean;
  /** `PLATFORM_RUNTIME_LOGS=minimal`: paths and referrers are hidden, also from stored rows. */
  pathsHidden: boolean;
  hosts: Array<string>;
  filter: { host: string | null; path: null; traffic: InsightsTraffic };
  stale?: InsightsStale;
  /** Production deploys that went live inside the range, oldest first (at most 50). */
  markers: Array<InsightsDeployMarker>;
};

/** Why a list is `null`: minimal runtime logs, or the analytics switch is off. */
export type InsightsHidden = 'not_recorded' | 'analytics_off' | null;

export type TrafficReportBody = InsightsReportBase & {
  report: 'traffic';
  /** With `host`, views and visits are that host's; requests and bytes stay whole-project. */
  requestsWholeProject: boolean;
  /** The analytics switch is off: views and visits are not shown. */
  viewsHidden: boolean;
  totals: {
    requests: number;
    bytes: number;
    views: number;
    visits: number;
    botRequests: number;
    botViews: number;
    apiRequests: number;
    /** Bot share of requests (0-1). */
    botShare: number;
    /** Cache hits (incl. stale and storage reads) among requests with a cache status, or `null`. */
    cachedShare: number | null;
    /** Change against the previous period of whole hours (24h) or UTC days, or `null`. */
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
  /** Most viewed first (top 50). */
  pages: Array<PageEntry> | null;
  /** First pages of a visit from another site or a direct visit, by visits (top 50). */
  landing: Array<PageEntry> | null;
  /** Human views of listed pages, by view kind. */
  kinds: { document: number; nav: number } | null;
  /** Views and visits outside the stored top lists, or `null` with a host filter. */
  other: { views: number; visits: number } | null;
};

export type ReferrerGroup = 'direct' | 'search' | 'social' | 'ai' | 'other';

export type SourcesReportBody = InsightsReportBase & {
  report: 'sources';
  hidden: InsightsHidden;
  /** `referrer: ''` is a direct visit or an unknown referrer. Human views (top 50). */
  referrers: Array<{
    referrer: string;
    group: ReferrerGroup;
    views: number;
    visits: number;
  }> | null;
  groups: Record<ReferrerGroup, { views: number; visits: number }> | null;
  /** Share of visits with no referrer (0-1), or `null` with no visits. */
  directShare: number | null;
  /** Referrer and landing page pairs (top 50). */
  refPages: Array<{ referrer: string; path: string; views: number; visits: number }> | null;
};

export type AudienceEntry = { views: number; requests: number };

export type AudienceReportBody = InsightsReportBase & {
  report: 'audience';
  countries: Array<AudienceEntry & { code: string }>;
  devices: Array<AudienceEntry & { device: string }>;
  browsers: Array<AudienceEntry & { browser: string }>;
};

export type CrawlerEntry = {
  label: string;
  group: string;
  requests: number;
  views: number;
  bytes: number;
  lastSeen: string | null;
  status: { s2xx: number; s3xx: number; s4xx: number; s5xx: number };
  /** Requests per content class name (page, markdown, llms, robots, api, data, asset, other). */
  classes: Record<string, number>;
};

export type AgentFileEntry = {
  host: string;
  label: string;
  path: string;
  class: string;
  statusClass: string;
  requests: number;
  views: number;
  bytes: number;
  lastSeen: string | null;
};

export type BotsReportBody = InsightsReportBase & {
  report: 'bots';
  hidden: InsightsHidden;
  /** By user agent; no verified-bot check. Most requests first. */
  crawlers: Array<CrawlerEntry>;
  groups: Array<{ group: string; requests: number; views: number }>;
  /** Requests per bot group, from the hourly lists (the current hour is not in yet). */
  series: Array<{ t: string; byGroup: Record<string, number> }>;
  /** Paths agents read, static assets left out (top 200). `null` when paths are hidden. */
  files: Array<AgentFileEntry> | null;
  cards: { llms: { requests: number }; robots: { requests: number } };
};

export type FailingPathEntry = {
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
  /** Bot share of 4xx answers (0-1); 404s are mostly bots and scanners. */
  bot4xxShare: number;
  series: Array<{ t: string; requests: number; s4xx: number; s404: number; s5xx: number }>;
  /** `null` when paths are hidden. */
  topPaths: { s5xx: Array<FailingPathEntry>; s404: Array<FailingPathEntry> } | null;
};

export type LatencyPoint = { p50: number | null; p95: number | null; exact: boolean };

export type PerformanceReportBody = InsightsReportBase & {
  report: 'performance';
  /** Server response time until headers, per request type, WebSocket left out (≈). */
  byType: Array<{ type: string; requests: number; p50: number | null; p95: number | null }>;
  series: Array<{ t: string; byType: Record<string, LatencyPoint> }>;
  /** Slowest dynamic paths (ssr, isr, api) with at least 20 requests; p95 from coarse bins. */
  slowPaths: Array<{
    path: string;
    type: string;
    requests: number;
    p50: number | null;
    p95: number | null;
  }> | null;
};

export type DeployWindowStats = {
  requests: number;
  rate4xx: number;
  rate5xx: number;
  p95: number | null;
};

export type DeployEntry = {
  id: string;
  deployedAt: string;
  commit: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  requests: number;
  requestsPerHour: number | null;
  rate4xx: number | null;
  rate5xx: number | null;
  /** Dynamic requests (ssr, isr, api), from the merged histogram. */
  p50Approx: number | null;
  p95Approx: number | null;
  /** 60 minutes before against 60 minutes after the cutover, whole project. */
  vsPrevious: {
    window: '60m';
    enoughTraffic: boolean;
    before: DeployWindowStats | null;
    after: DeployWindowStats | null;
  };
};

export type DeploysReportBody = InsightsReportBase & {
  report: 'deploys';
  /** The last 10 production deploys, newest first. */
  deploys: Array<DeployEntry>;
  /** Requests per deploy ID, hourly over the last 48 hours. */
  series48h: Array<{ t: string; byDeploy: Record<string, number> }>;
  /** The serving deploy moved back to an older one. */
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
