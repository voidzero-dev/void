/**
 * Scan and monthly budgets (spec §16): cap rules, month math and spend meter writes.
 *
 *   scan start (scheduler, M9) ─► reserveSecurityScanBudget   spent + reserved + reserve ≤ cap
 *   each model call (proxy)    ─► holdSecurityModelCall        scan spent + estimate ≤ reserve
 *                                                           month spent + worst case ≤ cap
 *                               ─► settleSecurityModelCall      spent += actual cost − hold
 *   scan end (ingest/reaper)   ─► releaseSecurityScanReserve   reserved −= reserve (its own month)
 *
 * Each hold must fit when its row is updated. Actual cost can exceed the hold.
 * Meters use whole nano-dollars. Monthly caps use whole cents.
 */
import { securityScanReserveUsd } from '@void/platform/security-models';
import type { SecurityModelId } from '@void/platform/security-models';
import type {
  SecurityPlanCap,
  SecurityPolicyBudgets,
  SecurityPolicyLimits,
} from '@void/platform/security-policy';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Db, DbOrTx } from '../db.ts';
import { SecurityApiError } from './errors.ts';
import { securitySpendMonth } from './policy.ts';
import { securityPlatformSpend, securityProjectSpend, securityScans } from './schema.ts';

export { securitySpendMonth };

export const NANO_USD_PER_CENT = 10_000_000;
export const NANO_USD_PER_USD = 1_000_000_000;

/** Alert thresholds, in percent of a cap (spec §16.3). */
export const SECURITY_BUDGET_THRESHOLDS = [80, 100] as const;
export type SecurityBudgetThreshold = (typeof SECURITY_BUDGET_THRESHOLDS)[number];

export function securityUsdToCents(usd: number): number {
  return Math.round(usd * 100);
}

export function securityCentsToNano(cents: number): number {
  return cents * NANO_USD_PER_CENT;
}

/** `$1,234.50`. Copy never shows more than cents. */
export function formatSecurityUsd(nanoUsd: number): string {
  const cents = Math.max(0, Math.round(nanoUsd / NANO_USD_PER_CENT));
  const dollars = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, '0');
  return `$${dollars.toLocaleString('en-US')}.${rest}`;
}

/** A CLI `--usd` value: `150`, or `150.5` with cents. */
export function securityUsdArgument(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

// --- Who sets what (spec §16.2) ---

/** The cap columns of `project_security_settings` and the owner's plan cap (M27). */
export type SecurityProjectCapSettings = Readonly<{
  monthlyCapCents: number | null;
  capCeilingCents: number | null;
  planCap: SecurityPlanCap;
}>;

/** Where `ceiling(p)` comes from: this project's limit, its plan's cap, the policy default. */
export type SecurityCeilingSource = 'project' | 'plan' | 'default';

/**
 * `ceiling(p)` and its source: the admin's limit for this project, else the plan cap
 * (`none` = no ceiling; applies with project caps off too), else the default while on.
 */
export function securityProjectCeiling(
  settings: SecurityProjectCapSettings,
  budgets: SecurityPolicyBudgets,
): Readonly<{ cents: number; source: SecurityCeilingSource }> | null {
  if (settings.capCeilingCents !== null) {
    return { cents: settings.capCeilingCents, source: 'project' };
  }
  if (settings.planCap === 'none') {
    return null;
  }
  if (settings.planCap !== 'inherit') {
    return { cents: settings.planCap, source: 'plan' };
  }
  return budgets.projectCapsOn
    ? { cents: securityUsdToCents(budgets.projectDefaultMonthlyUsd), source: 'default' }
    : null;
}

/** `ceiling(p)` in cents; `null` = none (see `securityProjectCeiling`). */
export function securityProjectCeilingCents(
  settings: SecurityProjectCapSettings,
  budgets: SecurityPolicyBudgets,
): number | null {
  return securityProjectCeiling(settings, budgets)?.cents ?? null;
}

/** `effective(p)`: the lower of the ceiling and the project's own cap, ignoring a missing one. */
export function securityEffectiveProjectCapCents(
  settings: SecurityProjectCapSettings,
  budgets: SecurityPolicyBudgets,
): number | null {
  const ceiling = securityProjectCeilingCents(settings, budgets);
  const own = settings.monthlyCapCents;
  if (ceiling === null) {
    return own;
  }
  return own === null ? ceiling : Math.min(ceiling, own);
}

export function securityPlatformCapCents(budgets: SecurityPolicyBudgets): number | null {
  return budgets.platformCapOn ? securityUsdToCents(budgets.platformMonthlyUsd) : null;
}

/** Both caps that apply to one project's scans, in nano-dollars; `null` = no cap. */
export type SecuritySpendCaps = Readonly<{
  projectNano: number | null;
  platformNano: number | null;
}>;

export function securitySpendCaps(
  settings: SecurityProjectCapSettings,
  budgets: SecurityPolicyBudgets,
): SecuritySpendCaps {
  const project = securityEffectiveProjectCapCents(settings, budgets);
  const platform = securityPlatformCapCents(budgets);
  return {
    projectNano: project === null ? null : securityCentsToNano(project),
    platformNano: platform === null ? null : securityCentsToNano(platform),
  };
}

/**
 * A project admin may set their own cap from $0 up to the ceiling, or any amount
 * when there is none (edge #49). `null` (clear) is always allowed.
 */
export function assertSecurityProjectCapAllowed(
  requestedCents: number | null,
  ceiling: Readonly<{ cents: number; source: SecurityCeilingSource }> | null,
  project: Readonly<{ id: string; slug: string }>,
): void {
  if (requestedCents === null || ceiling === null || requestedCents <= ceiling.cents) {
    return;
  }
  const ceilingCents = ceiling.cents;
  const limiter =
    ceiling.source === 'plan'
      ? "This project's plan limits it"
      : ceiling.source === 'project'
        ? 'The platform limits this project'
        : 'The platform limits each project';
  // The operator route takes the project id, not the slug.
  throw SecurityApiError.of(
    'budgetAbovePlatformLimit',
    `${limiter} to ${formatSecurityUsd(securityCentsToNano(ceilingCents))} / month. Ask your platform admin to raise it for ${project.slug}: void platform security budget --project ${project.id} --usd ${securityUsdArgument(requestedCents)}`,
    { ceilingUsd: ceilingCents / 100 },
  );
}

// --- Month math (UTC calendar month) ---

/** First day of the month after `month` (`YYYY-MM-01`). */
export function securityNextSpendMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7));
  return index === 12 ? `${year + 1}-01-01` : `${year}-${String(index + 1).padStart(2, '0')}-01`;
}

const MONTH_NAMES = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** `Dec 1`: when the budget of the month that holds `now` resets. */
export function securityBudgetResetLabel(now: number): string {
  const next = securityNextSpendMonth(securitySpendMonth(now));
  return `${MONTH_NAMES[Number(next.slice(5, 7)) - 1]} 1`;
}

/** The thresholds `spentNano` has reached on a cap; empty with no cap or a $0 cap. */
export function securityBudgetThresholds(
  spentNano: number,
  capNano: number | null,
): ReadonlyArray<SecurityBudgetThreshold> {
  if (capNano === null || capNano <= 0) {
    return [];
  }
  return SECURITY_BUDGET_THRESHOLDS.filter((percent) => spentNano * 100 >= capNano * percent);
}

/** The scan's spend limit (spec §16.1). */
export function securityScanReserveNano(
  model: SecurityModelId,
  limits: SecurityPolicyLimits,
): number | null {
  const usd = securityScanReserveUsd(model, limits);
  return usd === null ? null : Math.round(usd * NANO_USD_PER_USD);
}

// --- Spend meter writes ---

function within(total: SQL, capNano: number | null): SQL | undefined {
  return capNano === null ? undefined : sql`${total} <= ${capNano}`;
}

async function ensureSpendRows(tx: DbOrTx, projectId: string, month: string): Promise<void> {
  await tx
    .insert(securityProjectSpend)
    .values({ project_id: projectId, month })
    .onConflictDoNothing();
  await tx.insert(securityPlatformSpend).values({ month }).onConflictDoNothing();
}

type SpendTable = typeof securityProjectSpend | typeof securityPlatformSpend;
type SpendColumn = 'spent_nano_usd' | 'reserved_nano_usd';

function spendSet(table: SpendTable, column: SpendColumn, delta: number, floor: boolean) {
  const value = floor
    ? sql`GREATEST(0, ${table[column]} + ${delta})`
    : sql`${table[column]} + ${delta}`;
  const set =
    column === 'spent_nano_usd' ? { spent_nano_usd: value } : { reserved_nano_usd: value };
  return { ...set, updated_at: sql`now()` };
}

/**
 * Adds `delta` to one column of the project's, then the platform's, spend row of `month`.
 * With `caps`, a row whose spend (plus reserve, for a reserve) would pass its cap is not
 * written and `CapRefused` is thrown. Returns the rows' spend after the change.
 */
async function changeSpend(
  tx: DbOrTx,
  projectId: string,
  month: string,
  column: SpendColumn,
  delta: number,
  options: Readonly<{ floor?: boolean; caps?: SecuritySpendCaps; countScan?: boolean }> = {},
): Promise<Readonly<{ project?: number; platform?: number }>> {
  const { caps, floor = false } = options;
  const capped = (table: SpendTable, capNano: number | null | undefined) =>
    caps === undefined
      ? undefined
      : within(
          column === 'spent_nano_usd'
            ? sql`${table.spent_nano_usd} + ${delta}`
            : sql`${table.spent_nano_usd} + ${table.reserved_nano_usd} + ${delta}`,
          capNano ?? null,
        );
  const projectRow = securityProjectSpend;
  const scans =
    options.countScan === undefined
      ? {}
      : { scans: sql`${projectRow.scans} + ${options.countScan ? 1 : 0}` };
  const [project] = await tx
    .update(projectRow)
    .set({ ...spendSet(projectRow, column, delta, floor), ...scans })
    .where(
      and(
        eq(projectRow.project_id, projectId),
        eq(projectRow.month, month),
        capped(projectRow, caps?.projectNano),
      ),
    )
    .returning({ spent: projectRow.spent_nano_usd });
  if (caps && !project) {
    throw new CapRefused('project');
  }
  const [platform] = await tx
    .update(securityPlatformSpend)
    .set(spendSet(securityPlatformSpend, column, delta, floor))
    .where(
      and(
        eq(securityPlatformSpend.month, month),
        capped(securityPlatformSpend, caps?.platformNano),
      ),
    )
    .returning({ spent: securityPlatformSpend.spent_nano_usd });
  if (caps && !platform) {
    throw new CapRefused('platform');
  }
  return { project: project?.spent, platform: platform?.spent };
}

type SecurityCapName = 'project' | 'platform';

type SecurityBudgetRefusal = Readonly<{
  ok: false;
  cap: SecurityCapName;
  capNano: number;
  /** Metered spend of the month on that cap, for the copy. */
  spentNano: number;
}>;

class CapRefused extends Error {
  constructor(readonly cap: SecurityCapName) {
    super(`security ${cap} cap refused`);
  }
}

async function refusal(
  db: DbOrTx,
  cap: SecurityCapName,
  projectId: string,
  month: string,
  caps: SecuritySpendCaps,
): Promise<SecurityBudgetRefusal> {
  const rows =
    cap === 'project'
      ? await db
          .select({ spent: securityProjectSpend.spent_nano_usd })
          .from(securityProjectSpend)
          .where(
            and(
              eq(securityProjectSpend.project_id, projectId),
              eq(securityProjectSpend.month, month),
            ),
          )
          .limit(1)
      : await db
          .select({ spent: securityPlatformSpend.spent_nano_usd })
          .from(securityPlatformSpend)
          .where(eq(securityPlatformSpend.month, month))
          .limit(1);
  return {
    ok: false,
    cap,
    capNano: (cap === 'project' ? caps.projectNano : caps.platformNano) ?? 0,
    spentNano: rows[0]?.spent ?? 0,
  };
}

export type SecurityReserveResult =
  | Readonly<{ ok: true; month: string; reserveNano: number }>
  | SecurityBudgetRefusal
  /** The scan is no longer running at this attempt (canceled, reaped): nothing was written. */
  | Readonly<{ ok: false; gone: true }>;

class ScanGone extends Error {}

/**
 * Scan start reserves the scan's spend limit on both month rows if `spent + reserved + reserve ≤ cap`
 * (a refusal writes nothing). Fenced: a cancel after the claim reserves nothing (`gone`),
 * and a scan already holding a reserve throws, so a retry never reserves twice.
 * `started_at` is the month the reserve is released from.
 */
export async function reserveSecurityScanBudget(
  db: Db,
  input: Readonly<{
    scanId: string;
    /** The attempt the claim set. */
    attempt: number;
    projectId: string;
    reserveNano: number;
    caps: SecuritySpendCaps;
    now?: number;
  }>,
): Promise<SecurityReserveResult> {
  const now = input.now ?? Date.now();
  const month = securitySpendMonth(now);
  const reserve = input.reserveNano;
  try {
    await db.transaction(async (tx) => {
      // Scan row first, then project, then platform: the order every meter write uses.
      const [scan] = await tx
        .update(securityScans)
        .set({ reserved_nano_usd: reserve, started_at: new Date(now).toISOString() })
        .where(
          and(
            eq(securityScans.id, input.scanId),
            eq(securityScans.status, 'running'),
            eq(securityScans.attempt, input.attempt),
            eq(securityScans.reserved_nano_usd, 0),
          ),
        )
        .returning({ id: securityScans.id });
      if (!scan) {
        const [row] = await tx
          .select({ status: securityScans.status, attempt: securityScans.attempt })
          .from(securityScans)
          .where(eq(securityScans.id, input.scanId))
          .limit(1);
        if (row?.status === 'running' && row.attempt === input.attempt) {
          throw new Error(`Security scan ${input.scanId} already holds a reserve.`);
        }
        throw new ScanGone();
      }
      await ensureSpendRows(tx, input.projectId, month);
      // The month's `scans` count goes up on the first attempt only.
      const countScan = input.attempt <= 1;
      await changeSpend(tx, input.projectId, month, 'reserved_nano_usd', reserve, {
        caps: input.caps,
        countScan,
      });
    });
  } catch (error) {
    if (error instanceof CapRefused) {
      return refusal(db, error.cap, input.projectId, month, input.caps);
    }
    if (error instanceof ScanGone) {
      return { ok: false, gone: true };
    }
    throw error;
  }
  return { ok: true, month, reserveNano: reserve };
}

/** Scan end: the reserve goes back to the month of `started_at` (edge #52); safe twice. */
export async function releaseSecurityScanReserve(db: Db, scanId: string): Promise<number> {
  return db.transaction((tx) => releaseSecurityScanReserveIn(tx, scanId));
}

/** `releaseSecurityScanReserve` in the caller's transaction, so it commits with the row's end. */
export async function releaseSecurityScanReserveIn(tx: DbOrTx, scanId: string): Promise<number> {
  const [scan] = await tx
    .select({
      projectId: securityScans.project_id,
      reserved: securityScans.reserved_nano_usd,
      startedAt: securityScans.started_at,
    })
    .from(securityScans)
    .where(eq(securityScans.id, scanId))
    .for('update')
    .limit(1);
  if (!scan || scan.reserved <= 0) {
    return 0;
  }
  const month = securitySpendMonth(scan.startedAt ? Date.parse(scan.startedAt) : Date.now());
  const reserved = scan.reserved;
  await changeSpend(tx, scan.projectId, month, 'reserved_nano_usd', -reserved, { floor: true });
  await tx.update(securityScans).set({ reserved_nano_usd: 0 }).where(eq(securityScans.id, scanId));
  return reserved;
}

/** Why a model call was refused before it was sent. */
export type SecurityCallRefusal =
  | Readonly<{ ok: false; reason: 'fence' }>
  | Readonly<{ ok: false; reason: 'scan_calls' }>
  | Readonly<{ ok: false; reason: 'tokens' }>
  | Readonly<{ ok: false; reason: 'spend' }>
  | (SecurityBudgetRefusal & Readonly<{ reason: 'budget' }>);

export type SecurityCallHold = Readonly<{
  ok: true;
  month: string;
  holdNano: number;
  /** Count of this call in the scan. */
  modelCalls: number;
}>;

/**
 * Hold the estimate on the scan and the worst case on both month rows when all three
 * fit their respective limits. The holds commit together.
 */
export async function holdSecurityModelCall(
  db: Db,
  input: Readonly<{
    scanId: string;
    attempt: number;
    projectId: string;
    worstNano: number;
    estimateNano: number;
    maxCalls: number;
    maxInputTokens: number;
    maxOutputTokens: number;
    caps: SecuritySpendCaps;
    now?: number;
  }>,
): Promise<SecurityCallHold | SecurityCallRefusal> {
  const now = input.now ?? Date.now();
  const month = securitySpendMonth(now);
  const worst = input.worstNano;
  try {
    return await db.transaction(async (tx) => {
      const [scan] = await tx
        .update(securityScans)
        .set({
          model_calls: sql`${securityScans.model_calls} + 1`,
          metered_nano_usd: sql`${securityScans.metered_nano_usd} + ${input.estimateNano}`,
        })
        .where(
          and(
            eq(securityScans.id, input.scanId),
            eq(securityScans.attempt, input.attempt),
            eq(securityScans.status, 'running'),
            gt(securityScans.lease_until, new Date(now).toISOString()),
            lt(securityScans.model_calls, input.maxCalls),
            lt(securityScans.tokens_in, input.maxInputTokens),
            lt(securityScans.tokens_out, input.maxOutputTokens),
            gt(securityScans.reserved_nano_usd, 0),
            sql`${securityScans.metered_nano_usd} + ${input.estimateNano} <= ${securityScans.reserved_nano_usd}`,
          ),
        )
        .returning({ modelCalls: securityScans.model_calls });
      if (!scan) {
        throw new CallRefused(await callRefusalReason(tx, input, now));
      }
      await ensureSpendRows(tx, input.projectId, month);
      await changeSpend(tx, input.projectId, month, 'spent_nano_usd', worst, { caps: input.caps });
      return { ok: true, month, holdNano: worst, modelCalls: scan.modelCalls } as const;
    });
  } catch (error) {
    if (error instanceof CallRefused) {
      return { ok: false, reason: error.reason };
    }
    if (error instanceof CapRefused) {
      return {
        ...(await refusal(db, error.cap, input.projectId, month, input.caps)),
        reason: 'budget',
      };
    }
    throw error;
  }
}

class CallRefused extends Error {
  constructor(readonly reason: 'fence' | 'scan_calls' | 'tokens' | 'spend') {
    super(`security model call refused: ${reason}`);
  }
}

async function callRefusalReason(
  tx: DbOrTx,
  input: Readonly<{
    scanId: string;
    attempt: number;
    maxCalls: number;
    maxInputTokens: number;
    maxOutputTokens: number;
  }>,
  now: number,
): Promise<CallRefused['reason']> {
  const [row] = await tx
    .select({
      attempt: securityScans.attempt,
      status: securityScans.status,
      leaseUntil: securityScans.lease_until,
      modelCalls: securityScans.model_calls,
      tokensIn: securityScans.tokens_in,
      tokensOut: securityScans.tokens_out,
    })
    .from(securityScans)
    .where(eq(securityScans.id, input.scanId))
    .limit(1);
  if (
    !row ||
    row.attempt !== input.attempt ||
    row.status !== 'running' ||
    !row.leaseUntil ||
    Date.parse(row.leaseUntil) <= now
  ) {
    return 'fence';
  }
  if (row.modelCalls >= input.maxCalls) {
    return 'scan_calls';
  }
  return row.tokensIn >= input.maxInputTokens || row.tokensOut >= input.maxOutputTokens
    ? 'tokens'
    : 'spend';
}

export type SecurityCallSettlement = Readonly<{
  projectSpentNano: number;
  platformSpentNano: number;
  /** The scan row after this call (the model proxy's wrap-up check); `null` when it is gone. */
  scan?: Readonly<{
    meteredNano: number;
    reservedNano: number;
    tokensIn: number;
    tokensOut: number;
  }> | null;
}>;

/**
 * Add the tokens and replace each hold when the actual cost is known, also for stale attempts.
 */
export async function settleSecurityModelCall(
  db: Db,
  input: Readonly<{
    scanId: string;
    projectId: string;
    month: string;
    holdNano: number;
    estimateNano: number;
    actualNano: number | null;
    inputTokens: number;
    outputTokens: number;
  }>,
): Promise<SecurityCallSettlement> {
  const scanDelta = (input.actualNano ?? input.estimateNano) - input.estimateNano;
  const monthDelta = (input.actualNano ?? input.holdNano) - input.holdNano;
  return db.transaction(async (tx) => {
    const [scan] = await tx
      .update(securityScans)
      .set({
        tokens_in: sql`${securityScans.tokens_in} + ${input.inputTokens}`,
        tokens_out: sql`${securityScans.tokens_out} + ${input.outputTokens}`,
        metered_nano_usd: sql`GREATEST(0, ${securityScans.metered_nano_usd} + ${scanDelta})`,
      })
      .where(eq(securityScans.id, input.scanId))
      .returning({
        meteredNano: securityScans.metered_nano_usd,
        reservedNano: securityScans.reserved_nano_usd,
        tokensIn: securityScans.tokens_in,
        tokensOut: securityScans.tokens_out,
      });
    // A project deleted mid-call has no row left; the platform total still counts.
    const { project, platform } = await changeSpend(
      tx,
      input.projectId,
      input.month,
      'spent_nano_usd',
      monthDelta,
      { floor: true },
    );
    return { projectSpentNano: project ?? 0, platformSpentNano: platform ?? 0, scan: scan ?? null };
  });
}

/** The runtime copy's cost (M30): fractions of a cent, so no cap check; only while running. */
export async function chargeSecurityScanCopy(
  db: Db,
  input: Readonly<{
    scanId: string;
    attempt: number;
    projectId: string;
    nano: number;
    now?: number;
  }>,
): Promise<boolean> {
  const nano = Math.max(0, Math.round(input.nano));
  const month = securitySpendMonth(input.now ?? Date.now());
  return db.transaction(async (tx) => {
    const [scan] = await tx
      .update(securityScans)
      .set({ metered_nano_usd: sql`${securityScans.metered_nano_usd} + ${nano}` })
      .where(
        and(
          eq(securityScans.id, input.scanId),
          eq(securityScans.attempt, input.attempt),
          eq(securityScans.status, 'running'),
        ),
      )
      .returning({ id: securityScans.id });
    if (!scan) {
      return false;
    }
    await ensureSpendRows(tx, input.projectId, month);
    await changeSpend(tx, input.projectId, month, 'spent_nano_usd', nano);
    return true;
  });
}
