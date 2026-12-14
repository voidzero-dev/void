// The contract every engine (A: Claude Agent SDK, B: Void loop, C: Codex SDK)
// implements. The runner owns the phases; an engine runs one fresh session.

import type { ScanReport } from '../report.ts';

type SessionPhase = 'hunt' | 'verify';

/** A tool one session adds to the scan tools (M30: `copy_request` in verify sessions). */
export type SessionTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<{ ok: boolean; text: string }>;
};

export type SessionSpec = {
  phase: SessionPhase;
  /** 0 for the hunt, 1… for verify sessions. */
  index: number;
  system: string;
  prompt: string;
  maxTurns: number;
  /** Extra rule on a valid report (a verify session submits one record at most). */
  check?: (report: ScanReport) => string | null;
  /** Extra tools for this session; only engines with `sessionTools` get them. */
  tools?: ReadonlyArray<SessionTool>;
  /**
   * Engine B: the share of the scan's caps (`x-void-scan-budget-left`) at or below which the
   * session gets the last-turn note, so the rest stays for later sessions.
   */
  wrapUpAt?: number;
  /** Engine B: the share the proxy last sent before this session started. */
  budgetLeft?: number;
  signal?: AbortSignal;
};

/** Why the proxy or the engine stopped a session before `submit_findings` (spec §8.4). */
export type StopReason = 'turns' | 'session_calls' | 'scan_calls' | 'tokens' | 'budget';

/** The per-scan cap the proxy said the next call or two could meet (`x-void-scan-wrap-up`). */
export type WrapUpReason = 'spend' | 'calls' | 'tokens' | 'time';

export type SessionStats = {
  turns: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * Reads that returned non-blank lines of a file under /scan/input. A session with none
   * saw no code, so its report cannot clear any (phases.ts `readNothing`).
   */
  reads: number;
  /** Engine B only: the first wrap-up the proxy sent in this session (phases.ts starts no more). */
  wrapUp?: WrapUpReason;
  /** Engine B only: the last `x-void-scan-budget-left` share the proxy sent in this session. */
  budgetLeft?: number;
};

export type SessionOutcome = { stats: SessionStats } & (
  | { kind: 'submitted'; report: ScanReport; repaired: boolean }
  | { kind: 'refused'; category: string | null }
  | { kind: 'bad_output'; errorKind: string; message: string }
  | { kind: 'stopped'; reason: StopReason }
  | { kind: 'credits' }
  | { kind: 'infrastructure'; errorClass: string; detail: string }
  | { kind: 'aborted' }
);

export type EngineId = 'void_loop' | 'agent_sdk' | 'codex_sdk';

export interface Engine {
  readonly id: EngineId;
  /** Stored as `security_scans.engine_version`. */
  readonly version: string;
  /** M30: the engine offers `SessionSpec.tools` to the model (Engine B's own loop). */
  readonly sessionTools?: boolean;
  runSession(spec: SessionSpec): Promise<SessionOutcome>;
}

export function emptyStats(): SessionStats {
  return { turns: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, reads: 0 };
}
