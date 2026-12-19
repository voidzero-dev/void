/**
 * Response shapes of `GET /projects/:id/analytics` served from the Insights rollups
 * (design doc 0107 "apiAndCli"). Mirrored by hand in
 * `packages/void/src/cli/analytics-api-types.ts`; SDK packages cannot import `platform/`.
 */
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { VisitTraffic } from '../visit-queries.ts';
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
  'people',
] as const;
export type InsightReportName = (typeof INSIGHT_REPORTS)[number];

export function isInsightReport(value: string): value is InsightReportName {
  return (INSIGHT_REPORTS as ReadonlyArray<string>).includes(value);
}

/**
 * The filters each report can apply. insight_core and the D5 path lists have no host, D2
 * referrers hold human views only and D4 bots only. `host: false`: every number covers all
 * hosts. `traffic`: the values the report takes, the first when `traffic` is left out; one
 * value is what the report always counts. The route refuses anything else with a 400, so no
 * body ignores a filter it was asked for. Two filters apply to part of a report, and the body
 * says so: `host` on traffic (`requestsWholeProject`), `traffic` on errors (`totalsAllTraffic`).
 */
export const INSIGHT_REPORT_FILTERS: Readonly<
  Record<InsightReportName, Readonly<{ host: boolean; traffic: ReadonlyArray<VisitTraffic> }>>
> = {
  traffic: { host: true, traffic: ['all'] },
  pages: { host: true, traffic: ['human', 'bots', 'all'] },
  sources: { host: true, traffic: ['human'] },
  audience: { host: true, traffic: ['human', 'bots', 'all'] },
  bots: { host: true, traffic: ['bots'] },
  errors: { host: false, traffic: ['human', 'bots', 'all'] },
  performance: { host: false, traffic: ['all'] },
  deploys: { host: false, traffic: ['all'] },
  people: { host: false, traffic: ['human'] },
};

const TRAFFIC_TEXT: Readonly<Record<VisitTraffic, string>> = {
  human: 'humans only',
  bots: 'AI & bots only',
  all: 'humans and bots',
};

/** The 400 for a filter `report` cannot apply, or `null`. A filter left out is `null`. */
export function refusedReportFilter(
  report: InsightReportName,
  host: string | null,
  traffic: VisitTraffic | null,
): { code: 'invalid_host' | 'invalid_traffic'; message: string } | null {
  const filters = INSIGHT_REPORT_FILTERS[report];
  if (host !== null && !filters.host) {
    return {
      code: 'invalid_host',
      message: `The ${report} report covers all hosts; leave out host.`,
    };
  }
  if (traffic !== null && !filters.traffic.includes(traffic)) {
    const only = filters.traffic[0];
    return {
      code: 'invalid_traffic',
      message: `The ${report} report counts ${TRAFFIC_TEXT[only]}; leave out traffic or use ${only}.`,
    };
  }
  return null;
}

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
 * `estimated` is true when some number in the body is an estimate: a percentile merged from
 * a histogram, a day of list data spread over smaller chart buckets, or a list that was cut
 * or read with a floor. Analytics Engine sampling of a very busy project is not tracked.
 */
export type InsightsMeta = {
  generatedAt: string | null;
  dataThrough: string | null;
  tier: InsightTier;
  estimated: boolean;
  /** The project's oldest stored data, when it starts after the range does. */
  since?: string;
  /** Spans the scheduler could not read; their numbers are missing. */
  gaps: Array<{ from: string; to: string }>;
  nextUpdateAt: string | null;
  lists?: InsightsListMeta;
};

/** Set only while the scheduler is held back (a token 429, a pause, or the degrade ladder). */
export type InsightsStale = {
  cachedAt: string;
  reason: 'rate_limited';
  retryAfterSeconds: number;
};

/** Common fields of the nine report bodies. */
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
  /** The filters applied; `traffic` is the report's own when it takes one value. */
  filter: { host: string | null; path: null; traffic: VisitTraffic };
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
    /**
     * Requests served from the cache (fresh or stale) or read from static file storage, among
     * requests with a cache status, or `null`. A storage read is a cache miss, so this is not a
     * hit rate; the dashboard and CLI call it "Served from cache or storage".
     */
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
  /**
   * Human views (top 50). `referrer: ''` is a direct visit or an unknown referrer; it counts
   * arrivals, one view per visit, not the later pages of a visit.
   */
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
  /**
   * Totals, rates and series always count all traffic; `filter.traffic` applies to `topPaths`
   * only. `true` when that filter is narrower than all traffic.
   */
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
  /**
   * Slowest of the busiest dynamic paths (ssr, isr, api): the list keeps the paths with the
   * most requests, then these are ranked by p95 from coarse bins. A slow path with little
   * traffic can be missing; paths with fewer than 20 requests are left out.
   */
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

/** Distinct people active on `day`, in the 7 days and in the 30 days that end on it. */
export type PeopleActive = { day: string; daily: number; weekly: number; monthly: number };

/**
 * People signed in through Cloudflare Access, counted per project and UTC day from
 * `people_stats` (design doc 0108). The base fields keep their visit analytics meaning:
 * `enabled` is the saved visit analytics setting, `settingPending` is `false`, `hosts` and
 * `markers` are empty, `bucketSeconds` is one day and `filter` is all hosts, humans.
 * Counts are exact, so `estimated` is `false`. Areas and weekly return cells under 5 people
 * are hidden when the body is built; the other counts are shown as they are. Days are
 * `YYYY-MM-DD`; a week is the Monday that starts its UTC ISO week.
 */
export type PeopleReportBody = InsightsReportBase & {
  report: 'people';
  /**
   * The People switch. `startedAt` is when it was last turned on, `null` while off. While it
   * is on, `accessProtected` says whether Project Zero Trust protects the project (its saved
   * protection); without it nobody signs in through Access and People counts no one.
   * Platforms before it leave it out.
   */
  people: { enabled: boolean; startedAt: string | null; accessProtected?: boolean };
  /** The newest day with counts, or `null` before the first hourly update. */
  active: PeopleActive | null;
  /** One entry per UTC day of the range; `new` counts first visits. Today is `partial`. */
  series: Array<PeopleActive & { new: number; partial?: boolean }>;
  /** New people per week, oldest first (12 weeks). */
  newByWeek: Array<{ week: string; people: number }>;
  /**
   * People whose first week was `week` (12 weeks), and how many of them were active in
   * each of the 8 weeks after it. `null` is a group under 5. Weeks not over yet are left out.
   */
  cohorts: Array<{ week: string; people: number; weeks: Array<number | null> }>;
  /** App sections by people who opened them (top 50), or `null` before the first daily update. */
  areas: Array<{ area: string; people: number }> | null;
  /** Sections left out of `areas` because fewer than 5 people opened them. */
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
