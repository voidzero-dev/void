/**
 * Data for the Insights admin pages (`/admin/insights/reports`): the Tier 2
 * review queue and the running reports. The pages read these through the
 * private Fate endpoint; writes live in `routes/insights.ts`.
 */
import { sql } from 'drizzle-orm';
import {
  TIER_RUNS_PER_DAY,
  isInsightTier,
  readStoredTier2Caps,
  tier2CapsFor,
  tier2LoadPer5Min,
} from '../analytics/custom-reports/caps.ts';
import type { Tier2Caps } from '../analytics/custom-reports/caps.ts';
import type { EstimateRecord } from '../analytics/custom-reports/store.ts';
import type { InsightTier } from '../analytics/insights/capacity.ts';
import type { DbOrTx } from '../db.ts';

export type Tier2OwnerUsage = {
  ownerId: string;
  login: string;
  plan: string;
  caps: Tier2Caps;
  /** Running reports across the owner's projects, and their planned runs a day. */
  reports: number;
  runsPerDay: number;
};

export type Tier2QueueEntry = {
  reportId: string;
  reportName: string;
  projectId: string;
  projectSlug: string;
  /** Post this ID back with approve or reject; a newer revision answers 409. */
  revisionId: string;
  sql: string;
  compiledSql: string;
  tier: InsightTier;
  windowSeconds: number;
  sensitiveColumns: Array<string>;
  estimate: EstimateRecord | null;
  submittedAt: string | null;
  /** The report also runs an earlier approved revision meanwhile. */
  running: boolean;
  owner: Tier2OwnerUsage;
};

export type Tier2ActiveEntry = {
  reportId: string;
  reportName: string;
  projectId: string;
  projectSlug: string;
  tier: InsightTier;
  windowSeconds: number | null;
  rowCap: number | null;
  pausedReason: string | null;
  nextRunAt: string | null;
  consecutiveFailures: number;
  /** Average scheduled calls per 5 minutes. */
  load: number;
  lastStatus: string | null;
  lastRunAt: string | null;
  ownerId: string;
  ownerLogin: string;
};

async function ownerUsage(
  db: DbOrTx,
  ownerIds: ReadonlyArray<string>,
  selfHosted: boolean,
): Promise<Map<string, Tier2OwnerUsage>> {
  if (ownerIds.length === 0) {
    return new Map();
  }
  const [stored, owners] = await Promise.all([
    readStoredTier2Caps(db),
    db.execute<{ id: string; login: string; plan: string; tiers: Array<string> | null }>(sql`
      SELECT u.id, u.login, u.plan,
        array_remove(array_agg(r.tier), NULL) AS tiers
      FROM users u
      LEFT JOIN projects p ON p.user_id = u.id AND p.status = 'active'
      LEFT JOIN custom_reports r ON r.project_id = p.id
        AND r.approved_revision_id IS NOT NULL AND r.paused_reason IS NULL
      WHERE u.id IN (${sql.join(
        ownerIds.map((id) => sql`${id}`),
        sql`, `,
      )})
      GROUP BY u.id, u.login, u.plan`),
  ]);
  return new Map(
    owners.rows.map((row) => {
      const tiers = (row.tiers ?? []).filter(isInsightTier);
      return [
        row.id,
        {
          ownerId: row.id,
          login: row.login,
          plan: row.plan,
          caps: tier2CapsFor(stored, row.plan, selfHosted),
          reports: tiers.length,
          runsPerDay: tiers.reduce((sum, tier) => sum + TIER_RUNS_PER_DAY[tier], 0),
        },
      ];
    }),
  );
}

/** Revisions waiting for an administrator, oldest submit first. */
export async function readTier2Queue(
  db: DbOrTx,
  selfHosted: boolean,
): Promise<Array<Tier2QueueEntry>> {
  const result = await db.execute<{
    report_id: string;
    report_name: string;
    project_id: string;
    project_slug: string;
    owner_id: string;
    revision_id: string;
    void_sql: string;
    compiled_sql: string;
    tier: string;
    window_seconds: number;
    sensitive_columns: Array<string>;
    estimate: EstimateRecord | null;
    submitted_at: string | null;
    running: boolean;
  }>(sql`
    SELECT r.id AS report_id, r.name AS report_name, p.id AS project_id, p.slug AS project_slug,
      p.user_id AS owner_id, rv.id AS revision_id, rv.void_sql, rv.compiled_sql, rv.tier,
      rv.window_seconds, rv.sensitive_columns, rv.estimate, rv.submitted_at,
      (r.approved_revision_id IS NOT NULL AND r.paused_reason IS NULL) AS running
    FROM custom_reports r
    JOIN projects p ON p.id = r.project_id
    JOIN custom_report_revisions rv ON rv.id = r.current_revision_id
    WHERE r.state = 'pending'
    ORDER BY rv.submitted_at NULLS LAST, r.id
    LIMIT 200`);
  const owners = await ownerUsage(
    db,
    [...new Set(result.rows.map((row) => row.owner_id))],
    selfHosted,
  );
  return result.rows.flatMap((row) => {
    const owner = owners.get(row.owner_id);
    if (!owner || !isInsightTier(row.tier)) {
      return [];
    }
    return [
      {
        reportId: row.report_id,
        reportName: row.report_name,
        projectId: row.project_id,
        projectSlug: row.project_slug,
        revisionId: row.revision_id,
        sql: row.void_sql,
        compiledSql: row.compiled_sql,
        tier: row.tier,
        windowSeconds: row.window_seconds,
        sensitiveColumns: row.sensitive_columns,
        estimate: row.estimate,
        submittedAt: row.submitted_at,
        running: row.running,
        owner,
      },
    ];
  });
}

/** Every approved report (running or paused), with its load and last run. */
export async function readActiveCustomReports(db: DbOrTx): Promise<Array<Tier2ActiveEntry>> {
  const result = await db.execute<{
    report_id: string;
    report_name: string;
    project_id: string;
    project_slug: string;
    tier: string;
    window_seconds: number | null;
    row_cap: number | null;
    paused_reason: string | null;
    next_run_at: string | null;
    consecutive_failures: number;
    last_status: string | null;
    last_run_at: string | null;
    owner_id: string;
    owner_login: string;
  }>(sql`
    SELECT r.id AS report_id, r.name AS report_name, p.id AS project_id, p.slug AS project_slug,
      r.tier, r.window_seconds, r.row_cap, r.paused_reason, r.next_run_at, r.consecutive_failures,
      last.status AS last_status, last.started_at AS last_run_at,
      u.id AS owner_id, u.login AS owner_login
    FROM custom_reports r
    JOIN projects p ON p.id = r.project_id
    JOIN users u ON u.id = p.user_id
    LEFT JOIN LATERAL (
      SELECT status, started_at FROM custom_report_runs
      WHERE report_id = r.id AND kind = 'scheduled'
      ORDER BY started_at DESC LIMIT 1
    ) last ON true
    WHERE r.approved_revision_id IS NOT NULL
    ORDER BY r.paused_reason NULLS FIRST, r.next_run_at NULLS LAST, r.id
    LIMIT 500`);
  return result.rows.flatMap((row) =>
    isInsightTier(row.tier)
      ? [
          {
            reportId: row.report_id,
            reportName: row.report_name,
            projectId: row.project_id,
            projectSlug: row.project_slug,
            tier: row.tier,
            windowSeconds: row.window_seconds,
            rowCap: row.row_cap,
            pausedReason: row.paused_reason,
            nextRunAt: row.next_run_at,
            consecutiveFailures: row.consecutive_failures,
            load: row.paused_reason === null ? tier2LoadPer5Min(row.tier) : 0,
            lastStatus: row.last_status,
            lastRunAt: row.last_run_at,
            ownerId: row.owner_id,
            ownerLogin: row.owner_login,
          },
        ]
      : [],
  );
}
