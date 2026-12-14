// Two profiles, the same for every engine (spec §8.1):
//   deploy_diff  one hunt session, then one fresh verify session per candidate
//                (at most `maxVerify`, each at most `maxVerifyTurns` turns).
//   standard     scheduled sweeps (M25): one hunt session per focus area over the
//                whole app, candidates merged by fingerprint, then the same verify step.
// "confirmed (static)" needs both the hunt trace and a separate verify session.
// M30: with a runtime copy, each verify session can also send test requests to it;
// a confirmation that names a request the copy answered is "confirmed (runtime)".
// Engine B: a hunt asks for its report while the scan's caps still hold
// `HUNT_RESERVE_FOR_VERIFY` (the proxy's `x-void-scan-budget-left`), so verify has room.
// Once a session hears from the proxy that a per-scan cap is near (wrap-up), no further hunt
// starts. Verify still runs after a hunt wrap-up (its sessions start small); after a verify
// wrap-up no further verify starts.

import type { Engine, SessionOutcome, SessionSpec, WrapUpReason } from './engines/types.ts';
import { huntPrompt, STANDARD_HUNT_FOCUS, systemPrompt, verifyPrompt } from './prompts.ts';
import { REPORT_LIMITS, SEVERITIES } from './report.ts';
import type { FindingRecord, ScanReport } from './report.ts';
import { withoutRuntimeFields, withVerdictSource } from './runtime/copy.ts';
import type { CopyClient } from './runtime/copy.ts';
import { outcomeDetail, outcomeStatus } from './status.ts';
import type { StatusFields, StatusFile } from './status.ts';
import { TASK_LIMITS } from './task.ts';
import type { ScanTask } from './task.ts';

export type PhasesResult = StatusFields & {
  findings: Array<FindingRecord>;
  sessions: StatusFile['sessions'];
  modelCalls: number;
  tokensIn: number;
  tokensOut: number;
};

export type PhasesOptions = {
  engine: Engine;
  task: ScanTask;
  hasMemory: boolean;
  /** M30: the scan's runtime copy, used when the task asks for it and the engine can. */
  copy?: CopyClient;
  signal?: AbortSignal;
};

const NOT_CONFIRMED_REASON = 'The verify session did not report this candidate again.';

/**
 * The share of every per-scan cap a hunt leaves for verify: it gets the last-turn note once
 * the lowest share left (`x-void-scan-budget-left`) is at or below this.
 */
export const HUNT_RESERVE_FOR_VERIFY = 0.4;

/**
 * The reason of a scan a wrap-up ended early: the cap it was near. A spend stop is `token_cap`
 * as the proxy's own spend refusal; `incomplete` has no wall-clock reason.
 */
const WRAP_UP_STATUS = {
  spend: 'token_cap',
  tokens: 'token_cap',
  calls: 'call_cap',
  time: 'run_incomplete',
} as const satisfies Record<WrapUpReason, StatusFields['reason']>;

type HuntResult =
  | { kind: 'done'; report: ScanReport; failed: boolean; wrapUp?: WrapUpReason }
  | { kind: 'ended'; fields: StatusFields };

export async function runPhases(options: PhasesOptions): Promise<PhasesResult> {
  const { engine, task, signal } = options;
  const system = systemPrompt();
  const result: PhasesResult = {
    status: 'succeeded',
    reason: null,
    errorClass: null,
    refusalCategory: null,
    findings: [],
    sessions: [],
    modelCalls: 0,
    tokensIn: 0,
    tokensOut: 0,
  };

  const run = async (
    spec: Omit<SessionSpec, 'system' | 'maxTurns' | 'signal'>,
    maxTurns = task.maxTurns,
  ) => {
    const outcome = readNothing(await engine.runSession({ ...spec, system, maxTurns, signal }));
    record(result, spec, outcome);
    return outcome;
  };

  const hunt =
    task.profile === 'standard'
      ? await standardHunt(task, options.hasMemory, run)
      : huntResult(
          await run({
            phase: 'hunt',
            index: 0,
            prompt: huntPrompt(task, options.hasMemory),
            wrapUpAt: HUNT_RESERVE_FOR_VERIFY,
          }),
        );
  if (hunt.kind === 'ended') {
    return { ...result, ...hunt.fields };
  }

  // Only the runner sets runtime fields; a hunt record never carries them.
  const { candidates, rejected } = splitCandidates({
    ...hunt.report,
    findings: hunt.report.findings.map(withoutRuntimeFields),
  });
  // A hunt wrap-up still verifies: a verify session starts small, so it can fit where the next
  // hunt call would not. The first verify session that gets a wrap-up (or is refused) ends it.
  const toVerify = candidates.slice(0, task.maxVerify);
  // Candidates past the verify cap had no second session, so they stay leads.
  const unverified = candidates.slice(toVerify.length).map(asLead);
  const verified: Array<FindingRecord> = [];
  let verifyFailed = false;
  // Session indexes stay unique: verify sessions follow the hunt sessions.
  const firstVerifyIndex = result.sessions.length;
  const copy =
    toVerify.length > 0 &&
    task.runtimeCopy &&
    engine.sessionTools === true &&
    options.copy !== undefined &&
    (await options.copy.waitReady())
      ? options.copy
      : null;

  const verifyTurns = Math.min(task.maxTurns, TASK_LIMITS.maxVerifyTurns);
  let wrapUp: WrapUpReason | undefined;
  for (const [position, candidate] of toVerify.entries()) {
    if (wrapUp !== undefined) {
      // As a verify session the cap stopped: only verified confirmed findings are kept.
      const reason = WRAP_UP_STATUS[wrapUp];
      return { ...result, status: 'incomplete', reason, findings: confirmedOnly(verified) };
    }
    const session = copy?.sessionTool() ?? null;
    const outcome = await run(
      {
        phase: 'verify',
        index: firstVerifyIndex + position,
        prompt: verifyPrompt(candidate, { runtime: session !== null }),
        check: oneRecordAtMost,
        ...(session ? { tools: [session.tool] } : {}),
      },
      verifyTurns,
    );
    wrapUp = outcome.stats.wrapUp;
    if (outcome.kind === 'bad_output') {
      // One unreadable check must not cost the findings already confirmed. The candidate
      // stays a lead, the other candidates still get their session, and the scan ends
      // incomplete so the public gate does not read it as a full pass (S4 follow-up).
      verifyFailed = true;
      verified.push(asLead(candidate));
      continue;
    }
    if (outcome.kind !== 'submitted') {
      const fields = outcomeStatus(outcome);
      // Only an `incomplete` scan keeps findings, and then only verified confirmed ones.
      const kept = fields.status === 'incomplete' ? confirmedOnly(verified) : [];
      return { ...result, ...fields, findings: kept };
    }
    const answer = verifiedRecord(candidate, outcome.report);
    verified.push(
      session ? withVerdictSource(answer, session.requests) : withoutRuntimeFields(answer),
    );
  }

  const all = [...verified, ...unverified, ...rejected];
  const findings = ordered(all);
  // The `standard` hunts together can find more than one report holds; the file must
  // pass the same limits, so a list that does not fit keeps only what verify confirmed.
  // A hunt wrap-up with candidates or an unfinished hunt names its cap: the hunt stopped early.
  const capped =
    candidates.length > 0 || hunt.report.run_status === 'incomplete' ? hunt.wrapUp : undefined;
  if (
    hunt.report.run_status === 'incomplete' ||
    hunt.failed ||
    verifyFailed ||
    capped !== undefined ||
    !fitsReport(findings)
  ) {
    return {
      ...result,
      status: 'incomplete',
      reason: capped === undefined ? 'run_incomplete' : WRAP_UP_STATUS[capped],
      findings: confirmedOnly(all),
    };
  }
  return { ...result, findings };
}

/**
 * A session that read no code file cannot clear any (spike S9 B5): a report from it with
 * nothing but rejections is bad output, else a model that declines by handing in an empty
 * report would pass the public gate.
 */
function readNothing(outcome: SessionOutcome): SessionOutcome {
  if (
    outcome.kind !== 'submitted' ||
    outcome.stats.reads > 0 ||
    outcome.report.findings.some((finding) => finding.verdict !== 'rejected')
  ) {
    return outcome;
  }
  return {
    kind: 'bad_output',
    errorKind: 'nothing_read',
    message: 'the session cleared the code without reading any code file',
    stats: outcome.stats,
  };
}

/** Room left for the findings file's other fields (`schema_version`, `run_status`, `notes`). */
const REPORT_FRAME_BYTES = 1024;

/** Whether `findings` fit one findings file (`validate-findings.ts` limits). */
function fitsReport(findings: ReadonlyArray<FindingRecord>): boolean {
  return (
    findings.length <= REPORT_LIMITS.maxRecords &&
    Buffer.byteLength(JSON.stringify(findings), 'utf8') <=
      REPORT_LIMITS.maxBytes - REPORT_FRAME_BYTES
  );
}

/**
 * The focus hunts' records, one per fingerprint, the strongest kept: a rejection by one
 * area never hides a confirmation by another.
 */
function mergeHuntFindings(findings: ReadonlyArray<FindingRecord>): Array<FindingRecord> {
  const byFingerprint = new Map<string, FindingRecord>();
  for (const finding of findings) {
    const kept = byFingerprint.get(finding.fingerprint);
    if (kept === undefined || compareStrength(finding, kept) < 0) {
      byFingerprint.set(finding.fingerprint, finding);
    }
  }
  return [...byFingerprint.values()];
}

type RunSession = (
  spec: Omit<SessionSpec, 'system' | 'maxTurns' | 'signal'>,
  maxTurns?: number,
) => Promise<SessionOutcome>;

function huntResult(hunt: SessionOutcome): HuntResult {
  return hunt.kind === 'submitted'
    ? { kind: 'done', report: hunt.report, failed: false, wrapUp: hunt.stats.wrapUp }
    : { kind: 'ended', fields: outcomeStatus(hunt) };
}

/**
 * The budget share at which focus hunt `index` of `count` gets the last-turn note: the shares
 * above `HUNT_RESERVE_FOR_VERIFY` split evenly, so three hunts wrap up at 0.8, 0.6 and 0.4.
 * Counted in thousandths so the thresholds come out exact.
 */
function focusWrapUpAt(index: number, count: number): number {
  const reserve = HUNT_RESERVE_FOR_VERIFY * 1000;
  return (reserve + ((1000 - reserve) * (count - 1 - index)) / count) / 1000;
}

/**
 * One hunt session per focus area, each with its budget share (`focusWrapUpAt`), so one area
 * cannot use up the scan for the others. A hunt that starts below its share still gets the
 * last-turn note on its first turn. An unreadable report costs that area only (the scan
 * ends incomplete); any other stop ends the scan as in the deploy-diff hunt. After a
 * wrap-up no other area starts, and the reports handed in so far are kept, also when the
 * cap then stopped that session.
 */
async function standardHunt(
  task: ScanTask,
  hasMemory: boolean,
  run: RunSession,
): Promise<HuntResult> {
  const findings: Array<FindingRecord> = [];
  let incomplete = false;
  let failed = false;
  let firstFailure: Extract<SessionOutcome, { kind: 'bad_output' }> | null = null;
  let submitted = 0;
  let wrapUp: WrapUpReason | undefined;
  let budgetLeft: number | undefined;
  for (const [index, focus] of STANDARD_HUNT_FOCUS.entries()) {
    const hunt = await run({
      phase: 'hunt',
      index,
      prompt: huntPrompt(task, hasMemory, focus),
      wrapUpAt: focusWrapUpAt(index, STANDARD_HUNT_FOCUS.length),
      budgetLeft,
    });
    wrapUp = hunt.stats.wrapUp;
    budgetLeft = hunt.stats.budgetLeft ?? budgetLeft;
    if (hunt.kind === 'bad_output') {
      failed = true;
      firstFailure ??= hunt;
    } else if (hunt.kind === 'submitted') {
      submitted++;
      findings.push(...hunt.report.findings);
      incomplete ||= hunt.report.run_status === 'incomplete';
    } else if (hunt.kind !== 'stopped' || wrapUp === undefined || submitted === 0) {
      return { kind: 'ended', fields: outcomeStatus(hunt) };
    } else {
      incomplete = true;
    }
    if (wrapUp !== undefined) {
      incomplete ||= index < STANDARD_HUNT_FOCUS.length - 1;
      break;
    }
  }
  if (submitted === 0 && firstFailure !== null) {
    return { kind: 'ended', fields: outcomeStatus(firstFailure) };
  }
  return {
    kind: 'done',
    report: {
      run_status: incomplete ? 'incomplete' : 'complete',
      findings: mergeHuntFindings(findings),
      notes: '',
    },
    failed,
    wrapUp,
  };
}

function record(
  result: PhasesResult,
  spec: Pick<SessionSpec, 'phase' | 'index'>,
  outcome: SessionOutcome,
): void {
  result.sessions.push({
    phase: spec.phase,
    index: spec.index,
    outcome: outcome.kind,
    detail: outcomeDetail(outcome),
    turns: outcome.stats.turns,
    model_calls: outcome.stats.modelCalls,
  });
  result.modelCalls += outcome.stats.modelCalls;
  result.tokensIn += outcome.stats.inputTokens;
  result.tokensOut += outcome.stats.outputTokens;
}

/** Hunt candidates to verify (confirmed first, by severity), and the hunt's own rejections. */
function splitCandidates(report: ScanReport) {
  const seen = new Set<string>();
  const candidates: Array<FindingRecord> = [];
  const rejected: Array<FindingRecord> = [];
  for (const finding of report.findings) {
    if (seen.has(finding.fingerprint)) {
      continue;
    }
    seen.add(finding.fingerprint);
    (finding.verdict === 'rejected' ? rejected : candidates).push(finding);
  }
  candidates.sort((a, b) => rank(a) - rank(b));
  return { candidates, rejected };
}

function rank(finding: FindingRecord): number {
  if (finding.verdict !== 'confirmed' || finding.severity === null) {
    return SEVERITIES.length;
  }
  return SEVERITIES.indexOf(finding.severity);
}

function oneRecordAtMost(report: ScanReport): string | null {
  return report.findings.length <= 1
    ? null
    : 'a verify session submits exactly one record, for the candidate it was given';
}

/** The verify session's call on one candidate. The hunt's fingerprint is kept so keys stay stable. */
function verifiedRecord(candidate: FindingRecord, report: ScanReport): FindingRecord {
  const answer = report.findings[0];
  if (answer === undefined) {
    return {
      ...candidate,
      verdict: 'rejected',
      severity: null,
      reason: NOT_CONFIRMED_REASON,
    };
  }
  return { ...answer, fingerprint: candidate.fingerprint };
}

function asLead(finding: FindingRecord): FindingRecord {
  return { ...finding, verdict: 'needs_validation', severity: null };
}

function confirmedOnly(findings: ReadonlyArray<FindingRecord>): Array<FindingRecord> {
  return ordered(findings.filter((finding) => finding.verdict === 'confirmed'));
}

const VERDICT_ORDER = { confirmed: 0, needs_validation: 1, rejected: 2 } as const;

function compareStrength(a: FindingRecord, b: FindingRecord): number {
  return VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || rank(a) - rank(b);
}

function ordered(findings: ReadonlyArray<FindingRecord>): Array<FindingRecord> {
  return [...findings].sort(compareStrength);
}
