import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vite-plus/test';

let dir: string | undefined;

/**
 * Stands in for `src/cli/void-home.ts`, so deploy logs and timings land in a temp folder
 * instead of the real `~/.void`. Changing HOME does not reach `os.homedir()` in a worker
 * thread. Use it with `isolateVoidHome()`:
 *
 *   vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
 */
export async function voidHomeDirectory(): Promise<string> {
  dir ??= await mkdtemp(join(tmpdir(), 'void-home-'));
  return dir;
}

/** Give each test in the calling file a new, empty `~/.void`. */
export function isolateVoidHome(): void {
  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });
}
