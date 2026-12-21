import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

/** An app whose middleware records the path of each request it sees. */
async function createApp(): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, 'void-dev-source-modules-');
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
  await mkdir(join(root, 'middleware'));
  await writeFile(
    join(root, 'middleware', 'record.ts'),
    [
      "import { defineMiddleware } from 'void';",
      '',
      'export default defineMiddleware((c, next) => {',
      '  ((globalThis as { seen?: Array<string> }).seen ??= []).push(c.req.path);',
      '  return next();',
      '});',
      '',
    ].join('\n'),
  );
  await mkdir(join(root, 'routes', 'api'), { recursive: true });
  await writeFile(join(root, 'routes', 'index.ts'), "export const GET = () => 'home';\n");
  await writeFile(
    join(root, 'routes', 'api', 'seen.ts'),
    'export const GET = () => ({ seen: (globalThis as { seen?: Array<string> }).seen ?? [] });\n',
  );
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'greeting.ts'), "export const greeting = 'hello';\n");
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return root;
}

async function startDevServer(root: string): Promise<ViteDevServer> {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [voidPlugin()],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  return server;
}

/** The status of `path`, or 0 while the server restarts. */
async function statusOf(server: ViteDevServer, path: string): Promise<number> {
  const base = server.resolvedUrls?.local[0];
  if (!base) {
    return 0;
  }
  try {
    return (await fetch(new URL(path, base))).status;
  } catch {
    return 0;
  }
}

describe('app modules in dev', () => {
  it('serves them from Vite without running app middleware', async () => {
    const server = await startDevServer(await createApp());
    try {
      const base = server.resolvedUrls!.local[0];
      const module = await fetch(new URL('/src/greeting.ts', base));
      expect(module.status).toBe(200);
      expect(await module.text()).toContain('hello');

      const response = await fetch(new URL('/api/seen', base));
      const { seen } = await response.json<{ seen: Array<string> }>();
      expect(seen).toContain('/api/seen');
      expect(seen).not.toContain('/src/greeting.ts');
    } finally {
      await server.close();
    }
  });

  it('sends paths under their directory to the Worker once a route claims it', async () => {
    const root = await createApp();
    const server = await startDevServer(root);
    try {
      expect(await statusOf(server, '/src/status')).toBe(404);

      await mkdir(join(root, 'routes', 'src'));
      await writeFile(
        join(root, 'routes', 'src', 'status.ts'),
        'export const GET = () => ({ ok: true });\n',
      );

      await expect.poll(() => statusOf(server, '/src/status'), { timeout: 30_000 }).toBe(200);
    } finally {
      await server.close();
    }
  });
});
