import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

it('keeps the dev server running after a request for `//a%2fb`', async () => {
  const root = await createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    'void-dev-malformed-url-',
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/index.ts'), "export const GET = () => 'home';\n");
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [voidPlugin()],
    server: { host: '127.0.0.1', port: 0 },
  });
  onTestFinished(() => server.close());
  await server.listen();

  const base = server.resolvedUrls!.local[0];
  const ask = (path: string) => fetch(base + path, { signal: AbortSignal.timeout(20_000) });
  // `base` ends with a slash, so this is `//a%2fb`. A URL parser reads `a%2fb` as a hostname.
  expect((await ask('/a%2fb')).status).toBe(404);
  expect(await (await ask('')).text()).toBe('home');
});
