import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, isAbsolute, relative } from 'pathslash';
import type { PlatformPath } from 'pathslash';

/**
 * Whether `path` is `directory` or below it. A `relative()` result that is still absolute means
 * the paths share no root, such as two Windows drives, so the path is outside.
 */
export function isPathInside(
  directory: string,
  path: string,
  paths: Pick<PlatformPath, 'isAbsolute' | 'relative'> = { isAbsolute, relative },
): boolean {
  const fromDirectory = paths.relative(directory, path);
  return (
    !paths.isAbsolute(fromDirectory) && fromDirectory !== '..' && !fromDirectory.startsWith('../')
  );
}

/**
 * Resolve symlinks and, on case-insensitive filesystems, the on-disk spelling. Folders that don't
 * exist yet, such as output the build has not written, keep their spelling below the deepest
 * folder that does.
 */
export function realPathThroughMissing(path: string): string {
  const missing: Array<string> = [];
  let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(resolve(realpathSync.native(existing)), ...missing);
}

/** Asset copies follow symlinks, so a link may not reach outside the asset directory. */
export function assertAssetSymlinksInside(directory: string): void {
  const realDirectory = realpathSync(directory);
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) {
      continue;
    }
    const target = realpathSync(join(entry.parentPath, entry.name));
    if (target === realDirectory || !isPathInside(realDirectory, target)) {
      throw new Error('The Worker assets contain a symlink outside the asset directory.');
    }
  }
}
