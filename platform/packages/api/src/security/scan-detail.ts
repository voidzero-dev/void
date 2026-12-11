/**
 * One scan for an installation admin (`GET /operator/v1/security/scans/:sid`): the operator
 * list row plus its error class and coverage notes, and what its raw output in R2 says.
 *
 *   security_scans row ──────────────► scan    (status, notes, calls, cost)
 *   …/scans/{scan}/status.json ──────► runner  (one entry per session: outcome and why)
 *                                 └──► containerStart (ms to the first command, starts)
 *   …/scans/{scan}/scope.json ───────► input   (the files the scan was sent)
 *
 * The raw output needs no column: ingest already keeps it until the project goes or the
 * 30-day raw sweep (`runner`/`input` are then `null`). Both files come from the scan
 * container or its input, so only known values and plain labels are passed on. Each file is
 * read on its own: when one read fails, its part is `null` and named in `unreadable`, and
 * the row and the other part are still returned.
 */
import { eq } from 'drizzle-orm';
import { relativePathProblem } from '../../../security-scanner/src/runner/validate-findings.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { errorMessage } from '../zero-trust/errors.ts';
import { parseVersionOne, securityContainerStart, securityLabel as label } from './ingest.ts';
import type { SecurityContainerStart } from './ingest.ts';
import { securityRawOutputPrefix } from './maintenance.ts';
import { operatorScanItem, operatorScanRows } from './operator.ts';
import { securityScans } from './schema.ts';

const SESSION_PHASES = ['hunt', 'verify'] as const;
const SESSION_OUTCOMES = [
  'submitted',
  'refused',
  'bad_output',
  'stopped',
  'credits',
  'infrastructure',
  'aborted',
] as const;
/** More than a scan runs (3 focus hunts and 10 verify sessions at most). */
const MAX_SESSIONS = 32;
/** Input files listed; `total` counts them all. */
export const SECURITY_SCAN_DETAIL_MAX_FILES = 100;

export type SecurityRunnerSession = Readonly<{
  phase: (typeof SESSION_PHASES)[number];
  index: number;
  outcome: (typeof SESSION_OUTCOMES)[number];
  /** Bad-output kind, stop reason, error class or refusal category; `null` from older runners. */
  detail: string | null;
  turns: number;
  modelCalls: number;
}>;

export type SecurityRunnerView = Readonly<{
  engineVersion: string | null;
  /** The runner's own text for a crash or a bad task, never model output. */
  message: string | null;
  modelCalls: number;
  tokensIn: number;
  tokensOut: number;
  findings: Readonly<{ confirmed: number; needsValidation: number; rejected: number }>;
  sessions: ReadonlyArray<SecurityRunnerSession>;
}>;

export type SecurityScanInputView = Readonly<{
  full: boolean;
  files: ReadonlyArray<string>;
  total: number;
}>;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function count(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

/** Printable ASCII only, at most `max` characters; `null` for anything else or nothing. */
function printable(value: unknown, max: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  let out = '';
  for (const char of value.slice(0, max)) {
    const code = char.charCodeAt(0);
    out += code >= 0x20 && code < 0x7f ? char : '?';
  }
  return out.trim() === '' ? null : out;
}

function oneOf<T extends string>(values: ReadonlyArray<T>, value: unknown): T | null {
  return values.find((entry) => entry === value) ?? null;
}

function parseSession(value: unknown): SecurityRunnerSession | null {
  const session = record(value);
  const phase = oneOf(SESSION_PHASES, session?.phase);
  const outcome = oneOf(SESSION_OUTCOMES, session?.outcome);
  if (session === null || phase === null || outcome === null) {
    return null;
  }
  return {
    phase,
    index: count(session.index),
    outcome,
    detail: label(session.detail),
    turns: count(session.turns),
    modelCalls: count(session.model_calls),
  };
}

/**
 * The runner part of a stored `status.json`; `null` when there is none or it is not the
 * runner's (a status the controller set has no `sessions`).
 */
export function parseRunnerView(text: string | null): SecurityRunnerView | null {
  let value: unknown;
  try {
    value = text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
  const status = record(value);
  if (status === null || !Array.isArray(status.sessions)) {
    return null;
  }
  const findings = record(status.findings);
  return {
    engineVersion: label(status.engine_version, 120),
    message: printable(status.message, 200),
    modelCalls: count(status.model_calls),
    tokensIn: count(status.tokens_in),
    tokensOut: count(status.tokens_out),
    findings: {
      confirmed: count(findings?.confirmed),
      needsValidation: count(findings?.needs_validation),
      rejected: count(findings?.rejected),
    },
    sessions: status.sessions
      .slice(0, MAX_SESSIONS)
      .flatMap((session: unknown) => parseSession(session) ?? []),
  };
}

/** The controller's container start in a stored `status.json`; `null` when it has none. */
export function parseContainerStartView(text: string | null): SecurityContainerStart | null {
  try {
    return text === null ? null : securityContainerStart(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The files of a stored `scope.json` (`ingest.ts` `serializeSecurityScanScope`). */
export function parseInputView(text: string | null): SecurityScanInputView | null {
  const scope = parseVersionOne(text);
  if (scope === null || typeof scope.full !== 'boolean' || !Array.isArray(scope.paths)) {
    return null;
  }
  const paths = scope.paths.filter(
    (path: unknown): path is string =>
      typeof path === 'string' && relativePathProblem(path) === null,
  );
  return {
    full: scope.full,
    files: [...paths].sort().slice(0, SECURITY_SCAN_DETAIL_MAX_FILES),
    total: paths.length,
  };
}

async function readText(r2: R2Bucket, key: string): Promise<string | null> {
  const object = await r2.get(key);
  return object ? object.text() : null;
}

/** A raw output part of the detail that could not be read from R2. */
export type SecurityScanDetailPart = 'runner' | 'input';

/** `null` when no scan has that id. */
export async function readOperatorSecurityScan(
  env: Pick<ApiEnv['Bindings'], 'STATIC_ASSETS_R2'>,
  db: Db,
  scanId: string,
) {
  const [row] = await operatorScanRows(db).where(eq(securityScans.id, scanId)).limit(1);
  if (!row) {
    return null;
  }
  const prefix = securityRawOutputPrefix(row.projectId, row.id);
  const r2 = env.STATIC_ASSETS_R2;
  const [status, scope] = await Promise.allSettled([
    readText(r2, `${prefix}status.json`),
    readText(r2, `${prefix}scope.json`),
  ]);
  const unreadable: Array<SecurityScanDetailPart> = [];
  const text = (part: SecurityScanDetailPart, read: PromiseSettledResult<string | null>) => {
    if (read.status === 'fulfilled') {
      return read.value;
    }
    unreadable.push(part);
    console.warn('[security-scan] raw output read failed', {
      scanId: row.id,
      part,
      error: errorMessage(read.reason),
    });
    return null;
  };
  const statusText = text('runner', status);
  return {
    scan: {
      ...operatorScanItem(row),
      errorClass: row.errorClass,
      coverageNotes: [...row.coverageNotes],
    },
    runner: parseRunnerView(statusText),
    /** How long the scanner container took to start, from the last attempt (#966). */
    containerStart: parseContainerStartView(statusText),
    input: parseInputView(text('input', scope)),
    /** Parts whose read failed: `null` above, but not known to be absent. */
    unreadable,
  };
}
