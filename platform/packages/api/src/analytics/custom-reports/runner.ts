/**
 * The Tier 2 lane of the Insights scheduler (design doc 0107 "Phase 8 as
 * built"). It runs after the deploy boost and before catch-up:
 *
 *   poked or a run is due ─▶ one Postgres read of the due work
 *   ─▶ skip runs that missed their slot by more than one period (a 'skipped' row)
 *   ─▶ pause each owner's newest reports over the plan caps ('over_cap')
 *   ─▶ room = min(this tick's share − Tier 2 calls of this tick,
 *                 window share − Tier 2 calls in the 310 s window,
 *                 platform runs left today, the tick's own cap)
 *   ─▶ jobs round-robin by owner: runs on their own schedule first, then early
 *      first runs, then submit-time estimates; 1 `scheduled` unit each, through
 *      the same Analytics Engine path
 *   ─▶ one Postgres write per job; then the next due time
 *
 * Only a failure of the report's own query counts toward its 5-failure pause:
 * Analytics Engine refusing the SQL (400, 422), its answer being too large or too
 * heavy, or the query running out of time (AE's "timed out" 429, or no whole answer
 * within 25 s). A 5xx, a full queue or a transport error is platform trouble: the
 * run is recorded as failed and the schedule moves on, but the count stays. An
 * estimate that meets such trouble stays `estimating` and is tried again on the
 * next tick, up to 6 times.
 *
 * The share is `min(tier2Per5Min, window − Insights peak − boost − 10)` per 310 s
 * window, so Tier 2 never takes Insights' share. A window holds two ticks, so a
 * tick spends at most half of what its busier window leaves (`tier2TickShares`,
 * from the Insights calls planned in each tick of the day). Admission checks each
 * report's run times against those same tick shares, so everything admitted runs
 * on time and only estimates and first runs wait for leftover room. A quiet tick
 * (not poked, nothing due) opens no Postgres connection.
 */
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PlatformBusyError } from '../../cloudflare-read-budget.ts';
import type { Db, DbOrTx } from '../../db.ts';
import { generateId } from '../../id.ts';
import { isForeignKeyViolation } from '../../pg-errors.ts';
import { customReportRuns } from '../../schema.ts';
import type { CustomReportRunKind, CustomReportRunStatus } from '../../schema.ts';
import { isAdminSuspended } from '../../suspension.ts';
import type { InsightTier, InsightsCapacity } from '../insights/capacity.ts';
import { DAY_MS, DAY_TICKS, HOUR_MS, TICK_MS, recentCalls, tickOfDay } from '../insights/plan.ts';
import type { CompileReportResult } from '../report-sql/index.ts';
import {
  MAX_ROW_CAP,
  TIER_RUNS_PER_DAY,
  isInsightTier,
  readOwnerTier2Caps,
  tier2Share,
  tier2TickShares,
} from './caps.ts';
import type { Tier2Caps } from './caps.ts';
import { buildSnapshot, nextRunAt, onSchedule, tierPeriodMs } from './result.ts';
import type { ReportSnapshot } from './result.ts';
import {
  MAX_CONSECUTIVE_FAILURES,
  checkAdmission,
  compileFor,
  enforceOwnerCaps,
  finishEstimate,
  lastPreview,
} from './store.ts';
import type { EstimateRecord } from './store.ts';

/** Due reports read per tick; the rest wait for the next tick. */
const MAX_DUE_ROWS = 1000;
/** Skipped run rows written per tick at most; further missed slots move without a row. */
const MAX_SKIPPED_PER_TICK = 500;
/** Estimate calls of a revision that may meet Analytics Engine trouble before it goes to review. */
const MAX_ESTIMATE_TRIES = 6;

/** One Analytics Engine answer, as the scheduler's query function returns it. */
type Tier2Answer =
  | { kind: 'ok'; data: ReadonlyArray<unknown> }
  | { kind: 'split'; reason: string }
  | { kind: 'queue' }
  | { kind: 'slow' }
  | { kind: 'failed'; reason: string; status?: number };

export type Tier2State = {
  /** The next due run (epoch ms), or null when nothing is planned. */
  dueAt: number | null;
  /** When the lane last read Postgres; a poke after it reads again. */
  checkedAt: number;
  /** The owner served last, for the round-robin. */
  cursor: string | null;
  /** UTC day start and the Tier 2 calls of that day (the platform's daily cap). */
  day: number;
  dayCalls: number;
  /** `[epoch ms, calls]` per tick, for the share of the 310 s window. */
  calls: Array<[number, number]>;
  /** Tier 2 calls at one boundary, so a 30 s retry of the tick spends only what is left. */
  tick: { boundary: number; calls: number } | null;
};

export function emptyTier2State(): Tier2State {
  return { dueAt: null, checkedAt: 0, cursor: null, day: 0, dayCalls: 0, calls: [], tick: null };
}

export function normalizeTier2State(stored: unknown): Tier2State {
  const state = { ...emptyTier2State(), ...(stored && typeof stored === 'object' ? stored : {}) };
  state.calls = Array.isArray(state.calls) ? state.calls : [];
  const tick = state.tick as Partial<Tier2State['tick']> | null;
  state.tick =
    tick && typeof tick.boundary === 'number' && typeof tick.calls === 'number'
      ? { boundary: tick.boundary, calls: tick.calls }
      : null;
  return state;
}

export type Tier2LaneCounts = {
  ok: number;
  failed: number;
  skipped: number;
  estimates: number;
  calls: number;
  /** Paused 'over_cap' or 'failing' this tick. */
  paused: number;
  /** The share this tick could use (0 when Insights leaves nothing). */
  share: number;
};

export function emptyTier2Counts(): Tier2LaneCounts {
  return { ok: 0, failed: 0, skipped: 0, estimates: 0, calls: 0, paused: 0, share: 0 };
}

type Tier2LaneDeps = Readonly<{
  now: number;
  boundary: number;
  state: Tier2State;
  /** The last poke from a route or the hourly cron, or null. */
  pokedAt: number | null;
  capacity: InsightsCapacity;
  /** Planned Insights calls of each tick of a UTC day (`insightsDayPlan`), for the shares. */
  insightsPlan: ReadonlyArray<number>;
  dataset: string;
  minimal: boolean;
  /** Calls the tick may still make under its own cap. */
  tickRoom: () => number;
  /** Takes one scheduled unit (and counts it in the tick); false stops the lane. */
  take: () => Promise<boolean>;
  /** One Analytics Engine call. Throws `PlatformBusyError` after a token 429. */
  query: (sql: string) => Promise<Tier2Answer>;
  db: () => Db;
  stopped: () => boolean;
}>;

type Tier2LaneResult = Readonly<{
  counts: Tier2LaneCounts;
  /** A token 429 stopped the lane: seconds to wait. */
  blockedSeconds: number | null;
}>;

type DueRow = {
  id: string;
  project_id: string;
  owner_id: string;
  owner_suspended: string | null;
  state: string;
  tier: string | null;
  window_seconds: number | null;
  row_cap: number | null;
  next_run_at: string | null;
  paused_reason: string | null;
  approved_revision_id: string | null;
  approved_sql: string | null;
  current_revision_id: string | null;
  current_sql: string | null;
  current_tier: string | null;
  current_window: number | null;
  submitter_role: string | null;
};

type Job = { ownerId: string; row: DueRow } & (
  | { kind: 'estimate' }
  /** `slot`: the slot this run fills (its window ends here). */
  | { kind: 'scheduled'; tier: InsightTier; slot: number }
);

async function loadDue(db: DbOrTx, boundary: number): Promise<Array<DueRow>> {
  const result = await db.execute<DueRow>(sql`
    SELECT r.id, r.project_id, p.user_id AS owner_id, o.suspended_reason AS owner_suspended,
      r.state, r.tier, r.window_seconds, r.row_cap, r.next_run_at, r.paused_reason,
      r.approved_revision_id, ar.void_sql AS approved_sql,
      r.current_revision_id, cr.void_sql AS current_sql, cr.tier AS current_tier,
      cr.window_seconds AS current_window, s.role AS submitter_role
    FROM custom_reports r
    JOIN projects p ON p.id = r.project_id
    JOIN users o ON o.id = p.user_id
    LEFT JOIN custom_report_revisions ar ON ar.id = r.approved_revision_id
    LEFT JOIN custom_report_revisions cr ON cr.id = r.current_revision_id
    LEFT JOIN users s ON s.id = cr.submitted_by
    WHERE p.status = 'active' AND (
      (r.state = 'estimating' AND cr.id IS NOT NULL)
      OR (ar.id IS NOT NULL AND r.paused_reason IS NULL
          AND r.next_run_at <= ${new Date(boundary).toISOString()}))
    ORDER BY r.next_run_at NULLS FIRST, r.id
    LIMIT ${MAX_DUE_ROWS}`);
  return result.rows;
}

/** The next due time: the earliest planned run, or now while an estimate waits. */
async function nextDue(db: DbOrTx, now: number): Promise<number | null> {
  const result = await db.execute<{ next: string | null; estimating: boolean }>(sql`
    SELECT
      (SELECT min(r.next_run_at) FROM custom_reports r JOIN projects p ON p.id = r.project_id
        WHERE r.approved_revision_id IS NOT NULL AND r.paused_reason IS NULL
          AND p.status = 'active') AS next,
      EXISTS (SELECT 1 FROM custom_reports WHERE state = 'estimating') AS estimating`);
  const row = result.rows[0];
  const next = row?.next ? Date.parse(row.next) : null;
  if (row?.estimating) {
    return next === null ? now : Math.min(next, now);
  }
  return next;
}

export type RunRecord = Readonly<{
  kind: CustomReportRunKind;
  row: Readonly<{ id: string; project_id: string }>;
  revisionId: string;
  from: number;
  to: number;
  status: CustomReportRunStatus;
  error: string | null;
  snapshot: ReportSnapshot | null;
  bytes: number;
  elapsedMs: number | null;
  sensitive: boolean;
  estimated: boolean;
  now: number;
}>;

/** The `custom_report_runs` row of one run (preview, estimate, scheduled or skipped). */
export function runValues(record: RunRecord) {
  return {
    id: generateId('crr'),
    project_id: record.row.project_id,
    report_id: record.row.id,
    revision_id: record.revisionId,
    kind: record.kind,
    window_from: new Date(record.from).toISOString(),
    window_to: new Date(record.to).toISOString(),
    started_at: new Date(record.now).toISOString(),
    finished_at: new Date(record.now + (record.elapsedMs ?? 0)).toISOString(),
    status: record.status,
    error: record.error,
    rows: record.snapshot?.rows.length ?? 0,
    bytes: record.bytes,
    elapsed_ms: record.elapsedMs,
    sensitive: record.sensitive,
    estimated: record.estimated,
    result: record.snapshot,
  };
}

/** Inserts one run row. False when the report or revision is gone. */
async function insertRun(db: DbOrTx, record: RunRecord): Promise<boolean> {
  try {
    await db.insert(customReportRuns).values(runValues(record));
    return true;
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Writes a scheduled run and moves the report's schedule. `counted`: a failure of the
 * report's own query; 5 of those in a row pause it, and other failures keep the count.
 */
async function recordScheduled(
  db: Db,
  record: RunRecord,
  tier: InsightTier,
  slot: number,
  counted: boolean,
): Promise<'paused' | 'ok' | 'gone'> {
  return db.transaction(async (tx) => {
    if (!(await insertRun(tx, record))) {
      return 'gone';
    }
    const ok = record.status === 'ok' || record.status === 'truncated';
    const counts = !ok && counted;
    const failures = ok
      ? sql`0`
      : counts
        ? sql`consecutive_failures + 1`
        : sql`consecutive_failures`;
    // At least one period after this run, so an early first run adds no run to the day.
    const after = slot + tierPeriodMs(tier) - TICK_MS;
    const next = new Date(nextRunAt(record.row.id, tier, after)).toISOString();
    const result = await tx.execute<{ paused_reason: string | null }>(sql`
      UPDATE custom_reports SET
        next_run_at = ${next},
        consecutive_failures = ${failures},
        paused_reason = CASE WHEN ${counts} AND consecutive_failures + 1 >= ${MAX_CONSECUTIVE_FAILURES}
          THEN 'failing' ELSE paused_reason END,
        state = CASE WHEN ${counts} AND consecutive_failures + 1 >= ${MAX_CONSECUTIVE_FAILURES}
          AND state = 'active' THEN 'paused' ELSE state END,
        updated_at = now()
      WHERE id = ${record.row.id} AND approved_revision_id = ${record.revisionId}
        AND paused_reason IS NULL
      RETURNING paused_reason`);
    return result.rows[0]?.paused_reason === 'failing' ? 'paused' : 'ok';
  });
}

/** A missed slot: one 'skipped' row, and the schedule moves to the current slot. */
async function recordSkipped(
  db: Db,
  row: DueRow,
  revisionId: string,
  missed: number,
  current: number,
  now: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const window = (row.window_seconds ?? 3600) * 1000;
    await insertRun(tx, {
      kind: 'scheduled',
      row,
      revisionId,
      from: missed - window,
      to: missed,
      status: 'skipped',
      error: 'Skipped: the run missed its slot by more than one period.',
      snapshot: null,
      bytes: 0,
      elapsedMs: null,
      sensitive: false,
      estimated: false,
      now,
    });
    await tx.execute(sql`
      UPDATE custom_reports SET next_run_at = ${new Date(current).toISOString()}, updated_at = now()
      WHERE id = ${row.id} AND approved_revision_id = ${revisionId}`);
  });
}

/** Moves a suspended owner's report to its next slot without a run. */
async function postpone(db: Db, row: DueRow, tier: InsightTier, boundary: number): Promise<void> {
  await db.execute(sql`
    UPDATE custom_reports SET next_run_at = ${new Date(nextRunAt(row.id, tier, boundary)).toISOString()}
    WHERE id = ${row.id}`);
}

function failureMessage(answer: Exclude<Tier2Answer, { kind: 'ok' }>): string {
  switch (answer.kind) {
    case 'split':
      return 'The result is too large or the query used too much memory or time. Add a LIMIT or narrow the WHERE.';
    case 'queue':
      return 'Analytics Engine was busy. The next run tries again.';
    case 'slow':
      return 'The query did not finish within 25 seconds. Narrow the WHERE or shorten the window.';
    default:
      return `Analytics Engine could not run the query (${answer.reason}).`;
  }
}

/**
 * Whether a failed answer is the report's own doing: Analytics Engine refused the SQL
 * (400, 422), the answer was too large or used too much memory or time (its "timed out"
 * 429), or no whole answer came within the call's 25 s. A query that heavy fails the same
 * way on every run, so it must pause instead of taking a call and up to 25 s of the lane
 * each period. A 5xx, a full queue or a transport error is platform trouble.
 */
function ownFailure(answer: Exclude<Tier2Answer, { kind: 'ok' }>): boolean {
  switch (answer.kind) {
    case 'split':
    case 'slow':
      return true;
    case 'failed':
      return answer.status === 400 || answer.status === 422;
    default:
      return false;
  }
}

/** Failed estimate runs of a revision so far. */
async function failedEstimates(db: DbOrTx, revisionId: string): Promise<number> {
  const result = await db.execute<{ count: string }>(sql`
    SELECT count(*) AS count FROM custom_report_runs
    WHERE revision_id = ${revisionId} AND kind = 'estimate' AND status = 'failed'`);
  return Number(result.rows[0]?.count ?? 0);
}

/** Orders jobs one per owner per round, starting after the last served owner. */
function roundRobin<T extends { ownerId: string }>(
  jobs: ReadonlyArray<T>,
  cursor: string | null,
): Array<T> {
  const byOwner = new Map<string, Array<T>>();
  for (const job of jobs) {
    const list = byOwner.get(job.ownerId) ?? [];
    list.push(job);
    byOwner.set(job.ownerId, list);
  }
  const owners = [...byOwner.keys()].sort();
  const start = cursor === null ? 0 : owners.findIndex((owner) => owner > cursor);
  const ordered = start <= 0 ? owners : [...owners.slice(start), ...owners.slice(0, start)];
  const result: Array<T> = [];
  for (let round = 0; result.length < jobs.length; round++) {
    for (const owner of ordered) {
      const job = byOwner.get(owner)?.[round];
      if (job) {
        result.push(job);
      }
    }
  }
  return result;
}

function numberCell(data: ReadonlyArray<unknown>, key: string): number | null {
  const row = data[0];
  if (row === null || typeof row !== 'object') {
    return null;
  }
  const value = Number((row as Record<string, unknown>)[key]);
  return Number.isFinite(value) ? value : null;
}

/** Runs the Tier 2 lane for one tick. Mutates `deps.state`. */
export async function runTier2Lane(deps: Tier2LaneDeps): Promise<Tier2LaneResult> {
  const { state, now, boundary, capacity } = deps;
  const counts = emptyTier2Counts();
  // >=: a poke in the same millisecond as the last check still counts.
  const poked = deps.pokedAt !== null && deps.pokedAt >= state.checkedAt;
  const due = state.dueAt !== null && state.dueAt <= boundary;
  state.calls = state.calls.filter(([at]) => at > now - HOUR_MS);
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  if (state.day !== day) {
    state.day = day;
    state.dayCalls = 0;
  }
  if ((!poked && !due) || deps.stopped()) {
    return { counts, blockedSeconds: null };
  }
  const db = deps.db();
  state.checkedAt = now;
  const rows = await loadDue(db, boundary);

  // Plan the jobs: skip missed slots, drop suspended owners, then the owner caps.
  const jobs: Array<Job> = [];
  const capsByOwner = new Map<string, Tier2Caps | null>();
  const capsOf = async (ownerId: string) => {
    if (!capsByOwner.has(ownerId)) {
      capsByOwner.set(ownerId, (await readOwnerTier2Caps(db, ownerId))?.caps ?? null);
    }
    return capsByOwner.get(ownerId) ?? null;
  };
  let skippedRows = 0;
  const scheduledOwners = new Set<string>();
  for (const row of rows) {
    if (row.state === 'estimating' && row.current_revision_id && row.current_sql !== null) {
      jobs.push({ kind: 'estimate', ownerId: row.owner_id, row });
    }
    // A paused report can still be estimating a new revision; it never gets a scheduled run.
    const revisionId = row.approved_revision_id;
    if (
      row.paused_reason !== null ||
      !revisionId ||
      row.next_run_at === null ||
      !isInsightTier(row.tier)
    ) {
      continue;
    }
    const nextAt = Date.parse(row.next_run_at);
    if (nextAt > boundary) {
      continue;
    }
    const tier = row.tier;
    if (isAdminSuspended(row.owner_suspended)) {
      await postpone(db, row, tier, boundary);
      continue;
    }
    const period = tierPeriodMs(tier);
    let slot = nextAt;
    if (nextAt + period <= boundary) {
      const current = nextRunAt(row.id, tier, boundary) - period;
      if (skippedRows < MAX_SKIPPED_PER_TICK) {
        await recordSkipped(db, row, revisionId, nextAt, current, now);
        skippedRows++;
        counts.skipped++;
      }
      slot = current;
    }
    scheduledOwners.add(row.owner_id);
    jobs.push({ kind: 'scheduled', ownerId: row.owner_id, row, tier, slot });
  }
  const overCap = new Set<string>();
  for (const ownerId of scheduledOwners) {
    const caps = await capsOf(ownerId);
    if (caps) {
      for (const id of await enforceOwnerCaps(db, ownerId, caps)) {
        overCap.add(id);
      }
    }
  }
  counts.paused += overCap.size;

  // Room: the tick share, the window share, the daily cap and the tick's own cap.
  const tick = tickOfDay(boundary);
  counts.share = tier2TickShares(capacity, deps.insightsPlan)[tick];
  const plan = deps.insightsPlan;
  const windowShare = tier2Share(capacity, plan[(tick + DAY_TICKS - 1) % DAY_TICKS] + plan[tick]);
  const earlier = state.tick?.boundary === boundary ? state.tick.calls : 0;
  const roomNow = () =>
    Math.min(
      counts.share - earlier - counts.calls,
      windowShare - recentCalls(state.calls, now) - counts.calls,
      capacity.tier2PerDay - state.dayCalls - counts.calls,
      deps.tickRoom(),
    );

  let blockedSeconds: number | null = null;
  // Admission planned the runs on their own schedule, so they go first; an early first run
  // and an estimate take only what they leave.
  const runnable = jobs.filter((job) => job.kind === 'estimate' || !overCap.has(job.row.id));
  const rank = (job: Job) =>
    job.kind === 'estimate' ? 2 : onSchedule(job.row.id, job.tier, job.slot) ? 0 : 1;
  const ordered = [0, 1, 2].flatMap((group) =>
    roundRobin(
      runnable.filter((job) => rank(job) === group),
      state.cursor,
    ),
  );
  for (const job of ordered) {
    if (deps.stopped() || blockedSeconds !== null || roomNow() <= 0) {
      break;
    }
    const { row } = job;
    const isEstimate = job.kind === 'estimate';
    const to = isEstimate ? boundary : job.slot;
    const windowSeconds = (isEstimate ? row.current_window : row.window_seconds) ?? 3600;
    let compiled: CompileReportResult;
    try {
      compiled = compileFor({
        sql: (isEstimate ? row.current_sql : row.approved_sql) ?? '',
        projectId: row.project_id,
        dataset: deps.dataset,
        minimal: deps.minimal,
        windowSeconds,
        now: to,
        ...(isEstimate
          ? { shape: 'estimate' as const }
          : { maxRows: Math.min(row.row_cap ?? MAX_ROW_CAP, MAX_ROW_CAP) }),
      });
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError)) {
        throw error;
      }
      compiled = { ok: false, errors: [{ message: error.message, offset: 0 }] };
    }

    let answer: Tier2Answer | null = null;
    let elapsedMs: number | null = null;
    if (compiled.ok) {
      if (!(await deps.take())) {
        break;
      }
      counts.calls++;
      const started = Date.now();
      try {
        answer = await deps.query(compiled.sql);
      } catch (error) {
        if (error instanceof PlatformBusyError) {
          blockedSeconds = error.retryAfterSeconds;
          break;
        }
        // Any other error fails this run like an Analytics Engine error: the run is
        // recorded and the schedule and the round-robin move on.
        answer = { kind: 'failed', reason: String(error) };
      }
      elapsedMs = Math.max(0, Date.now() - started);
    }
    state.cursor = job.ownerId;

    // A compiled job always has an answer here: a stopped take or a 429 left the loop.
    const data = answer?.kind === 'ok' ? answer.data : null;
    const built = compiled.ok && data ? buildSnapshot(compiled.columns, data) : null;
    const error = !compiled.ok
      ? (compiled.errors[0]?.message ?? 'The report does not compile.')
      : answer && answer.kind !== 'ok'
        ? failureMessage(answer)
        : null;
    const revisionId = (isEstimate ? row.current_revision_id : row.approved_revision_id) ?? '';
    const run = {
      row,
      revisionId,
      from: to - windowSeconds * 1000,
      to,
      error,
      snapshot: built?.snapshot ?? null,
      bytes: built?.bytes ?? 0,
      elapsedMs,
      now,
    };

    if (job.kind === 'estimate') {
      counts.estimates++;
      const tier = isInsightTier(row.current_tier) ? row.current_tier : '1h';
      const preview = await lastPreview(db, revisionId);
      const estimate: EstimateRecord = {
        at: new Date(now).toISOString(),
        runsPerDay: TIER_RUNS_PER_DAY[tier],
        windowSeconds,
        storedRows: data ? numberCell(data, 'c1') : null,
        represented: data ? numberCell(data, 'c2') : null,
        elapsedMs,
        previewRows: preview?.rows ?? null,
        previewElapsedMs: preview?.elapsedMs ?? null,
        ...(error === null ? {} : { error }),
      };
      // Estimates stay 'ok' when truncated, and an uncompiled one writes no run.
      if (compiled.ok) {
        await insertRun(db, {
          ...run,
          kind: 'estimate',
          status: built ? 'ok' : 'failed',
          sensitive: false,
          estimated: built !== null,
        });
      }
      if (
        answer !== null &&
        answer.kind !== 'ok' &&
        !ownFailure(answer) &&
        (await failedEstimates(db, revisionId)) < MAX_ESTIMATE_TRIES
      ) {
        // Analytics Engine trouble says nothing about the report: it stays estimating and
        // the next tick tries again, so a hosted report still auto-approves.
        continue;
      }
      const ownerCaps = await capsOf(row.owner_id);
      await finishEstimate(db, {
        reportId: row.id,
        revisionId,
        estimate,
        unusable: !compiled.ok,
        now,
        decide: async (tx) => {
          if (estimate.error !== undefined || !ownerCaps) {
            return false;
          }
          if (!capacity.autoApprove && row.submitter_role !== 'admin') {
            return false;
          }
          const admission = await checkAdmission(tx, {
            reportId: row.id,
            ownerId: row.owner_id,
            tier,
            caps: ownerCaps,
            capacity,
            insightsPlan: deps.insightsPlan,
          });
          return admission.ok;
        },
      });
      continue;
    }

    const record: RunRecord = {
      ...run,
      kind: 'scheduled',
      status: built ? (built.truncated ? 'truncated' : 'ok') : 'failed',
      sensitive: compiled.ok && compiled.sensitive,
      estimated: compiled.ok && built !== null && compiled.aggregated,
    };
    const counted = !compiled.ok || (answer !== null && answer.kind !== 'ok' && ownFailure(answer));
    const outcome = await recordScheduled(db, record, job.tier, job.slot, counted);
    if (record.status === 'failed') {
      counts.failed++;
    } else {
      counts.ok++;
    }
    if (outcome === 'paused') {
      counts.paused++;
    }
  }

  if (counts.calls > 0) {
    state.calls.push([now, counts.calls]);
    state.dayCalls += counts.calls;
    state.tick = { boundary, calls: earlier + counts.calls };
  }
  state.dueAt = await nextDue(db, now);
  return { counts, blockedSeconds };
}

// ---------------------------------------------------------------------------
// Retention (hourly cron).
// ---------------------------------------------------------------------------

const PRUNE_BATCH = 500;
const PRUNE_ROUNDS = 20;
const RUN_AGE_MS = 91 * DAY_MS;
const FAILED_AGE_MS = 7 * DAY_MS;
const PREVIEW_AGE_MS = DAY_MS;
const KEEP_RUNS = 30;
const KEEP_PREVIEW_RESULTS = 3;
const MAX_REPORT_BYTES = 5 * 1024 * 1024;
const OWNER_EVENT_AGE_MS = 2 * HOUR_MS;
/** Minimal mode: one batch of stored sensitive results to clear. */
const CLEAR_SENSITIVE = sql`UPDATE custom_report_runs SET result = NULL WHERE id IN (
  SELECT id FROM custom_report_runs WHERE sensitive AND result IS NOT NULL
  LIMIT ${PRUNE_BATCH}) RETURNING id`;

/** Runs a batch statement up to 20 times; `more` when the last batch was still full. */
async function drain(db: DbOrTx, statement: SQL): Promise<{ count: number; more: boolean }> {
  let count = 0;
  for (let round = 0; round < PRUNE_ROUNDS; round++) {
    const rows = (await db.execute(statement)).rows.length;
    count += rows;
    if (rows < PRUNE_BATCH) {
      return { count, more: false };
    }
  }
  return { count, more: true };
}

/**
 * Minimal mode: clears stored sensitive results, up to 20 batches of 500.
 * `more` says a backlog is left; the Insights scheduler runs this every
 * alarm until it is gone, paused or not, since it needs no Analytics Engine call.
 */
export async function clearSensitiveCustomReportResults(
  db: DbOrTx,
): Promise<{ cleared: number; more: boolean }> {
  const { count, more } = await drain(db, CLEAR_SENSITIVE);
  return { cleared: count, more };
}

/**
 * Tier 2 retention, in batches of 500:
 * - any run whose window ended more than 91 days ago (the latest one too);
 * - failed and skipped runs, and estimates, after 7 days;
 * - previews after 24 hours; only the newest 3 per report keep a result;
 * - scheduled runs past the newest 30 or past 5 MiB per report;
 * - in minimal mode, the result of every sensitive run;
 * - quota events older than 2 hours.
 */
export async function pruneCustomReports(
  db: DbOrTx,
  now: number,
  minimal: boolean,
): Promise<{ deleted: number; cleared: number; more: boolean }> {
  const iso = (ms: number) => new Date(now - ms).toISOString();
  const statements = [
    sql`DELETE FROM custom_report_runs WHERE id IN (
      SELECT id FROM custom_report_runs WHERE window_to < ${iso(RUN_AGE_MS)} LIMIT ${PRUNE_BATCH}) RETURNING id`,
    sql`DELETE FROM custom_report_runs WHERE id IN (
      SELECT id FROM custom_report_runs
      WHERE (status IN ('failed', 'skipped') OR kind = 'estimate') AND started_at < ${iso(FAILED_AGE_MS)}
      LIMIT ${PRUNE_BATCH}) RETURNING id`,
    sql`DELETE FROM custom_report_runs WHERE id IN (
      SELECT id FROM custom_report_runs WHERE kind = 'preview' AND started_at < ${iso(PREVIEW_AGE_MS)}
      LIMIT ${PRUNE_BATCH}) RETURNING id`,
    sql`DELETE FROM custom_report_runs WHERE id IN (
      SELECT id FROM (
        SELECT id, row_number() OVER w AS position, sum(bytes) OVER w AS total
        FROM custom_report_runs WHERE kind IN ('scheduled', 'manual') AND status IN ('ok', 'truncated')
        WINDOW w AS (PARTITION BY report_id ORDER BY started_at DESC, id DESC)
      ) ranked
      WHERE position > ${KEEP_RUNS} OR (position > 1 AND total > ${MAX_REPORT_BYTES})
      LIMIT ${PRUNE_BATCH}) RETURNING id`,
    sql`DELETE FROM custom_report_owner_events WHERE id IN (
      SELECT id FROM custom_report_owner_events WHERE at < ${iso(OWNER_EVENT_AGE_MS)}
      LIMIT ${PRUNE_BATCH}) RETURNING id`,
  ];
  const clears = [
    sql`UPDATE custom_report_runs SET result = NULL WHERE id IN (
      SELECT id FROM (
        SELECT id, result IS NOT NULL AS stored,
          row_number() OVER (PARTITION BY report_id ORDER BY started_at DESC, id DESC) AS position
        FROM custom_report_runs WHERE kind = 'preview'
      ) ranked WHERE stored AND position > ${KEEP_PREVIEW_RESULTS} LIMIT ${PRUNE_BATCH}) RETURNING id`,
    ...(minimal ? [CLEAR_SENSITIVE] : []),
  ];
  let more = false;
  const total = async (list: ReadonlyArray<SQL>) => {
    let count = 0;
    for (const statement of list) {
      const batch = await drain(db, statement);
      count += batch.count;
      more ||= batch.more;
    }
    return count;
  };
  const deleted = await total(statements);
  const cleared = await total(clears);
  return { deleted, cleared, more };
}
