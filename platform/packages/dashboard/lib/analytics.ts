// Insights page filters, shared by the page and its server module: what the
// query string may hold, and the link for a set of filters.
import { VISIT_RANGES, isVisitRangeId } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { InsightReportName, ProjectAnalyticsBody } from './api.ts';

export type VisitTraffic = ProjectAnalyticsBody['filter']['traffic'];

/** The Insights tabs, in page order; the first is the default. */
export const REPORT_TABS: ReadonlyArray<Readonly<{ id: InsightReportName; label: string }>> = [
  { id: 'traffic', label: 'Traffic' },
  { id: 'pages', label: 'Pages' },
  { id: 'sources', label: 'Sources' },
  { id: 'audience', label: 'Audience' },
  { id: 'bots', label: 'Bots & AI' },
  { id: 'errors', label: 'Errors' },
  { id: 'performance', label: 'Performance' },
  { id: 'deploys', label: 'Deploys' },
  { id: 'people', label: 'People' },
];

/** Tabs whose lists can be cut to one host. Matches the API's `INSIGHT_REPORT_FILTERS`. */
export const HOST_REPORTS: ReadonlySet<InsightReportName> = new Set([
  'traffic',
  'pages',
  'sources',
  'audience',
  'bots',
]);

/**
 * Tabs whose lists follow the humans / bots / everyone choice. The others count one kind
 * (sources: humans, bots: AI & bots, the rest: everyone) and the API refuses the choice.
 */
export const TRAFFIC_REPORTS: ReadonlySet<InsightReportName> = new Set([
  'pages',
  'audience',
  'errors',
]);

function isReportTab(value: string): value is InsightReportName {
  return REPORT_TABS.some((tab) => tab.id === value);
}

export type AnalyticsFilters = Readonly<{
  /** The Insights tab. */
  report: InsightReportName;
  range: VisitRangeId;
  /** One of the project's hosts; `null` for all of them. */
  host: string | null;
  /** Which visitors the top lists count. */
  traffic: VisitTraffic;
}>;

export const DEFAULT_FILTERS: AnalyticsFilters = {
  report: 'traffic',
  range: '7d',
  host: null,
  traffic: 'human',
};

/** The ranges the page links to, shortest first. */
export const RANGE_IDS = Object.keys(VISIT_RANGES) as Array<VisitRangeId>;

/** The ranges a tab offers. People are counted per UTC day, so that tab has no 24h. */
export function rangeIds(report: InsightReportName): ReadonlyArray<VisitRangeId> {
  return report === 'people' ? RANGE_IDS.filter((range) => range !== '24h') : RANGE_IDS;
}

export const TRAFFIC_CHOICES: ReadonlyArray<Readonly<{ id: VisitTraffic; label: string }>> = [
  { id: 'human', label: 'Humans' },
  { id: 'bots', label: 'AI & bots' },
  { id: 'all', label: 'Everyone' },
];

function isVisitTraffic(value: string): value is VisitTraffic {
  return TRAFFIC_CHOICES.some((choice) => choice.id === value);
}

const HOST_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-';

/** A lowercase DNS name: dot-separated labels of letters, digits and inner hyphens. */
function isHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) {
    return false;
  }
  for (const label of value.split('.')) {
    if (label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
      return false;
    }
    for (const char of label) {
      if (!HOST_CHARS.includes(char)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * The page's filters from its query string. A value the API would refuse is
 * dropped here, so the API is only asked for a range and traffic it knows and
 * a host that is at least a hostname. A 24h range carried to the People tab
 * becomes the default 7d.
 */
export function readFilters(query: Readonly<Record<string, string | undefined>>): AnalyticsFilters {
  const tab = query.report ?? '';
  const report = isReportTab(tab) ? tab : DEFAULT_FILTERS.report;
  const range = query.range ?? '';
  const traffic = query.traffic ?? '';
  const host = (query.host ?? '').toLowerCase();
  return {
    report,
    range:
      isVisitRangeId(range) && rangeIds(report).includes(range) ? range : DEFAULT_FILTERS.range,
    host: isHostname(host) ? host : null,
    traffic: isVisitTraffic(traffic) ? traffic : DEFAULT_FILTERS.traffic,
  };
}

export function analyticsPath(slug: string): string {
  return `/projects/${encodeURIComponent(slug)}/analytics`;
}

/** The page URL with these filters; defaults are left out. */
export function analyticsHref(slug: string, filters: AnalyticsFilters): string {
  const params = new URLSearchParams();
  if (filters.report !== DEFAULT_FILTERS.report) {
    params.set('report', filters.report);
  }
  if (filters.range !== DEFAULT_FILTERS.range) {
    params.set('range', filters.range);
  }
  if (filters.host !== null) {
    params.set('host', filters.host);
  }
  if (filters.traffic !== DEFAULT_FILTERS.traffic) {
    params.set('traffic', filters.traffic);
  }
  const search = params.toString();
  return search ? `${analyticsPath(slug)}?${search}` : analyticsPath(slug);
}
