/**
 * The Tier 2 lane of the Insights scheduler (design doc 0101 "Phase 8 as
 * built"). It runs after the deploy boost and before catch-up:
 *
 *   poked or a run is due ─▶ one Postgres read of the due work
 *   ─▶ skip runs that missed their slot by more than one period (a 'skipped' row)
 *   ─▶ pause each owner's newest reports over the plan caps ('over_cap')
 *   ─▶ room = min(Tier 2 share − Tier 2 calls in the 310 s window,
 *                 platform runs left today, the tick's own cap)
 *   ─▶ jobs round-robin by owner: submit-time estimates and scheduled runs,
 *      1 `scheduled` unit each, through the same Analytics Engine path
 *   ─▶ one Postgres write per job; then the next due time
 *
 * The share is `min(tier2Per5Min, window − Insights peak − boost − 10)`, so
 * Tier 2 never takes Insights' share. A quiet tick (not poked, nothing due)
 * opens no Postgres connection.
 */
import { sql } from 'drizzle-orm';
import { PlatformBusyError } from '../../cloudflare-read-budget.ts';
import type { Db, DbOrTx } from '../../db.ts';
import { generateId } from '../../id.ts';
import { hasSqlState, isForeignKeyViolation } from '../../pg-errors.ts';
import { customReportRuns } from '../../schema.ts';
import type { CustomReportRunKind, CustomReportRunStatus } from '../../schema.ts';
import { isAdminSuspended } from '../../suspension.ts';
import type { InsightTier, InsightsCapacity } from '../insights/capacity.ts';
import { DAY_MS, recentCalls } from '../insights/plan.ts';
import type { CompileReportResult } from '../report-sql/index.ts';
import {
  MAX_ROW_CAP,
  TIER_RUNS_PER_DAY,
  isInsightTier,
  readOwnerTier2Caps,
  tier2Share,
} from './caps.ts';
import type { Tier2Caps } from './caps.ts';
import { buildSnapshot, nextRunAt, tierPeriodMs } from './result.ts';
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
/** Run rows written per tick at most (skipped rows included). */
const MAX_SKIPPED_PER_TICK = 500;

/** One Analytics Engine answer, as the scheduler's query function returns it. */
export type Tier2Answer =
  | { kind: 'ok'; data: ReadonlyArray<unknown> }
  | { kind: 'split'; reason: string }
  | { kind: 'queue' }
  | { kind: 'failed'; reason: string };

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
};

export function emptyTier2State(): Tier2State {
  return { dueAt: null, checkedAt: 0, cursor: null, day: 0, dayCalls: 0, calls: [] };
}

export function normalizeTier2State(stored: unknown): Tier2State {
  const state = { ...emptyTier2State(), ...(stored && typeof stored === 'object' ? stored : {}) };
  state.calls = Array.isArray(state.calls) ? state.calls : [];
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

export type Tier2LaneDeps = Readonly<{
  now: number;
  boundary: number;
  state: Tier2State;
  /** The last poke from a route or the hourly cron, or null. */
  pokedAt: number | null;
  capacity: InsightsCapacity;
  /** The planned Insights peak of the current hour (after the degrade ladder). */
  plannedPeak: number;
  /** The planned Insights peak of an ordinary hour, for admission. */
  ordinaryPeak: number;
  dataset: string;
  minimal: boolean;
  selfHosted: boolean;
  /** Calls the tick may still make under its own cap. */
  tickRoom: () => number;
  /** Takes one scheduled unit (and counts it in the tick); false stops the lane. */
  take: () => Promise<boolean>;
  /** One Analytics Engine call. Throws `PlatformBusyError` after a token 429. */
  query: (sql: string) => Promise<Tier2Answer>;
  db: () => Db;
  stopped: () => boolean;
}>;

export type Tier2LaneResult = Readonly<{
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

type Job =
  | {
      kind: 'estimate';
      ownerId: string;
      row: DueRow;
    }
  | {
      kind: 'scheduled';
      ownerId: string;
      row: DueRow;
      tier: InsightTier;
      /** The slot this run fills (its window ends here). */
      slot: number;
    };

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

type RunRecord = Readonly<{
  kind: CustomReportRunKind;
  row: DueRow;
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

/** Inserts one run row. False when the report or revision is gone. */
async function insertRun(db: DbOrTx, record: RunRecord): Promise<boolean> {
  try {
    await db.insert(customReportRuns).values({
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
    });
    return true;
  } catch (error) {
    if (isForeignKeyViolation(error) || hasSqlState(error, '23503')) {
      return false;
    }
    throw error;
  }
}

/** Writes a scheduled run and moves the report's schedule; 5 failures in a row pause it. */
async function recordScheduled(
  db: Db,
  record: RunRecord,
  tier: InsightTier,
  slot: number,
): Promise<'paused' | 'ok' | 'gone'> {
  return db.transaction(async (tx) => {
    if (!(await insertRun(tx, record))) {
      return 'gone';
    }
    const ok = record.status === 'ok' || record.status === 'truncated';
    const next = new Date(nextRunAt(record.row.id, tier, slot)).toISOString();
    const result = await tx.execute<{ paused_reason: string | null }>(sql`
      UPDATE custom_reports SET
        next_run_at = ${next},
        consecutive_failures = ${ok ? sql`0` : sql`consecutive_failures + 1`},
        paused_reason = CASE WHEN ${!ok} AND consecutive_failures + 1 >= ${MAX_CONSECUTIVE_FAILURES}
          THEN 'failing' ELSE paused_reason END,
        state = CASE WHEN ${!ok} AND consecutive_failures + 1 >= ${MAX_CONSECUTIVE_FAILURES}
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
  tier: InsightTier,
  missed: number,
  current: number,
  now: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const revisionId = row.approved_revision_id;
    if (!revisionId) {
      return;
    }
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
    default:
      return `Analytics Engine could not run the query (${answer.reason}).`;
  }
}

/** Orders jobs one per owner per round, starting after the last served owner. */
export function roundRobin<T extends { ownerId: string }>(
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

function compileSafely(run: () => CompileReportResult): CompileReportResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) {
      return { ok: false, errors: [{ message: error.message, offset: 0 }] };
    }
    throw error;
  }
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
  state.calls = state.calls.filter(([at]) => at > now - DAY_MS / 24);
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
      capsByOwner.set(
        ownerId,
        (await readOwnerTier2Caps(db, ownerId, deps.selfHosted))?.caps ?? null,
      );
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
    if (
      row.paused_reason !== null ||
      !row.approved_revision_id ||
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
        await recordSkipped(db, row, tier, nextAt, current, now);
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

  // Room: the dynamic share, the daily cap and the tick's own cap.
  counts.share = tier2Share(capacity, deps.plannedPeak);
  const roomNow = () =>
    Math.min(
      counts.share - recentCalls(state.calls, now) - counts.calls,
      capacity.tier2PerDay - state.dayCalls - counts.calls,
      deps.tickRoom(),
    );

  let blockedSeconds: number | null = null;
  const ordered = roundRobin(
    jobs.filter((job) => job.kind === 'estimate' || !overCap.has(job.row.id)),
    state.cursor,
  );
  for (const job of ordered) {
    if (deps.stopped() || blockedSeconds !== null || roomNow() <= 0) {
      break;
    }
    const { row } = job;
    const compiled =
      job.kind === 'estimate'
        ? compileSafely(() =>
            compileFor({
              sql: row.current_sql ?? '',
              projectId: row.project_id,
              dataset: deps.dataset,
              minimal: deps.minimal,
              windowSeconds: row.current_window ?? 3600,
              now: boundary,
              shape: 'estimate',
            }),
          )
        : compileSafely(() =>
            compileFor({
              sql: row.approved_sql ?? '',
              projectId: row.project_id,
              dataset: deps.dataset,
              minimal: deps.minimal,
              windowSeconds: row.window_seconds ?? 3600,
              now: job.slot,
              maxRows: Math.min(row.row_cap ?? MAX_ROW_CAP, MAX_ROW_CAP),
            }),
          );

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
        throw error;
      }
      elapsedMs = Math.max(0, Date.now() - started);
    }
    state.cursor = job.ownerId;

    if (job.kind === 'estimate') {
      counts.estimates++;
      const revisionId = row.current_revision_id ?? '';
      const windowSeconds = row.current_window ?? 3600;
      const tier = isInsightTier(row.current_tier) ? row.current_tier : '1h';
      const preview = await lastPreview(db, revisionId);
      const base = {
        at: new Date(now).toISOString(),
        runsPerDay: TIER_RUNS_PER_DAY[tier],
        windowSeconds,
        elapsedMs,
        previewRows: preview?.rows ?? null,
        previewElapsedMs: preview?.elapsedMs ?? null,
      };
      let estimate: EstimateRecord;
      if (!compiled.ok) {
        estimate = {
          ...base,
          storedRows: null,
          represented: null,
          error: compiled.errors[0]?.message ?? 'The report does not compile.',
        };
      } else if (answer?.kind === 'ok') {
        estimate = {
          ...base,
          storedRows: numberCell(answer.data, 'c1'),
          represented: numberCell(answer.data, 'c2'),
        };
        const snapshot = buildSnapshot(compiled.columns, answer.data);
        await insertRun(db, {
          kind: 'estimate',
          row,
          revisionId,
          from: boundary - windowSeconds * 1000,
          to: boundary,
          status: 'ok',
          error: null,
          snapshot: snapshot.snapshot,
          bytes: snapshot.bytes,
          elapsedMs,
          sensitive: false,
          estimated: true,
          now,
        });
      } else {
        const message = answer ? failureMessage(answer) : 'The estimate did not run.';
        estimate = { ...base, storedRows: null, represented: null, error: message };
        await insertRun(db, {
          kind: 'estimate',
          row,
          revisionId,
          from: boundary - windowSeconds * 1000,
          to: boundary,
          status: 'failed',
          error: message,
          snapshot: null,
          bytes: 0,
          elapsedMs,
          sensitive: false,
          estimated: false,
          now,
        });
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
            insightsPeak: deps.ordinaryPeak,
          });
          return admission.ok;
        },
      });
      continue;
    }

    // A scheduled run.
    const revisionId = row.approved_revision_id ?? '';
    const windowMs = (row.window_seconds ?? 3600) * 1000;
    let record: RunRecord;
    if (!compiled.ok) {
      record = {
        kind: 'scheduled',
        row,
        revisionId,
        from: job.slot - windowMs,
        to: job.slot,
        status: 'failed',
        error: compiled.errors[0]?.message ?? 'The report does not compile.',
        snapshot: null,
        bytes: 0,
        elapsedMs: null,
        sensitive: false,
        estimated: false,
        now,
      };
    } else if (answer?.kind === 'ok') {
      const snapshot = buildSnapshot(compiled.columns, answer.data);
      record = {
        kind: 'scheduled',
        row,
        revisionId,
        from: job.slot - windowMs,
        to: job.slot,
        status: snapshot.truncated ? 'truncated' : 'ok',
        error: null,
        snapshot: snapshot.snapshot,
        bytes: snapshot.bytes,
        elapsedMs,
        sensitive: compiled.sensitive,
        estimated: compiled.aggregated,
        now,
      };
    } else {
      record = {
        kind: 'scheduled',
        row,
        revisionId,
        from: job.slot - windowMs,
        to: job.slot,
        status: 'failed',
        error: answer ? failureMessage(answer) : 'The run did not start.',
        snapshot: null,
        bytes: 0,
        elapsedMs,
        sensitive: compiled.sensitive,
        estimated: false,
        now,
      };
    }
    const outcome = await recordScheduled(db, record, job.tier, job.slot);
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
const OWNER_EVENT_AGE_MS = 2 * 60 * 60 * 1000;
/** Minimal mode: one batch of stored sensitive results to clear. */
const CLEAR_SENSITIVE = sql`UPDATE custom_report_runs SET result = NULL WHERE id IN (
  SELECT id FROM custom_report_runs WHERE sensitive AND result IS NOT NULL
  LIMIT ${PRUNE_BATCH}) RETURNING id`;

/**
 * Minimal mode: clears stored sensitive results, up to 20 batches of 500.
 * `more` says a backlog is left; the Insights scheduler runs this every
 * alarm until it is gone, paused or not, since it needs no Analytics Engine call.
 */
export async function clearSensitiveCustomReportResults(
  db: DbOrTx,
): Promise<{ cleared: number; more: boolean }> {
  let cleared = 0;
  for (let round = 0; round < PRUNE_ROUNDS; round++) {
    const count = (await db.execute(CLEAR_SENSITIVE)).rows.length;
    cleared += count;
    if (count < PRUNE_BATCH) {
      return { cleared, more: false };
    }
  }
  return { cleared, more: true };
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
  let deleted = 0;
  let cleared = 0;
  let more = false;
  for (const [list, add] of [
    [statements, (count: number) => (deleted += count)],
    [clears, (count: number) => (cleared += count)],
  ] as const) {
    for (const statement of list) {
      let rounds = 0;
      for (;;) {
        const result = await db.execute(statement);
        const count = result.rows.length;
        add(count);
        if (count < PRUNE_BATCH) {
          break;
        }
        if (++rounds >= PRUNE_ROUNDS) {
          more = true;
          break;
        }
      }
    }
  }
  return { deleted, cleared, more };
}
