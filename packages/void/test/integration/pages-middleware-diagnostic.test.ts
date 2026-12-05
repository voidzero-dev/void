import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import {
  collectServerOutput,
  killChild,
  spawnTestServer,
} from '../../../../test/integration-helpers.ts';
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
      const diagnostic =
        'Directory middleware is unsupported in Void Pages ("src/pages/admin/_middleware.prod.d.ts")';
      const logError = vi.spyOn(server.config.logger, 'error');
      const logInfo = vi.spyOn(server.config.logger, 'info');
      if (phase === 'live add') {
        expect(await request('/ready')).toEqual({ status: 200, body: 'ready' });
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
        await vi.waitFor(
          () =>
            expect(logError).toHaveBeenCalledWith(
              expect.stringContaining(diagnostic),
              expect.anything(),
            ),
          waitOptions,
        );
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
      if (phase === 'live add') {
        await assertDiagnostic();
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
        expect(
          logError.mock.calls.filter(([message]) => message.includes(diagnostic)),
        ).toHaveLength(1);
        expect(
          logInfo.mock.calls.filter(
            ([message]) => message === 'Void Pages middleware error cleared.',
          ),
        ).toHaveLength(1);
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

it.each(['add after success', 'remove after failure'])(
  'reports misplaced Pages middleware in build watch mode on %s',
  async (transition) => {
    const root = createPackageFixtureDir(join(import.meta.dirname, '../..'), 'pages-watch-');
    const pageDir = join(root, 'src', 'pages', 'admin');
    const routesDir = join(root, 'src', 'routes');
    const misplaced = join(pageDir, '_middleware.prod.d.ts');
    try {
      writeFileSync(join(root, 'package.json'), '{"type":"module"}');
      writeFileSync(join(root, 'void.json'), '{"sourceDir":"src","target":"node"}');
      writeFileSync(
        join(root, 'vite.config.mts'),
        "import { voidPlugin } from '../../../dist/index.mjs'; export default { plugins: [voidPlugin()] };",
      );
      writeFileSync(join(root, 'index.html'), '<!doctype html><title>Watch fixture</title>');
      mkdirSync(pageDir, { recursive: true });
      mkdirSync(routesDir, { recursive: true });
      writeFileSync(join(routesDir, 'ready.ts'), 'export const GET = () => new Response("ready");');
      if (transition === 'remove after failure') {
        writeFileSync(misplaced, 'export {};');
      }

      const child = spawnTestServer('vp', ['build', '--watch', '--configLoader', 'native'], {
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      });
      const output = collectServerOutput(child);
      const built = /built in \d+ms\./g;
      const rejected =
        /Directory middleware is unsupported in Void Pages \("src\/pages\/admin\/_middleware\.prod\.d\.ts"\)/g;
      // The Node target builds both SSR and client when the Pages directory exists.
      const waitForBuilds = (message: RegExp) =>
        vi.waitFor(
          () => expect(output().match(message)?.length ?? 0, output()).toBeGreaterThanOrEqual(2),
          { timeout: 10_000 },
        );
      try {
        if (transition === 'add after success') {
          await waitForBuilds(built);
          writeFileSync(misplaced, 'export {};');
          await waitForBuilds(rejected);
        } else {
          await waitForBuilds(rejected);
          rmSync(misplaced);
          await waitForBuilds(built);
        }
      } finally {
        await killChild(child);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
