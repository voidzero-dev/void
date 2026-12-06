import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

function createApp(node: boolean) {
  const root = createPackageFixtureDir(join(import.meta.dirname, '../..'), 'pages-middleware-');
  const pages = join(root, 'src', 'pages', 'admin');
  const routes = join(root, 'src', 'routes');
  mkdirSync(pages, { recursive: true });
  mkdirSync(routes, { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(root, 'void.json'),
    JSON.stringify({ sourceDir: 'src', ...(node && { target: 'node' }) }),
  );
  writeFileSync(join(routes, 'ready.ts'), 'export const GET = () => new Response("ready");');
  return { root, pages };
}

it.each(['node', 'cloudflare'])(
  'warns about misplaced middleware and keeps serving on %s',
  async (target) => {
    const { root, pages } = createApp(target === 'node');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const logger = createLogger('silent');
    const warn = vi.spyOn(logger, 'warn');
    try {
      writeFileSync(join(pages, '_middleware.ts'), 'export {};');
      writeFileSync(join(pages, '_middleware.css'), '');
      writeFileSync(join(pages, '_middleware.test.ts'), 'export {};');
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
        writeFileSync(join(pages, '_middleware.mjs'), 'export {};');
        await vi.waitFor(() =>
          expect(diagnostics().some((message) => message.includes('_middleware.mjs'))).toBe(true),
        );
        await ready();
      } finally {
        await server.close();
      }
    } finally {
      cwd.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('warns and finishes the next watch build after adding misplaced middleware', async () => {
  const { root, pages } = createApp(true);
  try {
    writeFileSync(
      join(root, 'vite.config.mts'),
      "import { voidPlugin } from '../../../dist/index.mjs'; export default { plugins: [voidPlugin()] };",
    );
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Watch fixture</title>');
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
      writeFileSync(join(pages, '_middleware.mts'), 'export {};');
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
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
