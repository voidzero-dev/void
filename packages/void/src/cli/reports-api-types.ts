import type { InsightTier } from './analytics-api-types.ts';

/**
 * Response bodies of the custom report routes (`/projects/:id/reports`), as the CLI reads
 * them. A hand mirror of `platform/packages/api/src/analytics/custom-reports/views.ts`:
 * public packages never import from the platform.
 */

type ReportState = 'draft' | 'estimating' | 'pending' | 'active' | 'paused' | 'rejected';

type ReportPauseReason = 'owner' | 'admin' | 'failing' | 'over_cap';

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
  tier: InsightTier | null;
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

type ReportRevision = {
  sql: string;
  tier: InsightTier;
  window: string;
  estimate: { runsPerDay: number; storedRows: number | null; error?: string } | null;
  decision: 'approved' | 'rejected' | 'auto' | null;
  note: string | null;
};

/** The owner's limits, set per plan by a platform administrator; 0 = no limit. */
export type ReportUsage = {
  plan: string;
  reports: number;
  tiers: Array<InsightTier>;
  runsPerDay: number;
  previewsPerHour: number;
  /** `null` when there is no limit. */
  previewsLeft: number | null;
  submitsPerHour: number;
  /** `null` when there is no limit. */
  submitsLeft: number | null;
};

export type ReportListBody = { reports: Array<ReportSummary>; usage: ReportUsage };

export type ReportDetailBody = { report: ReportSummary; currentRevision: ReportRevision | null };

export type ReportSavedBody = { report: ReportSummary; revision: ReportRevision | null };

export type ReportChangedBody = { report: ReportSummary };

export type ReportCell = string | number | boolean | null;

export type ReportRunBody = {
  report: { id: string; name: string };
  run: ReportRunSummary;
  columns: Array<{ name: string; type: string }>;
  rows: Array<Array<ReportCell>>;
  message?: string;
  /** A preview only: the same preview from the last 5 minutes, served again without a read. */
  reused?: true;
};

export type ReportSqlError = { message: string; line: number; column: number };

export type ReportCheckBody =
  | {
      ok: true;
      columns: Array<{ name: string; type: string }>;
      sensitiveColumns: Array<string>;
      estimated: boolean;
    }
  | { ok: false; errors: Array<ReportSqlError> };
