import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

// Vite loads vite.config.ts again for each build environment, so one build runs voidPlugin() and
// the adapter's plugin three times, and each read the config from many plugins and hooks.
it('evaluates void.config.ts at most twice in one build of a Pages app', async () => {
  const fixture = await createIsolatedPlayground(repository, 'playground/react-pages');
  const log = join(fixture.root, 'config-evaluations.log');
  try {
    const configPath = join(fixture.root, 'void.config.ts');
    await writeFile(
      configPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "appendFileSync(process.env.VOID_CONFIG_EVALUATIONS_LOG!, 'x');",
        await readFile(configPath, 'utf8'),
      ].join('\n'),
    );
    const result = spawnSync('vp', ['build'], {
      cwd: fixture.root,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', VOID_CONFIG_EVALUATIONS_LOG: log },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const evaluations = await readFile(log, 'utf8');
    expect(evaluations.length).toBeGreaterThan(0);
    expect(evaluations.length).toBeLessThanOrEqual(2);
  } finally {
    await rm(log, { force: true });
    await fixture.cleanup();
  }
}, 150_000);
