/**
 * Input tier, chosen at scan start (spec §7.1; first match wins):
 *
 *   rescan (operator or project) ────────────────────────────► T3 full   (edge #43), in parts
 *                                                               before any scan succeeded
 *   sweep (scheduled, M25) ──────────────────────────────────► T3 full, `standard` profile
 *   local check of a working tree (M32) ─────────────────────► T3 full, never a base
 *   fallback (M26) of a rescan or a sweep ───────────────────► T3 full, as the failed scan
 *   no succeeded scan yet ───────────────────────────────────► T3 full (first scan)
 *   base snapshot gone ──────────────────────────────────────► T3 full (no usable base)
 *   T1 source diff possible (hosted `managedBuilds`, M11) ───► T1
 *   else ────────────────────────────────────────────────────► T2 built-output diff
 *
 * The label the page, CLI and admin show is built from the stored row.
 */
import type { SecurityScanTier, SecurityScanTrigger } from '../schema.ts';

/** Why a full scan; `gate_recheck`: a gate scan with nothing changed to re-check (edge #85). */
export type SecurityFullReason =
  | 'first_scan'
  | 'no_usable_base'
  | 'rescan'
  | 'sweep'
  | 'gate_recheck'
  | 'local';

export type SecurityFallbackFullReason = Extract<SecurityFullReason, 'rescan' | 'sweep'>;

/** The full reason a fallback carries over, from its coverage notes; `null`: the base rule. */
export function securityFallbackFullReason(
  notes: ReadonlyArray<string>,
): SecurityFallbackFullReason | null {
  return (['rescan', 'sweep'] as const).find((reason) => notes.includes(reason)) ?? null;
}

export type SecurityTierChoice = Readonly<{
  tier: SecurityScanTier;
  fullReason: SecurityFullReason | null;
}>;

export function chooseSecurityTier(
  input: Readonly<{
    trigger: SecurityScanTrigger;
    baseDeploymentId: string | null;
    baseSnapshot: boolean;
    sourceDiff?: boolean;
    /** A fallback (M26) of a rescan or sweep is the full scan the failed one was. */
    fallbackOf?: SecurityFallbackFullReason | null;
  }>,
): SecurityTierChoice {
  if (input.trigger === 'rescan' || input.trigger === 'sweep' || input.trigger === 'local') {
    return { tier: 'full', fullReason: input.trigger };
  }
  if (input.trigger === 'fallback' && input.fallbackOf) {
    return { tier: 'full', fullReason: input.fallbackOf };
  }
  if (input.baseDeploymentId === null) {
    return { tier: 'full', fullReason: 'first_scan' };
  }
  if (!input.baseSnapshot) {
    return { tier: 'full', fullReason: 'no_usable_base' };
  }
  return { tier: input.sourceDiff === true ? 'source_diff' : 'built_diff', fullReason: null };
}

/** Prefix of the coverage note for a wanted runtime copy that was not made. */
export const SECURITY_RUNTIME_COPY_NOT_MADE_NOTE = 'runtime-copy-not-made';

/**
 * Coverage note of a scan that reviewed one batch: a large first scan (or a rescan before any
 * scan succeeded) in parts, or a later scan that took files from the backlog.
 */
export const SECURITY_IN_PARTS_NOTE = 'in-parts';

/** Coverage notes that name why a full scan ran; `securityCoverageLabel` reads them. */
export const SECURITY_FULL_REASON_NOTES = {
  first_scan: 'first-scan',
  no_usable_base: 'no-usable-base',
  rescan: 'rescan',
  sweep: 'sweep',
  gate_recheck: 'gate-recheck',
  local: 'local-check',
} as const satisfies Record<SecurityFullReason, string>;

export type SecurityCoverageRow = Readonly<{
  tier: SecurityScanTier | null;
  coverage: 'complete' | 'partial' | null;
  coverageNotes: ReadonlyArray<string>;
  filesScanned: number;
  backlogFiles: number;
}>;

const FULL_REASON_LABELS = [
  [SECURITY_FULL_REASON_NOTES.first_scan, 'first scan'],
  [SECURITY_FULL_REASON_NOTES.rescan, 'rescan'],
  [SECURITY_FULL_REASON_NOTES.sweep, 'sweep'],
  [SECURITY_FULL_REASON_NOTES.gate_recheck, 're-check'],
  [SECURITY_FULL_REASON_NOTES.local, 'local check'],
] as const;

function plural(count: number, word: string): string {
  return `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * `<note> N files` per way a file is dropped. The first three are project files the scan
 * never read, which hold the public gate; client assets and unverified third-party code
 * are noted apart and do not.
 */
export const SECURITY_DROP_NOTES = {
  bad_path: 'dropped-bad-path',
  oversize: 'dropped-oversize',
  binary: 'dropped-binary',
  asset: 'assets-dropped',
  unverified: 'third-party-unverified-dropped',
} as const;

/** Notes (`<name> N files`) that make a scan without a backlog partial (§7.4), as words. */
const PARTIAL_NOTES = [
  ['input-capped', (n: number) => `${plural(n, 'file')} over the input limit`],
  [SECURITY_DROP_NOTES.oversize, (n: number) => `${plural(n, 'file')} too large to read`],
  [SECURITY_DROP_NOTES.binary, (n: number) => `${plural(n, 'file')} not text`],
  [
    SECURITY_DROP_NOTES.bad_path,
    (n: number) => `${plural(n, 'file')} with a path the scan cannot send`,
  ],
  [SECURITY_DROP_NOTES.asset, (n: number) => `${plural(n, 'asset')} not read`],
  [
    SECURITY_DROP_NOTES.unverified,
    (n: number) => `${plural(n, 'unverified package file')} left out`,
  ],
] as const;
const DEPENDENCIES_LEFT_OUT = 'dependencies not reviewed';

/** The count of a `<name> N files` note, or null when no note has that name. */
function noteCount(notes: ReadonlyArray<string>, name: string): number | null {
  for (const note of notes) {
    if (note.startsWith(`${name} `)) {
      const count = Number(note.slice(name.length + 1).split(' ')[0]);
      return Number.isSafeInteger(count) && count > 0 ? count : null;
    }
  }
  return null;
}

/** Why a scan is partial when nothing waits in the backlog; empty for rows without notes. */
function partialReasons(notes: ReadonlyArray<string>): Array<string> {
  if (notes.includes('partial-third-party-only')) {
    return [DEPENDENCIES_LEFT_OUT];
  }
  const reasons: Array<string> = [];
  for (const [name, words] of PARTIAL_NOTES) {
    const count = noteCount(notes, name);
    if (count !== null) {
      reasons.push(words(count));
    }
  }
  // More than 5% of the bytes left out, registry code among them (§7.4).
  if (reasons.length === 0 && noteCount(notes, 'third-party-dropped') !== null) {
    reasons.push(DEPENDENCIES_LEFT_OUT);
  }
  return reasons;
}

/**
 * `built-output diff · 12 files`, `full scan (first scan) · partial (backlog 4,600 files)`,
 * `full scan (first scan) · 25 files · partial (backlog 169 files)` (in parts),
 * `full scan (rescan) · partial (dependencies not reviewed)`.
 */
export function securityCoverageLabel(row: SecurityCoverageRow): string | null {
  if (row.tier === null) {
    return null;
  }
  let label: string;
  if (row.tier === 'full') {
    const reason = FULL_REASON_LABELS.find(([note]) => row.coverageNotes.includes(note));
    label = `full scan (${reason?.[1] ?? 'no usable base'})`;
    if (row.coverageNotes.includes(SECURITY_IN_PARTS_NOTE)) {
      label += ` · ${plural(row.filesScanned, 'file')}`;
    }
  } else {
    const name = row.tier === 'source_diff' ? 'source diff' : 'built-output diff';
    label = `${name} · ${plural(row.filesScanned, 'file')}`;
  }
  if (row.backlogFiles > 0) {
    label += ` · partial (backlog ${plural(row.backlogFiles, 'file')})`;
  } else if (row.coverage === 'partial') {
    const reasons = partialReasons(row.coverageNotes);
    label += reasons.length > 0 ? ` · partial (${reasons.join(', ')})` : ' · partial';
  }
  if (row.coverageNotes.some((note) => note.startsWith(SECURITY_RUNTIME_COPY_NOT_MADE_NOTE))) {
    label += ' · static only (runtime copy not made)';
  }
  return label;
}
