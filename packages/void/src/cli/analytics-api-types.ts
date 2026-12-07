import type { VisitRangeId } from '@void/edge/visit-analytics';

/**
 * Replies of the project visit analytics routes, as the CLI reads them. They mirror
 * `ProjectAnalyticsBody` and `ProjectAnalyticsSettingsBody` in
 * `platform/packages/api/src/analytics/visit-queries.ts`; SDK packages cannot import
 * from `platform/`.
 */

export type VisitTraffic = 'human' | 'bots' | 'all';

/** `GET /projects/:id/analytics`. */
export type ProjectAnalyticsBody = {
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
  referrers: Array<{ host: string; views: number }> | null;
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
