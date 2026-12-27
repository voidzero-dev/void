import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger, createServer } from 'vite';
import { expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import {
  collectServerOutput,
  killChild,
  spawnTestServer,
} from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

async function createApp(node: boolean) {
  const root = await createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    'pages-middleware-',
  );
  const pages = join(root, 'src', 'pages', 'admin');
  const routes = join(root, 'src', 'routes');
  await mkdir(pages, { recursive: true });
  await mkdir(routes, { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ sourceDir: 'src', ...(node && { target: 'node' }) }),
  );
  await writeFile(join(routes, 'ready.ts'), 'export const GET = () => new Response("ready");');
  return { root, pages };
}

it.each(['node', 'cloudflare'])(
  'warns about misplaced middleware and keeps serving on %s',
  async (target) => {
    const { root, pages } = await createApp(target === 'node');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const logger = createLogger('silent');
    const warn = vi.spyOn(logger, 'warn');
    try {
      await writeFile(join(pages, '_middleware.ts'), 'export {};');
      await writeFile(join(pages, '_middleware.css'), '');
      await writeFile(join(pages, '_middleware.test.ts'), 'export {};');
      const server = await createServer({
        root,
        configFile: false,
        customLogger: logger,
        plugins: [voidPlugin()],
        server: { host: '127.0.0.1', port: 0 },
      });
      try {
        await server.listen();
        const ready = async () => {
          const response = await fetch(new URL('/ready', server.resolvedUrls!.local[0]));
          expect(response.status).toBe(200);
          expect(await response.text()).toBe('ready');
        };
        await ready();
        const diagnostics = () =>
          warn.mock.calls
            .map(([message]) => message)
            .filter((message) => message.includes('Directory middleware'));
        expect(diagnostics()).toHaveLength(1);
        expect(diagnostics()[0]).toContain('src/pages/admin/_middleware.ts');
        expect(diagnostics()[0]).not.toMatch(/\.css|\.test\./);
        await writeFile(join(pages, '_middleware.tsx'), 'export {};');
        await vi.waitFor(() =>
          expect(diagnostics().some((message) => message.includes('_middleware.tsx'))).toBe(true),
        );
        await ready();
      } finally {
        await server.close();
      }
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('warns and finishes the next watch build after adding misplaced middleware', async () => {
  const { root, pages } = await createApp(true);
  try {
    await writeFile(
      join(root, 'vite.config.mts'),
      "import { voidPlugin } from '../../../dist/index.mjs'; export default { plugins: [voidPlugin()] };",
    );
    await writeFile(join(root, 'index.html'), '<!doctype html><title>Watch fixture</title>');
    const child = spawnTestServer('vp', ['build', '--watch', '--configLoader', 'native'], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
    });
    const output = collectServerOutput(child);
    try {
      // The Node target builds SSR and client independently.
      await vi.waitFor(
        () => expect(output().match(/built in \d+ms\./g)?.length ?? 0).toBeGreaterThanOrEqual(2),
        { timeout: 10_000 },
      );
      const before = output().length;
      await writeFile(join(pages, '_middleware.mts'), 'export {};');
      await vi.waitFor(
        () => {
          const next = output().slice(before);
          expect(next).toContain('src/pages/admin/_middleware.mts');
          expect(next).toMatch(/built in \d+ms\./);
        },
        { timeout: 10_000 },
      );
    } finally {
      await killChild(child);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}, 30_000);
