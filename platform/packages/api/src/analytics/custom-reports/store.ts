/**
 * Tier 2 custom reports in Postgres: create, revise, submit, pause, resume,
 * the administrator decisions (bound to a revision ID), per-owner quotas and
 * caps, and the reads the routes serve. Every lookup is scoped by project and
 * report, so an ID from another project is not found.
 *
 *   draft ─submit─▶ estimating ─(scheduler)─┬─ fits caps and auto ─▶ active
 *                                           └─ else ─▶ pending ─approve─▶ active
 *   pending ─reject─▶ rejected ─edit─▶ draft
 *   active ◀─pause/resume─▶ paused
 *   active ─edit─▶ draft (the approved revision keeps running until a new one is approved)
 */
import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { generateId } from '../../id.ts';
import { hasSqlState } from '../../pg-errors.ts';
import {
  customReportOwnerEvents,
  customReportRevisions,
  customReportRuns,
  customReports,
} from '../../schema.ts';
import type { CustomReportState } from '../../schema.ts';
import type { InsightTier, InsightsCapacity } from '../insights/capacity.ts';
import { HOUR_MS, TICK_MS, floorTo } from '../insights/plan.ts';
import { compileReport } from '../report-sql/index.ts';
import type { CompileReportResult, ReportColumnInfo } from '../report-sql/index.ts';
import {
  MAX_ROW_CAP,
  TIER_MAX_WINDOW_SECONDS,
  TIER_RUNS_PER_DAY,
  isInsightTier,
  tier2TickShares,
  withinLimit,
} from './caps.ts';
import type { Tier2Caps } from './caps.ts';
import { isAsciiAlnum, nextRunAt, runTicksOfDay, runsPerTick } from './result.ts';

export type CustomReportRow = typeof customReports.$inferSelect;
export type CustomReportRevisionRow = typeof customReportRevisions.$inferSelect;
export type CustomReportRunRow = typeof customReportRuns.$inferSelect;
/** A run without its result body. */
export type CustomReportRunMeta = Omit<CustomReportRunRow, 'result'>;
const { result: _result, ...runMetaColumns } = getTableColumns(customReportRuns);
type ReportRef = Pick<CustomReportRow, 'id' | 'project_id'>;

/** `report_id = ? AND project_id = ?`: every nested lookup is scoped by report and project. */
function ofReport(
  table: typeof customReportRuns | typeof customReportRevisions,
  report: ReportRef,
) {
  return and(eq(table.report_id, report.id), eq(table.project_id, report.project_id));
}

/** Reports one project may hold (drafts included). */
const MAX_REPORTS_PER_PROJECT = 50;
/** Revisions kept per report besides the current and approved ones. */
const MAX_REVISIONS_PER_REPORT = 50;
/** After this many failed runs in a row a report pauses ('failing'). */
export const MAX_CONSECUTIVE_FAILURES = 5;
const REPORT_NAME_MAX = 64;

/** Every `error` code a refused custom report request answers with. */
export type CustomReportErrorCode =
  | Exclude<Admission, { ok: true }>['code']
  | 'invalid_report_sql'
  | 'invalid_request'
  | 'invalid_tier'
  | 'invalid_window'
  | 'name_taken'
  | 'no_recent_result'
  | 'no_result'
  | 'no_revision'
  | 'not_approved'
  | 'not_draft'
  | 'not_paused'
  | 'not_recorded'
  | 'owner_not_found'
  | 'paused_by_admin'
  | 'preview_limit'
  | 'report_changed'
  | 'report_not_found'
  | 'run_not_found'
  | 'stale_revision'
  | 'submit_limit'
  | 'tier_not_allowed'
  | 'too_many_reports';

/** A refusal the routes answer with `status`, `code`, `message` and, for SQL errors, `errors`. */
export class CustomReportError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 429,
    readonly code: CustomReportErrorCode,
    message: string,
    readonly errors?: ReadonlyArray<unknown>,
  ) {
    super(message);
  }
}

/**
 * A report name: 1-64 characters of letters, digits, `-`, `_` and `.`,
 * starting with a letter or digit. It is shown in terminals and file names.
 */
export function validReportName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= REPORT_NAME_MAX &&
    Array.from(name).every(
      (char, index) => isAsciiAlnum(char) || (index > 0 && '-_.'.includes(char)),
    )
  );
}

/** 1-based line and column of a UTF-16 offset in `source`. */
export function sourcePosition(source: string, offset: number) {
  let line = 1;
  let column = 1;
  const end = Math.max(0, Math.min(offset, source.length));
  for (let index = 0; index < end; index++) {
    if (source[index] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

/** Compiles a report over `[now − window, now)`. */
export function compileFor({
  sql: source,
  windowSeconds,
  now,
  ...options
}: Readonly<{
  sql: string;
  projectId: string;
  dataset: string;
  minimal: boolean;
  windowSeconds: number;
  now: number;
  maxRows?: number;
  shape?: 'report' | 'estimate';
}>): CompileReportResult {
  return compileReport(source, {
    ...options,
    from: new Date(now - windowSeconds * 1000),
    to: new Date(now),
  });
}

/** Checks a tier and window pair; throws a 400 refusal. */
export function checkTierWindow(tier: unknown, windowSeconds: number): InsightTier {
  if (!isInsightTier(tier)) {
    throw new CustomReportError(400, 'invalid_tier', 'Use a tier of 5m, 15m, 30m, 1h or 1d.');
  }
  const max = TIER_MAX_WINDOW_SECONDS[tier];
  if (!Number.isInteger(windowSeconds) || windowSeconds < 3600 || windowSeconds > max) {
    throw new CustomReportError(
      400,
      'invalid_window',
      `A ${tier} report reads a window from 1h to ${max / 86_400}d.`,
    );
  }
  return tier;
}

// ---------------------------------------------------------------------------
// Lookups, always scoped by project (and report).
// ---------------------------------------------------------------------------

export async function requireReport(
  db: DbOrTx,
  projectId: string,
  reportId: string,
): Promise<CustomReportRow> {
  const [report] = await db
    .select()
    .from(customReports)
    .where(and(eq(customReports.id, reportId), eq(customReports.project_id, projectId)))
    .limit(1);
  if (!report) {
    throw new CustomReportError(404, 'report_not_found', 'No report with this ID in the project.');
  }
  return report;
}

export async function findRevision(
  db: DbOrTx,
  report: ReportRef,
  revisionId: string | null,
): Promise<CustomReportRevisionRow | null> {
  if (!revisionId) {
    return null;
  }
  const [row] = await db
    .select()
    .from(customReportRevisions)
    .where(and(eq(customReportRevisions.id, revisionId), ofReport(customReportRevisions, report)))
    .limit(1);
  return row ?? null;
}

export async function listReports(db: DbOrTx, projectId: string): Promise<Array<CustomReportRow>> {
  return db
    .select()
    .from(customReports)
    .where(eq(customReports.project_id, projectId))
    .orderBy(customReports.name);
}

export async function findRun(
  db: DbOrTx,
  report: ReportRef,
  runId: string,
): Promise<CustomReportRunRow | null> {
  const [row] = await db
    .select()
    .from(customReportRuns)
    .where(and(eq(customReportRuns.id, runId), ofReport(customReportRuns, report)))
    .limit(1);
  return row ?? null;
}

/** The newest scheduled run with a result, or null ("no recent result"). */
export async function latestRun(db: DbOrTx, report: ReportRef): Promise<CustomReportRunRow | null> {
  const [row] = await db
    .select()
    .from(customReportRuns)
    .where(
      and(
        ofReport(customReportRuns, report),
        sql`${customReportRuns.kind} IN ('scheduled', 'manual')`,
        sql`${customReportRuns.status} IN ('ok', 'truncated')`,
      ),
    )
    .orderBy(desc(customReportRuns.started_at), desc(customReportRuns.id))
    .limit(1);
  return row ?? null;
}

/** Run metadata, newest first, without result bodies. */
export async function listRuns(db: DbOrTx, report: ReportRef): Promise<Array<CustomReportRunMeta>> {
  return db
    .select(runMetaColumns)
    .from(customReportRuns)
    .where(ofReport(customReportRuns, report))
    .orderBy(desc(customReportRuns.started_at), desc(customReportRuns.id))
    .limit(50);
}

/** The newest scheduled or manual run (failed ones too) of each report of the project, or of one. */
export async function latestRunsFor(
  db: DbOrTx,
  projectId: string,
  reportId?: string,
): Promise<Map<string, CustomReportRunMeta>> {
  const result = await db.execute<CustomReportRunMeta>(sql`
    SELECT DISTINCT ON (report_id) id, project_id, report_id, revision_id, kind, window_from,
      window_to, started_at, finished_at, status, error, rows, bytes, elapsed_ms, sensitive, estimated
    FROM custom_report_runs
    WHERE project_id = ${projectId} AND kind IN ('scheduled', 'manual')
      ${reportId === undefined ? sql`` : sql`AND report_id = ${reportId}`}
    ORDER BY report_id, started_at DESC, id DESC`);
  return new Map(result.rows.map((row) => [row.report_id, row]));
}

// ---------------------------------------------------------------------------
// Writes by the project's members.
// ---------------------------------------------------------------------------

export type RevisionDraft = Readonly<{
  sql: string;
  tier: InsightTier;
  windowSeconds: number;
  compiledSql: string;
  columns: ReadonlyArray<ReportColumnInfo>;
  sensitiveColumns: ReadonlyArray<string>;
}>;

async function insertRevision(
  tx: DbOrTx,
  report: ReportRef,
  draft: RevisionDraft,
  userId: string,
): Promise<CustomReportRevisionRow> {
  const [revision] = await tx
    .insert(customReportRevisions)
    .values({
      id: generateId('crv'),
      project_id: report.project_id,
      report_id: report.id,
      void_sql: draft.sql,
      compiled_sql: draft.compiledSql,
      columns: draft.columns,
      sensitive_columns: [...draft.sensitiveColumns],
      tier: draft.tier,
      window_seconds: draft.windowSeconds,
      created_by: userId,
    })
    .returning();
  return revision;
}

/** Drops the oldest revisions past the newest 50, keeping the current and approved ones. */
async function trimRevisions(tx: DbOrTx, reportId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM custom_report_revisions rv
    USING custom_reports r
    WHERE rv.report_id = ${reportId} AND r.id = rv.report_id
      AND rv.id IS DISTINCT FROM r.current_revision_id
      AND rv.id IS DISTINCT FROM r.approved_revision_id
      AND rv.id NOT IN (
        SELECT id FROM custom_report_revisions WHERE report_id = ${reportId}
        ORDER BY created_at DESC, id DESC LIMIT ${MAX_REVISIONS_PER_REPORT})`);
}

function nameTaken(error: unknown): never {
  if (hasSqlState(error, '23505')) {
    throw new CustomReportError(409, 'name_taken', 'A report with this name already exists.');
  }
  throw error;
}

export async function createReport(
  db: DbOrTx,
  input: Readonly<{ projectId: string; userId: string; name: string; draft: RevisionDraft }>,
): Promise<{ report: CustomReportRow; revision: CustomReportRevisionRow }> {
  return db
    .transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM projects WHERE id = ${input.projectId} FOR UPDATE`);
      const [{ count }] = (
        await tx.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM custom_reports WHERE project_id = ${input.projectId}`)
      ).rows;
      if (count >= MAX_REPORTS_PER_PROJECT) {
        throw new CustomReportError(
          409,
          'too_many_reports',
          `A project holds at most ${MAX_REPORTS_PER_PROJECT} reports. Delete one first.`,
        );
      }
      const [created] = await tx
        .insert(customReports)
        .values({
          id: generateId('crp'),
          project_id: input.projectId,
          name: input.name,
          state: 'draft',
          created_by: input.userId,
        })
        .returning();
      const revision = await insertRevision(tx, created, input.draft, input.userId);
      const [report] = await tx
        .update(customReports)
        .set({ current_revision_id: revision.id })
        .where(eq(customReports.id, created.id))
        .returning();
      return { report, revision };
    })
    .catch(nameTaken);
}

/** A new name, and/or a new revision. Editing a report sends it back to draft. */
export async function reviseReport(
  db: DbOrTx,
  input: Readonly<{
    report: CustomReportRow;
    userId: string;
    name?: string;
    draft?: RevisionDraft;
  }>,
): Promise<{ report: CustomReportRow; revision: CustomReportRevisionRow | null }> {
  return db
    .transaction(async (tx) => {
      const locked = await lockReport(tx, input.report.id);
      if (!locked) {
        throw new CustomReportError(
          404,
          'report_not_found',
          'No report with this ID in the project.',
        );
      }
      const revision = input.draft
        ? await insertRevision(tx, locked, input.draft, input.userId)
        : null;
      const [report] = await tx
        .update(customReports)
        .set({
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(revision ? { current_revision_id: revision.id, state: 'draft' as const } : {}),
          updated_at: sql`now()`,
        })
        .where(eq(customReports.id, locked.id))
        .returning();
      if (revision) {
        await trimRevisions(tx, locked.id);
      }
      return { report, revision };
    })
    .catch(nameTaken);
}

export async function deleteReport(db: DbOrTx, report: CustomReportRow): Promise<void> {
  await db
    .delete(customReports)
    .where(and(eq(customReports.id, report.id), eq(customReports.project_id, report.project_id)));
}

/**
 * Takes one preview or submit from the owner's hourly quota, counted across
 * all of their projects. Returns the use's ID, or null when the quota is used
 * up; a limit of 0 means no limit, and the use is still recorded.
 */
export async function takeOwnerQuota(
  db: DbOrTx,
  input: Readonly<{ ownerId: string; kind: 'preview' | 'submit'; limit: number; now: number }>,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`void:tier2-quota:${input.ownerId}`}, 0))`,
    );
    if (
      input.limit > 0 &&
      (await ownerQuotaUsed(tx, input.ownerId, input.kind, input.now)) >= input.limit
    ) {
      return null;
    }
    const id = generateId('cre');
    await tx.insert(customReportOwnerEvents).values({
      id,
      owner_id: input.ownerId,
      kind: input.kind,
      at: new Date(input.now).toISOString(),
    });
    return id;
  });
}

/** Gives back a use taken by takeOwnerQuota, when nothing ran. */
export async function releaseOwnerQuota(db: DbOrTx, id: string): Promise<void> {
  await db.delete(customReportOwnerEvents).where(eq(customReportOwnerEvents.id, id));
}

/** Uses of an owner's quota in the last hour (shown as "previews left"). */
export async function ownerQuotaUsed(
  db: DbOrTx,
  ownerId: string,
  kind: 'preview' | 'submit',
  now: number,
): Promise<number> {
  const [{ count }] = (
    await db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM custom_report_owner_events
      WHERE owner_id = ${ownerId} AND kind = ${kind}
        AND at > ${new Date(now - HOUR_MS).toISOString()}`)
  ).rows;
  return count;
}

/** Sends the current revision to the scheduler's estimate. */
export async function submitReport(
  db: DbOrTx,
  input: Readonly<{
    report: CustomReportRow;
    userId: string;
    ownerId: string;
    caps: Tier2Caps;
    now: number;
  }>,
): Promise<CustomReportRow> {
  const { report } = input;
  if (report.state !== 'draft') {
    throw new CustomReportError(
      409,
      'not_draft',
      report.state === 'rejected'
        ? 'This revision was rejected. Save a new revision first.'
        : `This report is ${report.state}; only a draft can be submitted. Save a new revision first.`,
    );
  }
  const revision = await findRevision(db, report, report.current_revision_id);
  if (!revision) {
    throw new CustomReportError(409, 'no_revision', 'This report has no SQL to submit.');
  }
  if (!input.caps.tiers.includes(revision.tier as InsightTier)) {
    throw new CustomReportError(
      422,
      'tier_not_allowed',
      `Your plan allows custom reports every ${input.caps.tiers.join(', ')}. Save the report with one of these tiers.`,
    );
  }
  const used = await takeOwnerQuota(db, {
    ownerId: input.ownerId,
    kind: 'submit',
    limit: input.caps.submitsPerHour,
    now: input.now,
  });
  if (used === null) {
    throw new CustomReportError(
      429,
      'submit_limit',
      `The project owner can submit ${input.caps.submitsPerHour} custom reports per hour. Try again later.`,
    );
  }
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(customReports)
      .set({ state: 'estimating', updated_at: sql`now()` })
      .where(
        and(
          eq(customReports.id, report.id),
          eq(customReports.state, 'draft'),
          eq(customReports.current_revision_id, revision.id),
        ),
      )
      .returning();
    if (!updated) {
      throw new CustomReportError(
        409,
        'report_changed',
        'The report changed meanwhile. Try again.',
      );
    }
    await tx
      .update(customReportRevisions)
      .set({
        submitted_by: input.userId,
        submitted_at: new Date(input.now).toISOString(),
        estimate: null,
        decision: null,
        decided_by: null,
        decided_at: null,
        note: null,
      })
      .where(eq(customReportRevisions.id, revision.id));
    return updated;
  });
}

// ---------------------------------------------------------------------------
// Caps and admission.
// ---------------------------------------------------------------------------

/** Reports that run on a schedule: approved and not paused, of live projects. */
async function runnableReports(
  db: DbOrTx,
  filter: SQL,
): Promise<Array<{ id: string; tier: InsightTier; ownerId: string }>> {
  const result = await db.execute<{ id: string; tier: string; owner_id: string }>(sql`
    SELECT r.id, r.tier, p.user_id AS owner_id FROM custom_reports r
    JOIN projects p ON p.id = r.project_id
    WHERE r.approved_revision_id IS NOT NULL AND r.paused_reason IS NULL AND p.status = 'active'
      AND ${filter}
    ORDER BY r.approved_at NULLS FIRST, r.id`);
  return result.rows.flatMap((row) =>
    isInsightTier(row.tier) ? [{ id: row.id, tier: row.tier, ownerId: row.owner_id }] : [],
  );
}

export type Admission =
  | { ok: true }
  | {
      ok: false;
      code: 'plan_reports' | 'plan_tier' | 'plan_runs' | 'platform_share' | 'platform_day';
      message: string;
    };

type AdmissionInput = Readonly<{
  reportId: string;
  ownerId: string;
  tier: InsightTier;
  caps: Tier2Caps;
  capacity: Pick<InsightsCapacity, 'scheduledWindow' | 'boostCap' | 'tier2Per5Min' | 'tier2PerDay'>;
  /** Planned Insights calls of each tick of a UTC day (`insightsDayPlan`). */
  insightsPlan: ReadonlyArray<number>;
}>;

/**
 * Whether one more report at `tier` fits: the owner's plan (reports, tiers,
 * runs a day, counted over all of their projects) and the platform's Tier 2
 * share and daily cap. The share is checked the way the lane spends it: every
 * tick the report runs in (its own offset, once a period) must hold all of that
 * tick's planned runs within the tick's share, so an admitted report runs on
 * time. The report itself is left out of the counts, so an already running
 * report can be re-approved at another tier.
 */
export async function checkAdmission(db: DbOrTx, input: AdmissionInput): Promise<Admission> {
  const { caps } = input;
  const refuse = (code: Exclude<Admission, { ok: true }>['code'], message: string) =>
    ({ ok: false, code, message }) as const;
  if (!caps.tiers.includes(input.tier)) {
    return refuse(
      'plan_tier',
      `The owner's plan allows custom reports every ${caps.tiers.join(', ')}.`,
    );
  }
  const all = await runnableReports(db, sql`r.id <> ${input.reportId}`);
  const owned = all.filter((report) => report.ownerId === input.ownerId);
  if (!withinLimit(caps.reports, owned.length)) {
    return refuse(
      'plan_reports',
      `The owner's plan runs at most ${caps.reports} custom reports across all projects.`,
    );
  }
  const ownerRuns = owned.reduce((sum, report) => sum + TIER_RUNS_PER_DAY[report.tier], 0);
  if (!withinLimit(caps.runsPerDay, ownerRuns, TIER_RUNS_PER_DAY[input.tier])) {
    return refuse(
      'plan_runs',
      `The owner's plan allows ${caps.runsPerDay} custom report runs a day across all projects; ${ownerRuns} are planned.`,
    );
  }
  const shares = tier2TickShares(input.capacity, input.insightsPlan);
  const planned = runsPerTick(all);
  if (runTicksOfDay(input.reportId, input.tier).some((tick) => planned[tick] + 1 > shares[tick])) {
    return refuse(
      'platform_share',
      "The platform's custom report share is full at this report's run times. Try another tier.",
    );
  }
  const runs = all.reduce((sum, report) => sum + TIER_RUNS_PER_DAY[report.tier], 0);
  if (runs + TIER_RUNS_PER_DAY[input.tier] > input.capacity.tier2PerDay) {
    return refuse(
      'platform_day',
      `The platform runs at most ${input.capacity.tier2PerDay} custom report runs a day.`,
    );
  }
  return { ok: true };
}

/**
 * Pauses the owner's newest running reports ('over_cap') until the rest fit
 * the plan: after a downgrade, a transfer or a cap change. Returns their IDs.
 */
export async function enforceOwnerCaps(
  db: DbOrTx,
  ownerId: string,
  caps: Tier2Caps,
): Promise<Array<string>> {
  const owned = await runnableReports(db, sql`p.user_id = ${ownerId}`);
  const paused: Array<string> = [];
  let kept = 0;
  let runs = 0;
  for (const report of owned) {
    const fits =
      withinLimit(caps.reports, kept) &&
      caps.tiers.includes(report.tier) &&
      withinLimit(caps.runsPerDay, runs, TIER_RUNS_PER_DAY[report.tier]);
    if (fits) {
      kept++;
      runs += TIER_RUNS_PER_DAY[report.tier];
    } else {
      paused.push(report.id);
    }
  }
  if (paused.length > 0) {
    await db.execute(sql`
      UPDATE custom_reports SET paused_reason = 'over_cap',
        state = CASE WHEN state = 'active' THEN 'paused' ELSE state END,
        updated_at = now()
      WHERE id IN (${sql.join(
        paused.map((id) => sql`${id}`),
        sql`, `,
      )}) AND paused_reason IS NULL`);
    console.warn('[insights] paused custom reports over the owner plan caps', {
      ownerId,
      reports: paused.length,
    });
  }
  return paused;
}

/** Owner or administrator pause. An administrator's pause is not lifted by the owner. */
export async function pauseReport(
  db: DbOrTx,
  report: CustomReportRow,
  reason: 'owner' | 'admin',
): Promise<CustomReportRow> {
  if (!report.approved_revision_id) {
    throw new CustomReportError(409, 'not_approved', 'This report has not been approved yet.');
  }
  if (report.paused_reason === 'admin' || report.paused_reason === reason) {
    return report;
  }
  // The predicate, not the snapshot, keeps an administrator's pause: one may
  // land between the caller's read and this update.
  const [updated] = await db
    .update(customReports)
    .set({
      paused_reason: reason,
      state: sql`CASE WHEN ${customReports.state} = 'active' THEN 'paused' ELSE ${customReports.state} END`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(customReports.id, report.id),
        sql`${customReports.paused_reason} IS DISTINCT FROM 'admin'`,
      ),
    )
    .returning();
  if (updated) {
    return updated;
  }
  const [current] = await db.select().from(customReports).where(eq(customReports.id, report.id));
  if (!current) {
    throw new CustomReportError(404, 'report_not_found', 'This custom report no longer exists.');
  }
  return current;
}

/**
 * Serializes admission across reports: approval, auto-approval and resume each
 * take it after their own report's row lock and hold it until they commit, so
 * the next admission's read of the running reports counts the report this one
 * started. A row lock alone guards only its own report: two admissions would
 * read the same room and both fit.
 */
export async function lockTier2Admission(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('void:tier2-admission', 0))`);
}

export async function resumeReport(
  db: DbOrTx,
  input: Readonly<{
    report: CustomReportRow;
    asAdmin: boolean;
    /** Runs inside the admission lock; it must query through `tx`, never the outer handle. */
    admission: (tx: DbOrTx) => Promise<Admission>;
    now: number;
  }>,
): Promise<CustomReportRow> {
  const { report } = input;
  if (report.paused_reason === null) {
    throw new CustomReportError(409, 'not_paused', 'This report is not paused.');
  }
  if (report.paused_reason === 'admin' && !input.asAdmin) {
    throw new CustomReportError(
      403,
      'paused_by_admin',
      'A platform administrator paused this report. Ask them to resume it.',
    );
  }
  const tier = report.tier as InsightTier;
  const pausedReason = report.paused_reason;
  return db.transaction(async (tx) => {
    // The report's row first, like approval, so a resume and an approval of the same
    // report never wait on each other's lock.
    await lockReport(tx, report.id);
    await lockTier2Admission(tx);
    const admission = await input.admission(tx);
    if (!admission.ok) {
      throw new CustomReportError(422, admission.code, admission.message);
    }
    const [updated] = await tx
      .update(customReports)
      .set({
        paused_reason: null,
        consecutive_failures: 0,
        state: sql`CASE WHEN ${customReports.state} = 'paused' THEN 'active' ELSE ${customReports.state} END`,
        next_run_at: new Date(nextRunAt(report.id, tier, input.now)).toISOString(),
        updated_at: sql`now()`,
      })
      // Only the pause that was checked above is lifted: an administrator's pause
      // made after the caller read the report stays.
      .where(and(eq(customReports.id, report.id), eq(customReports.paused_reason, pausedReason)))
      .returning();
    if (!updated) {
      throw new CustomReportError(
        409,
        'report_changed',
        'The report changed meanwhile. Try again.',
      );
    }
    return updated;
  });
}

/** Fields approval copies onto the report. */
type ApprovalSettings = Readonly<{
  tier: InsightTier;
  windowSeconds: number;
  rowCap: number;
}>;

/**
 * Marks `revisionId` approved and starts its schedule. Runs inside the caller's lock.
 * The first run is due at the next 5-minute boundary, not the hashed slot, so the
 * first result does not wait up to a whole tier period; that run moves the report
 * onto its slot.
 */
async function activate(
  tx: DbOrTx,
  report: CustomReportRow,
  revisionId: string,
  settings: ApprovalSettings,
  decision: 'approved' | 'auto',
  deciderId: string | null,
  now: number,
): Promise<CustomReportRow> {
  await tx
    .update(customReportRevisions)
    .set({ decision, decided_by: deciderId, decided_at: new Date(now).toISOString() })
    .where(eq(customReportRevisions.id, revisionId));
  const state: CustomReportState = report.paused_reason === null ? 'active' : 'paused';
  // A first approval runs at the next tick. A new revision on the same tier keeps
  // the schedule, so approving again never brings a run forward.
  const keepSchedule =
    report.approved_revision_id !== null &&
    report.tier === settings.tier &&
    report.next_run_at !== null;
  const firstRun =
    report.approved_revision_id === null
      ? floorTo(now, TICK_MS) + TICK_MS
      : nextRunAt(report.id, settings.tier, now);
  const [updated] = await tx
    .update(customReports)
    .set({
      state,
      approved_revision_id: revisionId,
      tier: settings.tier,
      window_seconds: settings.windowSeconds,
      row_cap: settings.rowCap,
      approved_at: new Date(now).toISOString(),
      consecutive_failures: 0,
      ...(keepSchedule ? {} : { next_run_at: new Date(firstRun).toISOString() }),
      updated_at: sql`now()`,
    })
    .where(eq(customReports.id, report.id))
    .returning();
  return updated;
}

async function setState(tx: DbOrTx, reportId: string, state: CustomReportState) {
  const [updated] = await tx
    .update(customReports)
    .set({ state, updated_at: sql`now()` })
    .where(eq(customReports.id, reportId))
    .returning();
  return updated;
}

async function lockReport(tx: DbOrTx, reportId: string): Promise<CustomReportRow | null> {
  const [row] = await tx
    .select()
    .from(customReports)
    .where(eq(customReports.id, reportId))
    .for('update');
  return row ?? null;
}

function requirePendingRevision(
  report: CustomReportRow | null,
  revisionId: string,
): CustomReportRow {
  if (!report) {
    throw new CustomReportError(404, 'report_not_found', 'This custom report no longer exists.');
  }
  if (report.state !== 'pending' || report.current_revision_id !== revisionId) {
    throw new CustomReportError(
      409,
      'stale_revision',
      'This revision is no longer the one waiting for review. The owner changed or withdrew it; reload the queue.',
    );
  }
  return report;
}

/** Administrator approval of the pending revision `revisionId`; 409 when it is no longer pending. */
export async function approveRevision(
  db: DbOrTx,
  input: Readonly<{
    reportId: string;
    revisionId: string;
    adminId: string;
    settings: ApprovalSettings;
    /** Runs inside the lock; it must query through `tx`, never the outer handle. */
    admission: (tx: DbOrTx, report: CustomReportRow) => Promise<Admission>;
    now: number;
  }>,
): Promise<CustomReportRow> {
  // The admin form already checks the row cap (1 to MAX_ROW_CAP); the window depends on the tier.
  checkTierWindow(input.settings.tier, input.settings.windowSeconds);
  return db.transaction(async (tx) => {
    const report = requirePendingRevision(await lockReport(tx, input.reportId), input.revisionId);
    await lockTier2Admission(tx);
    const admission = await input.admission(tx, report);
    if (!admission.ok) {
      throw new CustomReportError(422, admission.code, admission.message);
    }
    return activate(
      tx,
      report,
      input.revisionId,
      input.settings,
      'approved',
      input.adminId,
      input.now,
    );
  });
}

export async function rejectRevision(
  db: DbOrTx,
  input: Readonly<{
    reportId: string;
    revisionId: string;
    adminId: string;
    note: string;
    now: number;
  }>,
): Promise<CustomReportRow> {
  return db.transaction(async (tx) => {
    const report = requirePendingRevision(await lockReport(tx, input.reportId), input.revisionId);
    await tx
      .update(customReportRevisions)
      .set({
        decision: 'rejected',
        decided_by: input.adminId,
        decided_at: new Date(input.now).toISOString(),
        note: input.note,
      })
      .where(eq(customReportRevisions.id, input.revisionId));
    return setState(tx, report.id, 'rejected');
  });
}

export type EstimateRecord = Readonly<{
  at: string;
  runsPerDay: number;
  windowSeconds: number;
  storedRows: number | null;
  represented: number | null;
  elapsedMs: number | null;
  previewRows: number | null;
  previewElapsedMs: number | null;
  error?: string;
}>;

/**
 * Ends an estimate: stores it on the revision, then activates the report
 * (`auto`) or queues it for an administrator. Nothing changes when the
 * revision is no longer the one estimating (the owner edited it).
 */
export async function finishEstimate(
  db: DbOrTx,
  input: Readonly<{
    reportId: string;
    revisionId: string;
    estimate: EstimateRecord;
    /** The SQL cannot compile now (minimal mode): back to draft with the error. */
    unusable: boolean;
    /** Runs inside the transaction; it must query through `tx`, never the outer handle. */
    decide: (tx: DbOrTx) => Promise<boolean>;
    now: number;
  }>,
): Promise<void> {
  return db.transaction(async (tx) => {
    const report = await lockReport(tx, input.reportId);
    if (
      !report ||
      report.state !== 'estimating' ||
      report.current_revision_id !== input.revisionId
    ) {
      return;
    }
    const [revision] = await tx
      .update(customReportRevisions)
      .set({ estimate: input.estimate })
      .where(eq(customReportRevisions.id, input.revisionId))
      .returning();
    if (input.unusable) {
      await setState(tx, report.id, 'draft');
      return;
    }
    await lockTier2Admission(tx);
    if (await input.decide(tx)) {
      const settings = {
        tier: revision.tier as InsightTier,
        windowSeconds: revision.window_seconds,
        rowCap: MAX_ROW_CAP,
      };
      await activate(tx, report, revision.id, settings, 'auto', null, input.now);
    } else {
      await setState(tx, report.id, 'pending');
    }
  });
}

/** The last preview of a revision, for the estimate ("elapsed and rows of the last preview"). */
export async function lastPreview(
  db: DbOrTx,
  revisionId: string,
): Promise<{ rows: number; elapsedMs: number | null } | null> {
  const [row] = await db
    .select({ rows: customReportRuns.rows, elapsedMs: customReportRuns.elapsed_ms })
    .from(customReportRuns)
    .where(and(eq(customReportRuns.revision_id, revisionId), eq(customReportRuns.kind, 'preview')))
    .orderBy(desc(customReportRuns.started_at))
    .limit(1);
  return row ?? null;
}
