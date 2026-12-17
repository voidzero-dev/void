/**
 * Response bodies of the custom report routes (`/projects/:id/reports`).
 * A hand mirror of `platform/packages/api/src/analytics/custom-reports/views.ts`:
 * public packages never import from the platform.
 */

export type ReportTier = '5m' | '15m' | '30m' | '1h' | '1d';

export type ReportState = 'draft' | 'estimating' | 'pending' | 'active' | 'paused' | 'rejected';

export type ReportPauseReason = 'owner' | 'admin' | 'failing' | 'over_cap';

export type ReportRunSummary = {
  id: string;
  kind: 'scheduled' | 'manual' | 'preview' | 'estimate';
  status: 'ok' | 'truncated' | 'failed' | 'skipped';
  window: { from: string; to: string };
  startedAt: string;
  finishedAt: string | null;
  rows: number;
  bytes: number;
  elapsedMs: number | null;
  truncated: boolean;
  estimated: boolean;
  sensitive: boolean;
  error: string | null;
  hidden?: 'not_recorded' | 'cleared';
};

export type ReportSummary = {
  id: string;
  name: string;
  state: ReportState;
  pausedReason: ReportPauseReason | null;
  tier: ReportTier | null;
  window: string | null;
  rowCap: number | null;
  currentRevisionId: string | null;
  approvedRevisionId: string | null;
  nextRunAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
  lastRun: ReportRunSummary | null;
};

export type ReportEstimate = {
  at: string;
  runsPerDay: number;
  windowSeconds: number;
  storedRows: number | null;
  represented: number | null;
  elapsedMs: number | null;
  previewRows: number | null;
  previewElapsedMs: number | null;
  error?: string;
};

export type ReportRevision = {
  id: string;
  sql: string;
  tier: ReportTier;
  window: string;
  columns: Array<{ name: string; type: string }>;
  sensitiveColumns: Array<string>;
  estimate: ReportEstimate | null;
  submittedAt: string | null;
  decision: 'approved' | 'rejected' | 'auto' | null;
  decidedAt: string | null;
  note: string | null;
  createdAt: string;
};

export type ReportUsage = {
  plan: string;
  reports: number;
  tiers: Array<ReportTier>;
  runsPerDay: number;
  previewsPerHour: number;
  previewsLeft: number;
  submitsPerHour: number;
  submitsLeft: number;
};

export type ReportListBody = { reports: Array<ReportSummary>; usage: ReportUsage };

export type ReportDetailBody = {
  report: ReportSummary;
  currentRevision: ReportRevision | null;
  approvedRevision: ReportRevision | null;
};

export type ReportSavedBody = { report: ReportSummary; revision: ReportRevision | null };

export type ReportChangedBody = { report: ReportSummary };

export type ReportCell = string | number | boolean | null;

export type ReportRunBody = {
  report: { id: string; name: string };
  run: ReportRunSummary;
  columns: Array<{ name: string; type: string }>;
  rows: Array<Array<ReportCell>>;
  message?: string;
};

export type ReportSqlError = { message: string; offset: number; line: number; column: number };

export type ReportCheckBody =
  | {
      ok: true;
      columns: Array<{ name: string; type: string }>;
      sensitiveColumns: Array<string>;
      estimated: boolean;
    }
  | { ok: false; errors: Array<ReportSqlError> };

export const REPORT_TIERS: ReadonlyArray<ReportTier> = ['5m', '15m', '30m', '1h', '1d'];
