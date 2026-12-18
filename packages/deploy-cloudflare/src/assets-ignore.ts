import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'pathslash';

/**
 * Make Wrangler skip `patterns` when it uploads `assetsDirectory`. Wrangler reads only the
 * directory's `.assetsignore`, so the patterns go at its end, after the lines already there:
 * a later line wins, so no earlier negation can bring the files back. Returns whether the file
 * changed.
 */
export function appendCloudflareAssetsIgnore(
  assetsDirectory: string,
  patterns: ReadonlyArray<string>,
): boolean {
  const ignorePath = join(assetsDirectory, '.assetsignore');
  const previous = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : null;
  const added = new Set(patterns);
  const kept = (previous ?? '').split(/\r?\n/).filter((line) => !added.has(line));
  while (kept.at(-1) === '') {
    kept.pop();
  }
  const next = `${[...kept, ...patterns].join('\n')}\n`;
  if (next === previous) {
    return false;
  }
  writeFileSync(ignorePath, next);
  return true;
}
