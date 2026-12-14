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
import { and, desc, eq, sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { generateId } from '../../id.ts';
import { hasSqlState } from '../../pg-errors.ts';
import {
  customReportOwnerEvents,
  customReportRevisions,
  customReportRuns,
  customReports,
} from '../../schema.ts';
import type { CustomReportPauseReason, CustomReportState } from '../../schema.ts';
import type { InsightTier, InsightsCapacity } from '../insights/capacity.ts';
import { compileReport } from '../report-sql/index.ts';
import type { CompileReportResult, ReportColumnInfo } from '../report-sql/index.ts';
import {
  MAX_ROW_CAP,
  TIER_MAX_WINDOW_SECONDS,
  TIER_RUNS_PER_DAY,
  isInsightTier,
  tier2LoadPer5Min,
  tier2Share,
} from './caps.ts';
import type { Tier2Caps } from './caps.ts';
import { nextRunAt } from './result.ts';

export type CustomReportRow = typeof customReports.$inferSelect;
export type CustomReportRevisionRow = typeof customReportRevisions.$inferSelect;
export type CustomReportRunRow = typeof customReportRuns.$inferSelect;

/** Reports one project may hold (drafts included). */
export const MAX_REPORTS_PER_PROJECT = 50;
/** Revisions kept per report besides the current and approved ones. */
export const MAX_REVISIONS_PER_REPORT = 50;
/** After this many failed runs in a row a report pauses ('failing'). */
export const MAX_CONSECUTIVE_FAILURES = 5;
export const REPORT_NAME_MAX = 64;
const HOUR_MS = 60 * 60 * 1000;

/** A refusal the routes answer with `status` and `message`. */
export class CustomReportError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422 | 429;
  readonly code: string;
  constructor(status: CustomReportError['status'], code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * A report name: 1-64 characters of letters, digits, `-`, `_` and `.`,
 * starting with a letter or digit. It is shown in terminals and file names.
 */
export function validReportName(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || name.length > REPORT_NAME_MAX) {
    return false;
  }
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    const alnum =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (
      !alnum &&
      (index === 0 || !(name[index] === '-' || name[index] === '_' || name[index] === '.'))
    ) {
      return false;
    }
  }
  return true;
}

/** 1-based line and column of a UTF-16 offset in `source`. */
export type SourcePosition = Readonly<{ line: number; column: number }>;

export function sourcePosition(source: string, offset: number): SourcePosition {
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

export type CompileInput = Readonly<{
  sql: string;
  projectId: string;
  dataset: string;
  minimal: boolean;
  windowSeconds: number;
  now: number;
  maxRows?: number;
  shape?: 'report' | 'estimate';
}>;

/** Compiles a report over `[now − window, now)`. */
export function compileFor(input: CompileInput): CompileReportResult {
  return compileReport(input.sql, {
    dataset: input.dataset,
    projectId: input.projectId,
    from: new Date(input.now - input.windowSeconds * 1000),
    to: new Date(input.now),
    minimal: input.minimal,
    ...(input.maxRows === undefined ? {} : { maxRows: input.maxRows }),
    ...(input.shape === undefined ? {} : { shape: input.shape }),
  });
}

/** Checks a tier and window pair; throws a 400 refusal. */
export function checkTierWindow(tier: unknown, windowSeconds: number): InsightTier {
  if (!isInsightTier(tier)) {
    throw new CustomReportError(400, 'invalid tier', 'Use a tier of 5m, 15m, 30m, 1h or 1d.');
  }
  const max = TIER_MAX_WINDOW_SECONDS[tier];
  if (!Number.isInteger(windowSeconds) || windowSeconds < 3600 || windowSeconds > max) {
    throw new CustomReportError(
      400,
      'invalid window',
      `A ${tier} report reads a window from 1h to ${max / 86_400}d.`,
    );
  }
  return tier;
}

// ---------------------------------------------------------------------------
// Lookups, always scoped by project (and report).
// ---------------------------------------------------------------------------

export async function findReport(
  db: DbOrTx,
  projectId: string,
  reportId: string,
): Promise<CustomReportRow | null> {
  const [row] = await db
    .select()
    .from(customReports)
    .where(and(eq(customReports.id, reportId), eq(customReports.project_id, projectId)))
    .limit(1);
  return row ?? null;
}

export async function requireReport(
  db: DbOrTx,
  projectId: string,
  reportId: string,
): Promise<CustomReportRow> {
  const report = await findReport(db, projectId, reportId);
  if (!report) {
    throw new CustomReportError(404, 'report not found', 'No report with this ID in the project.');
  }
  return report;
}

export async function findRevision(
  db: DbOrTx,
  report: Pick<CustomReportRow, 'id' | 'project_id'>,
  revisionId: string | null,
): Promise<CustomReportRevisionRow | null> {
  if (!revisionId) {
    return null;
  }
  const [row] = await db
    .select()
    .from(customReportRevisions)
    .where(
      and(
        eq(customReportRevisions.id, revisionId),
        eq(customReportRevisions.report_id, report.id),
        eq(customReportRevisions.project_id, report.project_id),
      ),
    )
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

/** The run, scoped `runs.id = ? AND runs.report_id = ? AND runs.project_id = ?`. */
export async function findRun(
  db: DbOrTx,
  report: Pick<CustomReportRow, 'id' | 'project_id'>,
  runId: string,
): Promise<CustomReportRunRow | null> {
  const [row] = await db
    .select()
    .from(customReportRuns)
    .where(
      and(
        eq(customReportRuns.id, runId),
        eq(customReportRuns.report_id, report.id),
        eq(customReportRuns.project_id, report.project_id),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The newest scheduled run with a result, or null ("no recent result"). */
export async function latestRun(
  db: DbOrTx,
  report: Pick<CustomReportRow, 'id' | 'project_id'>,
): Promise<CustomReportRunRow | null> {
  const [row] = await db
    .select()
    .from(customReportRuns)
    .where(
      and(
        eq(customReportRuns.report_id, report.id),
        eq(customReportRuns.project_id, report.project_id),
        sql`${customReportRuns.kind} IN ('scheduled', 'manual')`,
        sql`${customReportRuns.status} IN ('ok', 'truncated')`,
      ),
    )
    .orderBy(desc(customReportRuns.started_at), desc(customReportRuns.id))
    .limit(1);
  return row ?? null;
}

/** Run metadata, newest first, without result bodies. */
export async function listRuns(
  db: DbOrTx,
  report: Pick<CustomReportRow, 'id' | 'project_id'>,
  limit = 50,
): Promise<Array<Omit<CustomReportRunRow, 'result'>>> {
  return db
    .select({
      id: customReportRuns.id,
      project_id: customReportRuns.project_id,
      report_id: customReportRuns.report_id,
      revision_id: customReportRuns.revision_id,
      kind: customReportRuns.kind,
      window_from: customReportRuns.window_from,
      window_to: customReportRuns.window_to,
      started_at: customReportRuns.started_at,
      finished_at: customReportRuns.finished_at,
      status: customReportRuns.status,
      error: customReportRuns.error,
      rows: customReportRuns.rows,
      bytes: customReportRuns.bytes,
      elapsed_ms: customReportRuns.elapsed_ms,
      sensitive: customReportRuns.sensitive,
      estimated: customReportRuns.estimated,
    })
    .from(customReportRuns)
    .where(
      and(
        eq(customReportRuns.report_id, report.id),
        eq(customReportRuns.project_id, report.project_id),
      ),
    )
    .orderBy(desc(customReportRuns.started_at), desc(customReportRuns.id))
    .limit(limit);
}

/** The newest run of each report in `reportIds` that holds a result. */
export async function latestRunsFor(
  db: DbOrTx,
  projectId: string,
): Promise<Map<string, Omit<CustomReportRunRow, 'result'>>> {
  const result = await db.execute<Omit<CustomReportRunRow, 'result'>>(sql`
    SELECT DISTINCT ON (report_id) id, project_id, report_id, revision_id, kind, window_from,
      window_to, started_at, finished_at, status, error, rows, bytes, elapsed_ms, sensitive, estimated
    FROM custom_report_runs
    WHERE project_id = ${projectId} AND kind IN ('scheduled', 'manual')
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
  report: Pick<CustomReportRow, 'id' | 'project_id'>,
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

type ReportChanges = Partial<Pick<CustomReportRow, 'name' | 'current_revision_id' | 'state'>>;

export async function createReport(
  db: DbOrTx,
  input: Readonly<{ projectId: string; userId: string; name: string; draft: RevisionDraft }>,
): Promise<{ report: CustomReportRow; revision: CustomReportRevisionRow }> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM projects WHERE id = ${input.projectId} FOR UPDATE`);
      const [{ count }] = (
        await tx.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM custom_reports WHERE project_id = ${input.projectId}`)
      ).rows;
      if (count >= MAX_REPORTS_PER_PROJECT) {
        throw new CustomReportError(
          409,
          'too many reports',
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
    });
  } catch (error) {
    if (hasSqlState(error, '23505')) {
      throw new CustomReportError(409, 'name taken', 'A report with this name already exists.');
    }
    throw error;
  }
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
  try {
    return await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(customReports)
        .where(eq(customReports.id, input.report.id))
        .for('update');
      if (!locked) {
        throw new CustomReportError(
          404,
          'report not found',
          'No report with this ID in the project.',
        );
      }
      let revision: CustomReportRevisionRow | null = null;
      const set: ReportChanges = {};
      if (input.name !== undefined) {
        set.name = input.name;
      }
      if (input.draft) {
        revision = await insertRevision(tx, locked, input.draft, input.userId);
        set.current_revision_id = revision.id;
        set.state = 'draft';
      }
      const [report] = await tx
        .update(customReports)
        .set({ ...set, updated_at: sql`now()` })
        .where(eq(customReports.id, locked.id))
        .returning();
      if (revision) {
        await trimRevisions(tx, locked.id);
      }
      return { report, revision };
    });
  } catch (error) {
    if (hasSqlState(error, '23505')) {
      throw new CustomReportError(409, 'name taken', 'A report with this name already exists.');
    }
    throw error;
  }
}

export async function deleteReport(db: DbOrTx, report: CustomReportRow): Promise<void> {
  await db
    .delete(customReports)
    .where(and(eq(customReports.id, report.id), eq(customReports.project_id, report.project_id)));
}

/**
 * Takes one preview or submit from the owner's hourly quota, counted across
 * all of their projects. False when the quota is used up.
 */
export async function takeOwnerQuota(
  db: DbOrTx,
  input: Readonly<{ ownerId: string; kind: 'preview' | 'submit'; limit: number; now: number }>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`void:tier2-quota:${input.ownerId}`}, 0))`,
    );
    const [{ count }] = (
      await tx.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM custom_report_owner_events
        WHERE owner_id = ${input.ownerId} AND kind = ${input.kind}
          AND at > ${new Date(input.now - HOUR_MS).toISOString()}`)
    ).rows;
    if (count >= input.limit) {
      return false;
    }
    await tx.insert(customReportOwnerEvents).values({
      id: generateId('cre'),
      owner_id: input.ownerId,
      kind: input.kind,
      at: new Date(input.now).toISOString(),
    });
    return true;
  });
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
      'not a draft',
      report.state === 'rejected'
        ? 'This revision was rejected. Save a new revision first.'
        : `This report is ${report.state}; only a draft can be submitted. Save a new revision first.`,
    );
  }
  const revision = await findRevision(db, report, report.current_revision_id);
  if (!revision) {
    throw new CustomReportError(409, 'no revision', 'This report has no SQL to submit.');
  }
  if (!input.caps.tiers.includes(revision.tier as InsightTier)) {
    throw new CustomReportError(
      422,
      'tier not allowed',
      `Your plan allows custom reports every ${input.caps.tiers.join(', ')}. Save the report with one of these tiers.`,
    );
  }
  const allowed = await takeOwnerQuota(db, {
    ownerId: input.ownerId,
    kind: 'submit',
    limit: input.caps.submitsPerHour,
    now: input.now,
  });
  if (!allowed) {
    throw new CustomReportError(
      429,
      'submit limit',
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
      throw new CustomReportError(409, 'changed', 'The report changed meanwhile. Try again.');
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

export type RunnableReport = Readonly<{ id: string; tier: InsightTier; approvedAt: string | null }>;

/** Reports that run on a schedule: approved and not paused, of live projects. */
async function runnableReports(
  db: DbOrTx,
  ownerId: string | null,
  excludeId: string | null,
): Promise<Array<RunnableReport>> {
  const result = await db.execute<{ id: string; tier: string; approved_at: string | null }>(sql`
    SELECT r.id, r.tier, r.approved_at FROM custom_reports r
    JOIN projects p ON p.id = r.project_id
    WHERE r.approved_revision_id IS NOT NULL AND r.paused_reason IS NULL AND p.status = 'active'
      ${ownerId === null ? sql`` : sql`AND p.user_id = ${ownerId}`}
      ${excludeId === null ? sql`` : sql`AND r.id <> ${excludeId}`}
    ORDER BY r.approved_at NULLS FIRST, r.id`);
  return result.rows
    .filter((row) => isInsightTier(row.tier))
    .map((row) => ({ id: row.id, tier: row.tier as InsightTier, approvedAt: row.approved_at }));
}

export type Admission =
  | { ok: true }
  | {
      ok: false;
      code: 'plan_reports' | 'plan_tier' | 'plan_runs' | 'platform_share' | 'platform_day';
      message: string;
    };

export type AdmissionInput = Readonly<{
  reportId: string;
  ownerId: string;
  tier: InsightTier;
  caps: Tier2Caps;
  capacity: Pick<InsightsCapacity, 'scheduledWindow' | 'boostCap' | 'tier2Per5Min' | 'tier2PerDay'>;
  /** The planned Insights peak of an ordinary hour. */
  insightsPeak: number;
}>;

/**
 * Whether one more report at `tier` fits: the owner's plan (reports, tiers,
 * runs a day, counted over all of their projects) and the platform's Tier 2
 * share and daily cap. The report itself is left out of the counts, so an
 * already running report can be re-approved at another tier.
 */
export async function checkAdmission(db: DbOrTx, input: AdmissionInput): Promise<Admission> {
  const { caps } = input;
  if (!caps.tiers.includes(input.tier)) {
    return {
      ok: false,
      code: 'plan_tier',
      message: `The owner's plan allows custom reports every ${caps.tiers.join(', ')}.`,
    };
  }
  const owned = await runnableReports(db, input.ownerId, input.reportId);
  if (caps.reports > 0 && owned.length + 1 > caps.reports) {
    return {
      ok: false,
      code: 'plan_reports',
      message: `The owner's plan runs at most ${caps.reports} custom reports across all projects.`,
    };
  }
  const ownerRuns = owned.reduce((sum, report) => sum + TIER_RUNS_PER_DAY[report.tier], 0);
  if (ownerRuns + TIER_RUNS_PER_DAY[input.tier] > caps.runsPerDay) {
    return {
      ok: false,
      code: 'plan_runs',
      message: `The owner's plan allows ${caps.runsPerDay} custom report runs a day across all projects; ${ownerRuns} are planned.`,
    };
  }
  const all = await runnableReports(db, null, input.reportId);
  const load = all.reduce((sum, report) => sum + tier2LoadPer5Min(report.tier), 0);
  const share = tier2Share(input.capacity, input.insightsPeak);
  if (load + tier2LoadPer5Min(input.tier) > share) {
    return {
      ok: false,
      code: 'platform_share',
      message: `The platform's custom report share (${share} calls per 5 minutes) is full. Try a slower tier.`,
    };
  }
  const runs = all.reduce((sum, report) => sum + TIER_RUNS_PER_DAY[report.tier], 0);
  if (runs + TIER_RUNS_PER_DAY[input.tier] > input.capacity.tier2PerDay) {
    return {
      ok: false,
      code: 'platform_day',
      message: `The platform runs at most ${input.capacity.tier2PerDay} custom report runs a day.`,
    };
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
  const owned = await runnableReports(db, ownerId, null);
  const paused: Array<string> = [];
  let kept = 0;
  let runs = 0;
  for (const report of owned) {
    const fits =
      (caps.reports === 0 || kept < caps.reports) &&
      caps.tiers.includes(report.tier) &&
      runs + TIER_RUNS_PER_DAY[report.tier] <= caps.runsPerDay;
    if (fits) {
      kept++;
      runs += TIER_RUNS_PER_DAY[report.tier];
    } else {
      paused.push(report.id);
    }
  }
  if (paused.length > 0) {
    await pauseReports(db, paused, 'over_cap');
    console.warn('[insights] paused custom reports over the owner plan caps', {
      ownerId,
      reports: paused.length,
    });
  }
  return paused;
}

async function pauseReports(
  db: DbOrTx,
  ids: ReadonlyArray<string>,
  reason: CustomReportPauseReason,
): Promise<void> {
  await db.execute(sql`
    UPDATE custom_reports SET paused_reason = ${reason},
      state = CASE WHEN state = 'active' THEN 'paused' ELSE state END,
      updated_at = now()
    WHERE id IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}) AND paused_reason IS NULL`);
}

/** Owner or administrator pause. An administrator's pause is not lifted by the owner. */
export async function pauseReport(
  db: DbOrTx,
  report: CustomReportRow,
  reason: 'owner' | 'admin',
): Promise<CustomReportRow> {
  if (!report.approved_revision_id) {
    throw new CustomReportError(409, 'not approved', 'This report has not been approved yet.');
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
    throw new CustomReportError(404, 'report not found', 'This custom report no longer exists.');
  }
  return current;
}

export async function resumeReport(
  db: DbOrTx,
  input: Readonly<{
    report: CustomReportRow;
    asAdmin: boolean;
    admission: () => Promise<Admission>;
    now: number;
  }>,
): Promise<CustomReportRow> {
  const { report } = input;
  if (report.paused_reason === null) {
    throw new CustomReportError(409, 'not paused', 'This report is not paused.');
  }
  if (report.paused_reason === 'admin' && !input.asAdmin) {
    throw new CustomReportError(
      403,
      'paused by administrator',
      'A platform administrator paused this report. Ask them to resume it.',
    );
  }
  const admission = await input.admission();
  if (!admission.ok) {
    throw new CustomReportError(422, admission.code, admission.message);
  }
  const tier = report.tier as InsightTier;
  const [updated] = await db
    .update(customReports)
    .set({
      paused_reason: null,
      consecutive_failures: 0,
      state: sql`CASE WHEN ${customReports.state} = 'paused' THEN 'active' ELSE ${customReports.state} END`,
      next_run_at: new Date(nextRunAt(report.id, tier, input.now)).toISOString(),
      updated_at: sql`now()`,
    })
    // Only the pause that was checked above is lifted: an administrator's pause
    // made during admission stays.
    .where(
      and(eq(customReports.id, report.id), eq(customReports.paused_reason, report.paused_reason)),
    )
    .returning();
  if (!updated) {
    throw new CustomReportError(409, 'changed', 'The report changed meanwhile. Try again.');
  }
  return updated;
}

/** Fields approval copies onto the report. */
export type ApprovalSettings = Readonly<{
  tier: InsightTier;
  windowSeconds: number;
  rowCap: number;
}>;

/** Marks `revisionId` approved and starts its schedule. Runs inside the caller's lock. */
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
      next_run_at: new Date(nextRunAt(report.id, settings.tier, now)).toISOString(),
      updated_at: sql`now()`,
    })
    .where(eq(customReports.id, report.id))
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
    throw new CustomReportError(404, 'report not found', 'This custom report no longer exists.');
  }
  if (report.state !== 'pending' || report.current_revision_id !== revisionId) {
    throw new CustomReportError(
      409,
      'stale revision',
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
  checkTierWindow(input.settings.tier, input.settings.windowSeconds);
  if (
    !Number.isInteger(input.settings.rowCap) ||
    input.settings.rowCap < 1 ||
    input.settings.rowCap > MAX_ROW_CAP
  ) {
    throw new CustomReportError(400, 'invalid row cap', `The row cap is 1 to ${MAX_ROW_CAP}.`);
  }
  return db.transaction(async (tx) => {
    const report = requirePendingRevision(await lockReport(tx, input.reportId), input.revisionId);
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
    const [updated] = await tx
      .update(customReports)
      .set({ state: 'rejected', updated_at: sql`now()` })
      .where(eq(customReports.id, report.id))
      .returning();
    return updated;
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
    decide: (
      tx: DbOrTx,
      report: CustomReportRow,
      revision: CustomReportRevisionRow,
    ) => Promise<boolean>;
    now: number;
  }>,
): Promise<CustomReportState | null> {
  return db.transaction(async (tx) => {
    const report = await lockReport(tx, input.reportId);
    if (
      !report ||
      report.state !== 'estimating' ||
      report.current_revision_id !== input.revisionId
    ) {
      return null;
    }
    const [revision] = await tx
      .update(customReportRevisions)
      .set({ estimate: input.estimate })
      .where(eq(customReportRevisions.id, input.revisionId))
      .returning();
    if (input.unusable) {
      await tx
        .update(customReports)
        .set({ state: 'draft', updated_at: sql`now()` })
        .where(eq(customReports.id, report.id));
      return 'draft';
    }
    if (await input.decide(tx, report, revision)) {
      const updated = await activate(
        tx,
        report,
        revision.id,
        {
          tier: revision.tier as InsightTier,
          windowSeconds: revision.window_seconds,
          rowCap: MAX_ROW_CAP,
        },
        'auto',
        null,
        input.now,
      );
      return updated.state;
    }
    await tx
      .update(customReports)
      .set({ state: 'pending', updated_at: sql`now()` })
      .where(eq(customReports.id, report.id));
    return 'pending';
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
