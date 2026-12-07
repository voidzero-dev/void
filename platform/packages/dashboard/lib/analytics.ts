// Analytics page filters, shared by the page and its server module: what the
// query string may hold, and the link for a set of filters.
import { VISIT_RANGES, isVisitRangeId } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { ProjectAnalyticsBody } from './api.ts';

export type VisitTraffic = ProjectAnalyticsBody['filter']['traffic'];

export type AnalyticsFilters = Readonly<{
  range: VisitRangeId;
  /** One of the project's hosts; `null` for all of them. */
  host: string | null;
  /** Which visitors the top lists count. */
  traffic: VisitTraffic;
}>;

export const DEFAULT_FILTERS: AnalyticsFilters = { range: '7d', host: null, traffic: 'human' };

/** The ranges the page links to, shortest first. */
export const RANGE_IDS = Object.keys(VISIT_RANGES) as Array<VisitRangeId>;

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
export function isHostname(value: string): boolean {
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
 * a host that is at least a hostname.
 */
export function readFilters(query: Readonly<Record<string, string | undefined>>): AnalyticsFilters {
  const range = query.range ?? '';
  const traffic = query.traffic ?? '';
  const host = (query.host ?? '').toLowerCase();
  return {
    range: isVisitRangeId(range) ? range : DEFAULT_FILTERS.range,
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
