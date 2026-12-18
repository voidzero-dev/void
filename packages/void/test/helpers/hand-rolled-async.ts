import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

/**
 * Finds async plumbing written by hand instead of with `@void/deploy-core/async`:
 * a timer that aborts or rejects, a worker pool, a capped byte loop, a local
 * sleep, a retry loop, an epoch-ms deadline. Patterns are deliberately simple:
 * they name what to look at, and an allowlist records the copies that stay.
 */
export type HandRolledKind =
  | 'timer-abort'
  | 'timer-race'
  | 'worker-pool'
  | 'byte-loop'
  | 'local-sleep'
  | 'retry-loop'
  | 'epoch-deadline';

export type HandRolledCopy = { file: string; line: number; kind: HandRolledKind };

const SOURCE_ROOTS = ['packages', 'platform/packages'];
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'test',
  'tests',
  '__mocks__',
  'fixtures',
]);
const SOURCE_FILE = /\.(?:ts|tsx|mts|js|mjs)$/;
const SKIPPED_FILE = /\.(?:test|typecheck|d)\.[mc]?ts$/;
/** The shared implementation itself. */
const SHARED_MODULE = 'packages/deploy-core/src/async';

function near(lines: ReadonlyArray<string>, index: number, span: number, pattern: RegExp): boolean {
  for (let i = Math.max(0, index - span); i <= Math.min(lines.length - 1, index + span); i++) {
    if (pattern.test(lines[i])) {
      return true;
    }
  }
  return false;
}

/** The hand-rolled copies in one file's source. */
export function findHandRolledAsync(file: string, source: string): Array<HandRolledCopy> {
  const copies: Array<HandRolledCopy> = [];
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index];
    const line = index + 1;
    if (/\bsetTimeout\(/.test(text)) {
      if (near(lines, index, 6, /\.abort\(/)) {
        copies.push({ file, line, kind: 'timer-abort' });
      } else if (near(lines, index, 6, /Promise\.race\(/)) {
        copies.push({ file, line, kind: 'timer-race' });
      } else if (
        /new Promise\b.*setTimeout\(\s*\w+\s*,/.test(text) ||
        /setTimeout\(\s*(?:r|resolve)\s*,/.test(text)
      ) {
        copies.push({ file, line, kind: 'local-sleep' });
      }
    }
    // A function that takes a duration, not a value named \`delay\` or \`wait\`.
    if (
      /\bfunction (?:sleep|delay|wait)\(|const (?:sleep|delay|wait) = (?:async )?\(\s*(?:ms|\w*Ms|duration)\b/.test(
        text,
      )
    ) {
      copies.push({ file, line, kind: 'local-sleep' });
    }
    if (
      /Array\.from\(\{ length: Math\.min\(/.test(text) ||
      /\bwhile \(.*\bnext\w* < \w+\.length\)/.test(text)
    ) {
      copies.push({ file, line, kind: 'worker-pool' });
    }
    if (
      /\.getReader\(\)/.test(text) &&
      near(lines, index, 30, /byteLength/) &&
      near(lines, index, 30, /\s>\s*(?:\w*(?:max|limit|MAX|LIMIT)\w*|\d{3,})/)
    ) {
      copies.push({ file, line, kind: 'byte-loop' });
    }
    if (/for \(let attempt\w* = [01];/.test(text)) {
      copies.push({ file, line, kind: 'retry-loop' });
    }
    if (
      /[dD]eadline\w*\s*[:=]\s*Date\.now\(\)\s*\+/.test(text) ||
      /[dD]eadline\w*\s*-\s*Date\.now\(\)/.test(text)
    ) {
      copies.push({ file, line, kind: 'epoch-deadline' });
    }
  }
  return copies;
}

async function* sourceFiles(directory: string): AsyncGenerator<string> {
  // A package without a src directory has nothing to scan.
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.')) {
        yield* sourceFiles(path);
      }
    } else if (SOURCE_FILE.test(entry.name) && !SKIPPED_FILE.test(entry.name)) {
      yield path;
    }
  }
}

/** Every hand-rolled copy in a checkout's production sources, outside the shared module. */
export async function scanHandRolledAsync(root: string): Promise<Array<HandRolledCopy>> {
  const copies: Array<HandRolledCopy> = [];
  for (const sourceRoot of SOURCE_ROOTS) {
    for (const entry of await readdir(join(root, sourceRoot), { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const sources = join(root, sourceRoot, entry.name, 'src');
      for await (const path of sourceFiles(sources)) {
        const file = relative(root, path).replaceAll('\\', '/');
        if (!file.startsWith(SHARED_MODULE)) {
          copies.push(...findHandRolledAsync(file, await readFile(path, 'utf8')));
        }
      }
    }
  }
  return copies;
}
