import { join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

// Each save used to walk every convention directory again, about fifty reads per save, though a
// save that only changes a file's contents can't add or remove a page, route or binding.
it('reads no directories when a dev save only changes file contents', async () => {
  const fixture = await createIsolatedPlayground(repository, 'playground/react-pages');
  try {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, '..', 'fixtures', 'dev-save-syscalls.mjs'), fixture.root],
      {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: '1' },
      },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const reads = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as Record<
      string,
      Array<string>
    >;
    expect(reads).toEqual({
      'pages/index.tsx': [],
      'pages/index.server.ts': [],
      'routes/api/health.ts': [],
    });
  } finally {
    await fixture.cleanup();
  }
}, 150_000);
