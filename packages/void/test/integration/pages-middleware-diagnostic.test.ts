import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { voidPlugin } from '../../src/index.ts';

const phases = ['startup', 'live add', 'Cloudflare startup', 'late config'];

it.each(phases)('reports misplaced Pages middleware on dev %s', async (phase) => {
  const root = createPackageFixtureDir(join(import.meta.dirname, '../..'), 'pages-middleware-');
  const pageDir = join(root, 'src', 'pages', 'admin');
  const routesDir = join(root, 'src', 'routes');
  const misplaced = join(pageDir, '_middleware.prod.d.ts');
  const broken = join(routesDir, 'broken.ts');
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  try {
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(root, 'void.json'),
      phase === 'Cloudflare startup'
        ? '{"sourceDir":"src"}'
        : '{"sourceDir":"src","target":"node"}',
    );
    mkdirSync(pageDir, { recursive: true });
    mkdirSync(routesDir, { recursive: true });
    writeFileSync(join(routesDir, 'ready.ts'), 'export const GET = () => new Response("ready");');
    if (phase === 'startup' || phase === 'Cloudflare startup') {
      writeFileSync(misplaced, 'export {};');
    }

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        voidPlugin(),
        phase === 'late config' && {
          name: 'test:create-misplaced-middleware',
          configResolved: {
            order: 'post',
            handler() {
              writeFileSync(misplaced, 'export {};');
            },
          },
        },
      ],
      server: { host: '127.0.0.1', port: 0 },
    });
    try {
      await server.listen();
      const request = async (path: string) => {
        const response = await fetch(new URL(path, server.resolvedUrls!.local[0]));
        return { status: response.status, body: await response.text() };
      };
      const waitOptions = { timeout: 5000 };
      if (phase === 'live add') {
        expect(await request('/ready')).toEqual({ status: 200, body: 'ready' });
        const logError = vi.spyOn(server.config.logger, 'error');
        writeFileSync(broken, 'export const HEAD = () => new Response("broken");');
        await vi.waitFor(
          () =>
            expect(logError).toHaveBeenCalledWith(
              expect.stringContaining("'broken.ts' exports HEAD"),
              expect.anything(),
            ),
          waitOptions,
        );
        writeFileSync(misplaced, 'export {};');
      }

      const assertDiagnostic = async () => {
        const response = await request('/ready');
        expect(response.status, response.body).toBe(500);
        expect(response.body).toContain('src/pages/admin/_middleware.prod.d.ts');
        expect(response.body).toContain('Use global middleware in src/middleware/');
      };
      if (phase === 'Cloudflare startup' || phase === 'late config') {
        await assertDiagnostic();
      } else {
        await vi.waitFor(assertDiagnostic, waitOptions);
      }

      await vi.waitFor(
        () =>
          expect(Object.values(server.watcher.getWatched()).flat()).toContain(
            '_middleware.prod.d.ts',
          ),
        waitOptions,
      );
      rmSync(misplaced);
      await vi.waitFor(
        async () => expect(await request('/ready')).toEqual({ status: 200, body: 'ready' }),
        waitOptions,
      );
      if (phase === 'live add') {
        writeFileSync(broken, 'export const GET = () => new Response("repaired");');
        await vi.waitFor(
          async () => expect(await request('/broken')).toEqual({ status: 200, body: 'repaired' }),
          waitOptions,
        );
      }
    } finally {
      await server.close();
    }
  } finally {
    cwd.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
