/**
 * Focus caps and the unscanned backlog (spec §7.4, edges #13, #36). A scan's focus is at
 * most 400 files, 2 MB (a file counts at most 256 KB): backlog first, at most one batch,
 * then the new diff; the rest goes to the backlog, which ingest keeps only when the scan
 * succeeds. A large first scan reviews one batch and leaves the rest in the backlog.
 */
import { assertTarPath } from './tar.ts';

const SECURITY_FOCUS_MAX_FILES = 400;
const SECURITY_FOCUS_MAX_BYTES = 2 * 1024 * 1024;
const SECURITY_FILE_MAX_BYTES = 256 * 1024;
/** A backlog longer than this is cut (oldest kept): it is drained one batch a scan. */
export const SECURITY_BACKLOG_MAX_PATHS = 50_000;
/** One batch: what one scan session can review in its turns. */
export const SECURITY_BATCH_MAX_FILES = 25;
export const SECURITY_BATCH_MAX_BYTES = 320 * 1024;

export type SecurityBatchCaps = Readonly<{ maxFiles: number; maxBytes: number }>;

/** The batch caps, halved for each scan in a row that ran out of turns (three at most). */
export function securityBatchCaps(misses: number): SecurityBatchCaps {
  const halvings = Math.min(Math.max(Math.trunc(misses), 0), 3);
  return {
    maxFiles: SECURITY_BATCH_MAX_FILES >> halvings,
    maxBytes: SECURITY_BATCH_MAX_BYTES >> halvings,
  };
}

export type SecurityFocusCandidate = Readonly<{ path: string; bytes: number }>;

export type SecurityFocus = Readonly<{
  focus: ReadonlyArray<string>;
  backlog: ReadonlyArray<string>;
  fromBacklog: number;
}>;

function weight(bytes: number): number {
  return Math.min(Math.max(bytes, 0), SECURITY_FILE_MAX_BYTES);
}

/**
 * `diff` is in priority order. `available` holds every path in this scan's input
 * with its size: backlog paths no longer in the input (deleted files) are dropped.
 * `maxBacklogFiles` / `maxBacklogBytes` cap the backlog share. The first file offered
 * (and the first backlog file) is always taken, so the focus moves on every scan.
 */
export function selectSecurityFocus(
  input: Readonly<{
    backlog: ReadonlyArray<string>;
    diff: ReadonlyArray<SecurityFocusCandidate>;
    available: ReadonlyMap<string, number>;
    maxFiles?: number;
    maxBytes?: number;
    maxBacklogFiles?: number;
    maxBacklogBytes?: number;
  }>,
): SecurityFocus {
  const maxFiles = input.maxFiles ?? SECURITY_FOCUS_MAX_FILES;
  const maxBytes = input.maxBytes ?? SECURITY_FOCUS_MAX_BYTES;
  const maxBacklogFiles = input.maxBacklogFiles ?? Infinity;
  const maxBacklogBytes = input.maxBacklogBytes ?? Infinity;
  const focus: Array<string> = [];
  const left: Array<string> = [];
  const seen = new Set<string>();
  let bytes = 0;
  let fromBacklog = 0;
  let backlogBytes = 0;

  const offer = (path: string, size: number, isBacklog: boolean) => {
    if (seen.has(path)) {
      return;
    }
    seen.add(path);
    const cost = weight(size);
    const drainFull =
      isBacklog &&
      fromBacklog > 0 &&
      (fromBacklog >= maxBacklogFiles || backlogBytes + cost > maxBacklogBytes);
    const fits = focus.length === 0 || (focus.length < maxFiles && bytes + cost <= maxBytes);
    if (fits && !drainFull) {
      focus.push(path);
      bytes += cost;
      if (isBacklog) {
        fromBacklog++;
        backlogBytes += cost;
      }
    } else {
      left.push(path);
    }
  };

  for (const path of input.backlog) {
    const size = input.available.get(path);
    if (size !== undefined) {
      offer(path, size, true);
    }
  }
  for (const candidate of input.diff) {
    offer(candidate.path, candidate.bytes, false);
  }
  return { focus, backlog: left.slice(0, SECURITY_BACKLOG_MAX_PATHS), fromBacklog };
}

/** `scanId`: the scan that left it, so a copy promoted for another scan is not taken for it. */
export function serializeSecurityBacklog(paths: ReadonlyArray<string>, scanId?: string): string {
  return JSON.stringify(
    scanId === undefined ? { version: 1, paths } : { version: 1, scan_id: scanId, paths },
  );
}

/** The scan that left a backlog copy; `null` for a copy written before scan ids or unreadable. */
export function securityBacklogScanId(text: string | null): string | null {
  try {
    const value = JSON.parse(text ?? 'null') as { scan_id?: unknown } | null;
    return typeof value?.scan_id === 'string' ? value.scan_id : null;
  } catch {
    return null;
  }
}

/** A missing, unreadable or malformed backlog is empty; bad paths are left out. */
export function parseSecurityBacklog(text: string | null): Array<string> {
  let paths: unknown;
  try {
    const value = JSON.parse(text ?? 'null') as { version?: unknown; paths?: unknown } | null;
    paths = value?.version === 1 ? value.paths : null;
  } catch {
    return [];
  }
  if (!Array.isArray(paths)) {
    return [];
  }
  const out: Array<string> = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (typeof path !== 'string' || seen.has(path)) {
      continue;
    }
    try {
      assertTarPath(path);
    } catch {
      continue;
    }
    seen.add(path);
    out.push(path);
    if (out.length >= SECURITY_BACKLOG_MAX_PATHS) {
      break;
    }
  }
  return out;
}
