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
  readStoredTier2Caps,
  tier2CapsFor,
  tier2LoadPer5Min,
} from '../analytics/custom-reports/caps.ts';
import type { Tier2Caps } from '../analytics/custom-reports/caps.ts';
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
  const owners = await readTier2OwnerUsage(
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

/** The admin page waits this long for the scheduler, then shows the saved settings only. */
const STATUS_TIMEOUT_MS = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The scheduler's status, or `null` when it is not bound, fails or is slow. A Durable
 * Object call, not a Cloudflare API read, so it spends no read budget.
 */
export async function readInsightsSchedulerStatus(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>,
): Promise<InsightsSchedulerStatus | null> {
  // Not insightsScheduler() from scheduler.ts: that module imports cloudflare:workers,
  // which the admin Fate client build cannot load.
  const namespace = env.INSIGHTS_SCHEDULER;
  if (!namespace) {
    return null;
  }
  const stub = namespace.get(namespace.idFromName('global'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), STATUS_TIMEOUT_MS);
    });
    const response = await Promise.race([stub.fetch('https://insights-scheduler/status'), timeout]);
    if (!response) {
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body: unknown = await response.json();
    // The scheduler is this Worker's own code; check the shape only enough to render.
    return isRecord(body) && isRecord(body.capacity) && typeof body.shards === 'number'
      ? (body as InsightsSchedulerStatus)
      : null;
  } catch (error) {
    console.warn('[insights] scheduler status read failed', error);
    return null;
  } finally {
    clearTimeout(timer);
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

export type ProjectInsightsReport = {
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
    db.execute<{
      id: string;
      name: string;
      state: string;
      tier: string | null;
      paused_reason: string | null;
      consecutive_failures: number;
      next_run_at: string | null;
      current_revision_id: string | null;
      approved: boolean;
      last_status: string | null;
      last_run_at: string | null;
    }>(sql`
      SELECT r.id, r.name, r.state, r.tier, r.paused_reason, r.consecutive_failures,
        r.next_run_at, r.current_revision_id, (r.approved_revision_id IS NOT NULL) AS approved,
        last.status AS last_status, last.started_at AS last_run_at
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
    reports: reports.rows.map((report) => ({
      id: report.id,
      name: report.name,
      state: report.state,
      tier: report.tier,
      pausedReason: report.paused_reason,
      consecutiveFailures: report.consecutive_failures,
      nextRunAt: report.next_run_at,
      lastStatus: report.last_status,
      lastRunAt: report.last_run_at,
      pendingRevisionId: report.state === 'pending' ? report.current_revision_id : null,
      approved: report.approved,
    })),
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
