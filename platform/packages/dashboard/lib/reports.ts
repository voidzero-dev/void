// Custom report (Tier 2) helpers shared by the reports page and its server
// module: query string checks, links and the words for states and runs.
import type { CustomReportRunSummary, CustomReportSummary, InsightTier } from './api.ts';
import { clock, shortDate } from './insights.ts';
import { isProjectId } from './projects.ts';

/** Report and run IDs use the same characters as project IDs. */
export const isResourceId = isProjectId;

function reportsPath(slug: string): string {
  return `/projects/${encodeURIComponent(slug)}/reports`;
}

/** The API path `/projects/:id/reports/...`, each part encoded. */
export function reportsApi(projectId: string, ...rest: ReadonlyArray<string>): string {
  return [
    '/projects',
    encodeURIComponent(projectId),
    'reports',
    ...rest.map(encodeURIComponent),
  ].join('/');
}

/** The page link: the list, one report, or one of its runs. */
export function reportsHref(
  slug: string,
  options: Readonly<{ report?: string; run?: string; create?: boolean; done?: string }> = {},
): string {
  const params = new URLSearchParams();
  if (options.create) {
    params.set('new', '1');
  }
  for (const key of ['report', 'run', 'done'] as const) {
    const value = options[key];
    if (value) {
      params.set(key, value);
    }
  }
  const search = params.toString();
  return search ? `${reportsPath(slug)}?${search}` : reportsPath(slug);
}

/** The download link of a run through the dashboard's export route. */
export function exportHref(
  slug: string,
  reportId: string,
  run: string,
  format: 'csv' | 'json',
): string {
  const params = new URLSearchParams({ report: reportId, run, format });
  return `${reportsPath(slug)}/export?${params.toString()}`;
}

export const TIER_LABELS: Readonly<Record<InsightTier, string>> = {
  '5m': 'Every 5 minutes',
  '15m': 'Every 15 minutes',
  '30m': 'Every 30 minutes',
  '1h': 'Every hour',
  '1d': 'Every day',
};

/** The windows a saved report may read; the API checks the tier's limit. */
export const WINDOW_CHOICES = ['1h', '24h', '7d', '30d', '90d'] as const;
/** The windows a preview may read (at most 24h). */
export const PREVIEW_WINDOWS = ['1h', '6h', '24h'] as const;

const STATE_TEXT: Readonly<Record<CustomReportSummary['state'], string>> = {
  draft: 'Draft',
  estimating: 'Estimating',
  pending: 'Waiting for approval',
  active: 'Active',
  paused: 'Paused',
  rejected: 'Rejected',
};

const PAUSE_TEXT: Readonly<Record<NonNullable<CustomReportSummary['pausedReason']>, string>> = {
  owner: 'paused by the project',
  admin: 'paused by a platform administrator',
  failing: 'paused after 5 failed runs',
  over_cap: 'paused: the owner’s plan allows fewer reports',
};

/** "Active", or "Active · paused after 5 failed runs". */
export function stateText(report: Pick<CustomReportSummary, 'state' | 'pausedReason'>): string {
  const state = STATE_TEXT[report.state] ?? report.state;
  return report.pausedReason ? `${state} · ${PAUSE_TEXT[report.pausedReason]}` : state;
}

const STATUS_TEXT: Readonly<Record<CustomReportRunSummary['status'], string>> = {
  ok: 'OK',
  truncated: 'Truncated',
  failed: 'Failed',
  skipped: 'Skipped',
};

const KIND_TEXT: Readonly<Record<CustomReportRunSummary['kind'], string>> = {
  scheduled: 'Scheduled',
  manual: 'Manual',
  preview: 'Preview',
  estimate: 'Estimate',
};

export function runStatusText(run: Pick<CustomReportRunSummary, 'status'>): string {
  return STATUS_TEXT[run.status] ?? run.status;
}

export function runKindText(run: Pick<CustomReportRunSummary, 'kind'>): string {
  return KIND_TEXT[run.kind] ?? run.kind;
}

/** `Dec 1 10:20 UTC`, or `–`. */
export function utcTime(iso: string | null | undefined): string {
  const time = clock(iso);
  return iso && time ? `${shortDate(iso)} ${time}` : '–';
}

/** A result cell as text; `null` reads as an empty cell. */
export function cellText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}
