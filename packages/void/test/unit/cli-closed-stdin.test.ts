import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

it.each(['ignore', 'pipe'] as const)(
  'exits 1 when db connect reaches EOF on %s stdin',
  async (stdin) => {
    const cli = fileURLToPath(new URL('../../dist/cli/cli.mjs', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'void-closed-stdin-'));
    try {
      await writeFile(join(root, 'void.config.ts'), "export default { database: 'pg' };\n");
      const result = await spawnAsync(process.execPath, [cli, 'db', 'connect', '--local-only'], {
        cwd: root,
        env: { ...process.env, HOME: root, USERPROFILE: root, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: [stdin, 'pipe', 'pipe'],
        timeout: 20_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain('Standard input closed before the prompt was answered.');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
