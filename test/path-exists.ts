import type { PathLike } from 'node:fs';
import { access } from 'node:fs/promises';

/**
 * Async form of `existsSync`, which `node:fs/promises` lacks: resolves to whether the path,
 * after following symlinks, exists.
 */
export async function pathExists(path: PathLike): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
