import { isAbsolute, relative } from 'pathslash';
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
