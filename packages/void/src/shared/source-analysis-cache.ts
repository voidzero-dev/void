import { readFileSync, statSync } from 'node:fs';
import { toSlash } from 'pathslash';
import { isWatchedSource } from '../project/source-tree.ts';

/** `signature` is `watched` for a value a dev server's watcher keeps current. */
type SourceEntry = { signature: string; derived: Map<string, unknown> };

const WATCHED = 'watched';

/**
 * How long after a file changes its stat is trusted to identify its contents.
 * Some file systems keep coarse timestamps (FAT: 2 s, HFS+: 1 s, ext4: one
 * kernel tick) and Linux reuses inodes, so a second write inside that window
 * can leave the signature unchanged. Like Git's racily clean index entries,
 * values derived from recently changed files are recomputed on the next read.
 */
const RACY_WINDOW_MS = 3000;

const entries = new Map<string, SourceEntry>();

/**
 * The file's stat signature, also as `trusted` once the file is older than the racy window.
 * Undefined when the file doesn't exist.
 */
function statSignature(key: string): { signature: string; trusted?: string } | undefined {
  const stat = statSync(key, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    return undefined;
  }
  const signature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const changedAt = Number(
    (stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n,
  );
  return Date.now() - changedAt > RACY_WINDOW_MS
    ? { signature, trusted: signature }
    : { signature };
}

/**
 * Derive a value from a source file, reusing it while the file is unchanged.
 * Several plugins analyze the same files, and a dev server analyzes them again
 * after each file event, but only edited files need to be read and parsed again.
 * `kind` separates analyses of the same file. `derive` must be a pure function
 * of the source, and callers must not mutate its result.
 *
 * Under a dev server's watched root, the watcher's events invalidate values, so
 * reusing one costs no file system call. Elsewhere, each read compares the
 * file's stat with the one the value was derived from.
 */
export function deriveFromSource<T>(path: string, kind: string, derive: (source: string) => T): T {
  const key = toSlash(path);
  let entry = entries.get(key);

  if (isWatchedSource(key)) {
    if (entry && entry.signature !== WATCHED) {
      // Derived before the watcher started: keep it if the file hasn't changed since.
      if (entry.signature === statSignature(key)?.trusted) {
        entry.signature = WATCHED;
      } else {
        entries.delete(key);
        entry = undefined;
      }
    }
    if (entry?.derived.has(kind)) {
      return entry.derived.get(kind) as T;
    }
    const value = derive(readFileSync(key, 'utf8'));
    if (entry?.signature === WATCHED) {
      entry.derived.set(kind, value);
    } else {
      entries.set(key, { signature: WATCHED, derived: new Map([[kind, value]]) });
    }
    return value;
  }

  const stat = statSignature(key);

  if (!stat) {
    // Keep the read error callers already handle.
    return derive(readFileSync(key, 'utf8'));
  }

  const { signature } = stat;
  const trusted = stat.trusted !== undefined;

  if (trusted && entry?.signature === signature && entry.derived.has(kind)) {
    return entry.derived.get(kind) as T;
  }

  const value = derive(readFileSync(key, 'utf8'));

  if (!trusted) {
    entries.delete(key);
  } else if (entry?.signature === signature) {
    entry.derived.set(kind, value);
  } else {
    entries.set(key, { signature, derived: new Map([[kind, value]]) });
  }

  return value;
}

/**
 * Forget the values a watcher kept current under `root`. Called when a watcher starts or stops
 * there, since no watcher reported the events in between.
 */
export function forgetWatchedSourceAnalyses(root: string): void {
  const prefix = toSlash(root).replace(/\/?$/, '/');
  for (const [key, entry] of entries) {
    if (entry.signature === WATCHED && key.startsWith(prefix)) {
      entries.delete(key);
    }
  }
}

/** Forget values derived from a file. The project's watcher calls this for each file event. */
export function invalidateSourceAnalysis(path: string): void {
  entries.delete(toSlash(path));
}
