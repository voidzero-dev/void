/**
 * Data for the Insights admin pages: the scheduler status and capacity
 * (`/admin/insights`), the Tier 2 review queue and the running reports
 * (`/admin/insights/reports`), and the Insights section of a project. The
 * pages read these through the private Fate endpoint; writes live in
 * `routes/insights.ts`.
 */
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import {
  TIER_RUNS_PER_DAY,
  isInsightTier,
  isRecord,
  readStoredTier2Caps,
  tier2CapsFor,
  tier2LoadPer5Min,
} from '../analytics/custom-reports/caps.ts';
import type { Tier2Caps } from '../analytics/custom-reports/caps.ts';
import { fetchSchedulerStatus } from '../analytics/custom-reports/scheduler-client.ts';
import type { EstimateRecord } from '../analytics/custom-reports/store.ts';
import { isSelfHostedPlatform, readInsightsCapacity } from '../analytics/insights/capacity.ts';
import type { InsightTier, InsightsCapacity } from '../analytics/insights/capacity.ts';
import type { InsightsFreshness } from '../analytics/insights/freshness.ts';
import type { InsightsGap, InsightsTickReport } from '../analytics/insights/scheduler.ts';
import type { DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { OperatorError } from '../operator/common.ts';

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

/** Plan, caps and running Tier 2 load of each owner. */
export async function readTier2OwnerUsage(
  db: DbOrTx,
  ownerIds: ReadonlyArray<string>,
  selfHosted: boolean,
): Promise<Map<string, Tier2OwnerUsage>> {
  if (ownerIds.length === 0) {
    return new Map();
  }
  const [stored, owners] = await Promise.all([
    readStoredTier2Caps(db),
    db.execute<{ ownerId: string; login: string; plan: string; tiers: Array<string> | null }>(sql`
      SELECT u.id AS "ownerId", u.login, u.plan, array_remove(array_agg(r.tier), NULL) AS tiers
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
    owners.rows.map(({ tiers: listed, ...row }) => {
      const tiers = (listed ?? []).filter(isInsightTier);
      const usage = {
        ...row,
        caps: tier2CapsFor(stored, row.plan, selfHosted),
        reports: tiers.length,
        runsPerDay: tiers.reduce((sum, tier) => sum + TIER_RUNS_PER_DAY[tier], 0),
      };
      return [row.ownerId, usage];
    }),
  );
}

/** Revisions waiting for an administrator, oldest submit first. */
export async function readTier2Queue(
  db: DbOrTx,
  selfHosted: boolean,
): Promise<Array<Tier2QueueEntry>> {
  const result = await db.execute<
    Omit<Tier2QueueEntry, 'tier' | 'owner'> & { tier: string; ownerId: string }
  >(sql`
    SELECT r.id AS "reportId", r.name AS "reportName", p.id AS "projectId",
      p.slug AS "projectSlug", p.user_id AS "ownerId", rv.id AS "revisionId", rv.void_sql AS "sql",
      rv.compiled_sql AS "compiledSql", rv.tier, rv.window_seconds AS "windowSeconds",
      rv.sensitive_columns AS "sensitiveColumns", rv.estimate, rv.submitted_at AS "submittedAt",
      (r.approved_revision_id IS NOT NULL AND r.paused_reason IS NULL) AS running
    FROM custom_reports r
    JOIN projects p ON p.id = r.project_id
    JOIN custom_report_revisions rv ON rv.id = r.current_revision_id
    WHERE r.state = 'pending'
    ORDER BY rv.submitted_at NULLS LAST, r.id
    LIMIT 200`);
  const owners = await readTier2OwnerUsage(
    db,
    [...new Set(result.rows.map((row) => row.ownerId))],
    selfHosted,
  );
  return result.rows.flatMap(({ ownerId, tier, ...row }) => {
    const owner = owners.get(ownerId);
    return owner && isInsightTier(tier) ? [{ ...row, tier, owner }] : [];
  });
}

/** Every approved report (running or paused), with its load and last run. */
export async function readActiveCustomReports(db: DbOrTx): Promise<Array<Tier2ActiveEntry>> {
  const result = await db.execute<Omit<Tier2ActiveEntry, 'tier' | 'load'> & { tier: string }>(sql`
    SELECT r.id AS "reportId", r.name AS "reportName", p.id AS "projectId",
      p.slug AS "projectSlug", r.tier, r.window_seconds AS "windowSeconds", r.row_cap AS "rowCap",
      r.paused_reason AS "pausedReason", r.next_run_at AS "nextRunAt",
      r.consecutive_failures AS "consecutiveFailures", last.status AS "lastStatus",
      last.started_at AS "lastRunAt", u.id AS "ownerId", u.login AS "ownerLogin"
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
  return result.rows.flatMap(({ tier, ...row }) =>
    isInsightTier(tier)
      ? [{ ...row, tier, load: row.pausedReason === null ? tier2LoadPer5Min(tier) : 0 }]
      : [],
  );
}

// ---------------------------------------------------------------------------
// /admin/insights: the scheduler status, the capacity meter and the settings.
// ---------------------------------------------------------------------------

type AdminContext = Context<ApiEnv>;

/** What the InsightsScheduler answers on `GET /status` (scheduler.ts). */
export type InsightsSchedulerStatus = {
  capacity: InsightsCapacity;
  /** The alarm runs this long after each boundary (2 min, 5 min while drift is high). */
  alarmLagMs: number;
  freshness: InsightsFreshness;
  shards: number;
  degradeStep: number;
  newProjects: number;
  boosts: number;
  listBacklog: number;
  missingDays: number;
  pausedUntil: number;
  ratelimit: { header: string; remaining: number | null; at: number } | null;
  tier2: { dueAt: number | null; dayCalls: number; windowCalls: number };
  gaps: Array<InsightsGap>;
  drift: Array<[number, number]>;
  lastTick: InsightsTickReport | null;
};

/**
 * The scheduler's status, or `null` when it is not bound, fails or is slow (2 s); the
 * page then shows the saved settings only.
 */
async function readInsightsSchedulerStatus(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>,
): Promise<InsightsSchedulerStatus | null> {
  try {
    const body = await fetchSchedulerStatus(env);
    // The scheduler is this Worker's own code; check the shape only enough to render.
    return isRecord(body) && isRecord(body.capacity) && typeof body.shards === 'number'
      ? (body as InsightsSchedulerStatus)
      : null;
  } catch (error) {
    console.warn('[insights] scheduler status read failed', error);
    return null;
  }
}

/** The section of an admin Insights path, or `null` for another path. */
function insightsSection(pathname: string): 'status' | 'reports' | null {
  return pathname === '/admin/insights'
    ? 'status'
    : pathname === '/admin/insights/reports'
      ? 'reports'
      : null;
}

export async function loadInsightsAdminPage(context: AdminContext, path: string) {
  const url = new URL(path, 'https://admin.invalid');
  const section = insightsSection(url.pathname);
  if (!path.startsWith('/admin/') || url.origin !== 'https://admin.invalid' || !section) {
    throw new OperatorError(400, 'Invalid admin page request.');
  }
  const db = context.get('db');
  const selfHosted = isSelfHostedPlatform(context.env);
  const base = {
    id: path,
    section,
    selfHosted,
    // Lag and ages are shown against this time, so the server and the browser agree.
    now: Date.now(),
    tz: context.req.raw.cf?.timezone as string | undefined,
    bound: Boolean(context.env.INSIGHTS_SCHEDULER),
    status: null as InsightsSchedulerStatus | null,
    capacity: null as InsightsCapacity | null,
    queue: null as Array<Tier2QueueEntry> | null,
    active: null as Array<Tier2ActiveEntry> | null,
  };
  if (section === 'status') {
    const [status, capacity] = await Promise.all([
      readInsightsSchedulerStatus(context.env),
      readInsightsCapacity(db, selfHosted),
    ]);
    return { ...base, status, capacity };
  }
  const [queue, active] = await Promise.all([
    readTier2Queue(db, selfHosted),
    readActiveCustomReports(db),
  ]);
  return { ...base, queue, active };
}

// ---------------------------------------------------------------------------
// The Insights section of /admin/projects/:id.
// ---------------------------------------------------------------------------

type ProjectInsightsReport = {
  id: string;
  name: string;
  state: string;
  tier: string | null;
  pausedReason: string | null;
  consecutiveFailures: number;
  nextRunAt: string | null;
  lastStatus: string | null;
  lastRunAt: string | null;
  /** The revision waiting in the queue, when the state is pending. */
  pendingRevisionId: string | null;
  /** An approved revision exists, so the report runs (or is paused) and can be paused. */
  approved: boolean;
};

export type ProjectInsights = {
  /** End of the newest stored CORE bucket, or null before the first rollup. */
  lastDataAt: string | null;
  rows: { core: number; dims: number; lists: number };
  reports: Array<ProjectInsightsReport>;
  owner: Tier2OwnerUsage | null;
};

export async function loadProjectInsights(
  db: DbOrTx,
  env: { PLATFORM_INSTALLATION_ID?: string },
  project: Readonly<{ id: string; user_id: string }>,
): Promise<ProjectInsights> {
  const [stored, reports, owners] = await Promise.all([
    db.execute<{
      last_data_at: string | null;
      core: number;
      dims: number;
      lists: number;
    }>(sql`
      SELECT
        (SELECT max(bucket_start + CASE grain
            WHEN '5m' THEN interval '5 minutes'
            WHEN '1h' THEN interval '1 hour'
            ELSE interval '1 day' END)
          FROM insight_core WHERE project_id = ${project.id}) AS last_data_at,
        (SELECT count(*)::int FROM insight_core WHERE project_id = ${project.id}) AS core,
        (SELECT count(*)::int FROM insight_dims WHERE project_id = ${project.id}) AS dims,
        (SELECT count(*)::int FROM insight_lists WHERE project_id = ${project.id}) AS lists`),
    db.execute<ProjectInsightsReport>(sql`
      SELECT r.id, r.name, r.state, r.tier, r.paused_reason AS "pausedReason",
        r.consecutive_failures AS "consecutiveFailures", r.next_run_at AS "nextRunAt",
        last.status AS "lastStatus", last.started_at AS "lastRunAt",
        CASE WHEN r.state = 'pending' THEN r.current_revision_id END AS "pendingRevisionId",
        (r.approved_revision_id IS NOT NULL) AS approved
      FROM custom_reports r
      LEFT JOIN LATERAL (
        SELECT status, started_at FROM custom_report_runs
        WHERE report_id = r.id AND kind = 'scheduled'
        ORDER BY started_at DESC LIMIT 1
      ) last ON true
      WHERE r.project_id = ${project.id}
      ORDER BY r.name
      LIMIT 200`),
    readTier2OwnerUsage(db, [project.user_id], isSelfHostedPlatform(env)),
  ]);
  const row = stored.rows[0];
  return {
    lastDataAt: row?.last_data_at ? new Date(row.last_data_at).toISOString() : null,
    rows: { core: row?.core ?? 0, dims: row?.dims ?? 0, lists: row?.lists ?? 0 },
    reports: reports.rows,
    owner: owners.get(project.user_id) ?? null,
  };
}

/** Every plan's Tier 2 caps (saved values over the defaults), for the Plans page. */
export async function loadPlanInsightsCaps(
  db: DbOrTx,
  env: { PLATFORM_INSTALLATION_ID?: string },
  planIds: ReadonlyArray<string>,
): Promise<Array<{ planId: string; caps: Tier2Caps; saved: boolean }>> {
  const stored = await readStoredTier2Caps(db);
  const selfHosted = isSelfHostedPlatform(env);
  return planIds.map((planId) => ({
    planId,
    caps: tier2CapsFor(stored, planId, selfHosted),
    saved: Object.hasOwn(stored, planId),
  }));
}
