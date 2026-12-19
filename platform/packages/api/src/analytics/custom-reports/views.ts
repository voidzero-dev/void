/**
 * Response bodies of the Tier 2 routes (re-exported from `@voidcloud/api/api`
 * and mirrored by hand in the CLI's `reports-api-types.ts`).
 */
import type { CustomReportPauseReason, CustomReportState } from '../../schema.ts';
import type { InsightTier } from '../insights/capacity.ts';
import { formatWindow } from './caps.ts';
import type { Tier2Caps } from './caps.ts';
import { readSnapshot } from './result.ts';
import type { ReportResultCell, ReportResultColumn } from './result.ts';
import type {
  CustomReportRevisionRow,
  CustomReportRow,
  CustomReportRunMeta,
  CustomReportRunRow,
  EstimateRecord,
} from './store.ts';

/** Shown instead of a sensitive result while the platform records minimal runtime logs. */
export const NOT_RECORDED_MESSAGE =
  'Not recorded on this platform: it keeps minimal runtime logs, so paths, referrers and user agents are not served.';

export type CustomReportRunSummary = {
  id: string;
  kind: CustomReportRunRow['kind'];
  status: CustomReportRunRow['status'];
  window: { from: string; to: string };
  startedAt: string;
  finishedAt: string | null;
  rows: number;
  bytes: number;
  elapsedMs: number | null;
  truncated: boolean;
  /** Sample-weighted numbers (grouped or aggregated reports). */
  estimated: boolean;
  /** The revision reads path, page_path, referrer_host or user_agent. */
  sensitive: boolean;
  error: string | null;
  /** The result is not served: minimal runtime logs, or the prune cleared it. */
  hidden?: 'not_recorded' | 'cleared';
};

export type CustomReportSummary = {
  id: string;
  name: string;
  state: CustomReportState;
  pausedReason: CustomReportPauseReason | null;
  /** The approved schedule, or null before the first approval. */
  tier: InsightTier | null;
  window: string | null;
  rowCap: number | null;
  currentRevisionId: string | null;
  approvedRevisionId: string | null;
  nextRunAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
  lastRun: CustomReportRunSummary | null;
};

export type CustomReportRevisionBody = {
  id: string;
  sql: string;
  tier: InsightTier;
  window: string;
  columns: Array<{ name: string; type: string }>;
  sensitiveColumns: Array<string>;
  estimate: EstimateRecord | null;
  submittedAt: string | null;
  decision: 'approved' | 'rejected' | 'auto' | null;
  decidedAt: string | null;
  note: string | null;
  createdAt: string;
};

/** The owner's limits, set per plan by a platform administrator. 0 = no limit. */
export type CustomReportUsage = {
  plan: string;
  /** Reports that may run at once across the owner's projects; 0 = no limit. */
  reports: number;
  tiers: Array<InsightTier>;
  /** Scheduled runs a day across the owner's projects; 0 = no limit. */
  runsPerDay: number;
  /** 0 = no limit. */
  previewsPerHour: number;
  /** Previews left this hour; `null` when there is no limit. */
  previewsLeft: number | null;
  /** 0 = no limit. */
  submitsPerHour: number;
  /** Submits left this hour; `null` when there is no limit. */
  submitsLeft: number | null;
};

/** `GET /projects/:id/reports`. */
export type CustomReportListBody = {
  reports: Array<CustomReportSummary>;
  usage: CustomReportUsage;
};

/** `GET /projects/:id/reports/:rid`. */
export type CustomReportDetailBody = {
  report: CustomReportSummary;
  currentRevision: CustomReportRevisionBody | null;
  approvedRevision: CustomReportRevisionBody | null;
};

/** A run with its rows (`GET …/runs/:runId`, `…/runs/latest`, a preview). */
export type CustomReportRunBody = {
  report: { id: string; name: string };
  run: CustomReportRunSummary;
  columns: Array<ReportResultColumn>;
  rows: Array<Array<ReportResultCell>>;
  message?: string;
  /** A preview only: the same preview from the last 5 minutes, served again without a read. */
  reused?: true;
};

export type CustomReportCheckBody =
  | {
      ok: true;
      columns: Array<{ name: string; type: string }>;
      sensitiveColumns: Array<string>;
      estimated: boolean;
    }
  | { ok: false; errors: Array<CustomReportSqlError> };

export type CustomReportSqlError = {
  message: string;
  offset: number;
  line: number;
  column: number;
};

function iso(value: string | null): string | null {
  return value === null ? null : new Date(Date.parse(value)).toISOString();
}

export function runSummary(run: CustomReportRunMeta, minimal: boolean): CustomReportRunSummary {
  return {
    id: run.id,
    kind: run.kind,
    status: run.status,
    window: { from: iso(run.window_from) ?? '', to: iso(run.window_to) ?? '' },
    startedAt: iso(run.started_at) ?? '',
    finishedAt: iso(run.finished_at),
    rows: run.rows,
    bytes: run.bytes,
    elapsedMs: run.elapsed_ms,
    truncated: run.status === 'truncated',
    estimated: run.estimated,
    sensitive: run.sensitive,
    error: run.error,
    ...(minimal && run.sensitive ? { hidden: 'not_recorded' as const } : {}),
  };
}

export function reportSummary(
  report: CustomReportRow,
  lastRun: CustomReportRunMeta | null,
  minimal: boolean,
): CustomReportSummary {
  return {
    id: report.id,
    name: report.name,
    state: report.state,
    pausedReason: report.paused_reason,
    tier: report.tier as InsightTier | null,
    window: report.window_seconds === null ? null : formatWindow(report.window_seconds),
    rowCap: report.row_cap,
    currentRevisionId: report.current_revision_id,
    approvedRevisionId: report.approved_revision_id,
    nextRunAt:
      report.approved_revision_id && report.paused_reason === null ? iso(report.next_run_at) : null,
    consecutiveFailures: report.consecutive_failures,
    createdAt: iso(report.created_at) ?? '',
    updatedAt: iso(report.updated_at) ?? '',
    lastRun: lastRun ? runSummary(lastRun, minimal) : null,
  };
}

export function revisionBody(
  revision: CustomReportRevisionRow | null,
): CustomReportRevisionBody | null {
  if (!revision) {
    return null;
  }
  return {
    id: revision.id,
    sql: revision.void_sql,
    tier: revision.tier as InsightTier,
    window: formatWindow(revision.window_seconds),
    columns: Array.isArray(revision.columns)
      ? (revision.columns as Array<{ name: string; type: string }>).map(({ name, type }) => ({
          name,
          type,
        }))
      : [],
    sensitiveColumns: revision.sensitive_columns,
    estimate: (revision.estimate as EstimateRecord | null) ?? null,
    submittedAt: iso(revision.submitted_at),
    decision: revision.decision ?? null,
    decidedAt: iso(revision.decided_at),
    note: revision.note,
    createdAt: iso(revision.created_at) ?? '',
  };
}

/** A run with rows, or metadata only (minimal mode, or a cleared result). */
export function runBody(
  report: Pick<CustomReportRow, 'id' | 'name'>,
  run: CustomReportRunRow,
  minimal: boolean,
): CustomReportRunBody {
  const summary = runSummary(run, minimal);
  const base = { report: { id: report.id, name: report.name }, run: summary };
  if (summary.hidden === 'not_recorded') {
    return { ...base, columns: [], rows: [], message: NOT_RECORDED_MESSAGE };
  }
  const snapshot = readSnapshot(run.result);
  if (!snapshot) {
    if (run.status === 'ok' || run.status === 'truncated') {
      summary.hidden = 'cleared';
    }
    return { ...base, columns: [], rows: [] };
  }
  return { ...base, columns: snapshot.columns, rows: snapshot.rows };
}

export function usageBody(
  plan: string,
  caps: Tier2Caps,
  previewsUsed: number,
  submitsUsed: number,
): CustomReportUsage {
  return {
    plan,
    reports: caps.reports,
    tiers: [...caps.tiers],
    runsPerDay: caps.runsPerDay,
    previewsPerHour: caps.previewsPerHour,
    previewsLeft:
      caps.previewsPerHour === 0 ? null : Math.max(0, caps.previewsPerHour - previewsUsed),
    submitsPerHour: caps.submitsPerHour,
    submitsLeft: caps.submitsPerHour === 0 ? null : Math.max(0, caps.submitsPerHour - submitsUsed),
  };
}
