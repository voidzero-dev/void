import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBuilder } from 'vite';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

// Void sets `run_worker_first` from the app's routes. An authored list used to be dropped
// silently on native builds and skipped on Void platforms, so the build now stops instead.
it('refuses an authored run_worker_first in a Void-routed build', async () => {
  const root = await createPackageFixtureDir(packageRoot, 'void-native-run-worker-first-');
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.config.ts'),
    `export default ${JSON.stringify({
      worker: { compatibility_date: '2026-02-24' },
      cloudflare: { assets: { run_worker_first: ['/admin/*'] } },
    })};`,
  );
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/hello.ts'), "export const GET = (c) => c.text('hello');\n");
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  // Other test files start Workers at the same time; leave the default inspector port to them.
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  const build = async () =>
    // `null` picks the builder as `vp build` does.
    (
      await createBuilder(
        { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
        null,
      )
    ).buildApp();
  await expect(build()).rejects.toThrow(
    'Void sets cloudflare.assets.run_worker_first from your routes, so void.config.ts cannot set it. Remove it. For paths that need the Worker first, add a route or middleware.',
  );
});
