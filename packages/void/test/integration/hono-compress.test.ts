import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBuilder, createServer, preview } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];
const message = 'compressible '.repeat(200);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

/**
 * An app with Hono's compress() as global middleware: `/api/direct` uses `hono/compress`, and
 * `/api/shared` uses an installed package that re-exports it, which Vite prebundles in dev.
 */
async function createApp(moduleType: 'module' | 'commonjs'): Promise<string> {
  // Inside this package, the app resolves `hono` from the package's own dependencies.
  const root = await createPackageFixtureDir(packageRoot, 'void-hono-compress-');
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
  const shared = join(root, 'node_modules', 'shared-middleware');
  await mkdir(shared, { recursive: true });
  await writeFile(
    join(shared, 'package.json'),
    JSON.stringify({ name: 'shared-middleware', type: moduleType, exports: './index.js' }),
  );
  await writeFile(
    join(shared, 'index.js'),
    moduleType === 'commonjs'
      ? "exports.compress = require('hono/compress').compress;\n"
      : "export { compress } from 'hono/compress';\n",
  );
  await mkdir(join(root, 'middleware'));
  await writeFile(
    join(root, 'middleware', '01.compress.ts'),
    [
      "import { compress } from 'hono/compress';",
      "import { compress as sharedCompress } from 'shared-middleware';",
      "import { defineMiddleware } from 'void';",
      '',
      'const direct = compress();',
      'const shared = sharedCompress();',
      '',
      'export default defineMiddleware((c, next) =>',
      "  c.req.path === '/api/shared' ? shared(c, next) : direct(c, next),",
      ');',
      '',
    ].join('\n'),
  );
  await mkdir(join(root, 'routes', 'api'), { recursive: true });
  await Promise.all(
    ['direct', 'shared'].map(async (name) => {
      await writeFile(
        join(root, 'routes', 'api', `${name}.ts`),
        `export const GET = () => ({ message: ${JSON.stringify(message)} });\n`,
      );
    }),
  );
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  // Other test files start Workers at the same time; leave the default inspector port to them.
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  return root;
}

/**
 * Reads both routes as a client that accepts gzip. The local servers ask the Worker for
 * uncompressed responses, so they arrive without Content-Encoding.
 */
async function expectReadableBodies(base: string): Promise<void> {
  for (const path of ['/api/direct', '/api/shared']) {
    const response = await fetch(new URL(path, base), { headers: { 'Accept-Encoding': 'gzip' } });
    expect(response.headers.get('content-encoding'), path).toBeNull();
    // A body that compress() compressed is gzip here, which does not parse.
    expect(await response.json(), path).toEqual({ message });
  }
}

// Each server gets new plugin instances, as each `vp` command does.
function config(root: string): InlineConfig {
  return { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] };
}

// Workers compress each response by its Content-Encoding header, so compress() does nothing there.
describe('Hono compress()', () => {
  it.each(['commonjs', 'module'] as const)(
    'leaves responses to the Workers runtime with a %s dependency',
    async (moduleType) => {
      const root = await createApp(moduleType);
      const dev = await createServer({ ...config(root), server: { host: '127.0.0.1', port: 0 } });
      try {
        await dev.listen();
        await expectReadableBodies(dev.resolvedUrls!.local[0]);
      } finally {
        await dev.close();
      }

      // `null` picks the builder as `vp build` does.
      await (await createBuilder(config(root), null)).buildApp();
      const server = await preview({ ...config(root), preview: { host: '127.0.0.1', port: 0 } });
      try {
        await expectReadableBodies(server.resolvedUrls!.local[0]);
      } finally {
        await server.close();
      }
    },
  );
});
