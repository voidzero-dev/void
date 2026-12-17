import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBuilder, createServer, preview } from 'vite';
import type { InlineConfig } from 'vite';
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

/** An app with the CORS middleware example from the Hono integration guide. */
async function createApp(target: 'cloudflare' | 'node'): Promise<string> {
  // Inside this package, the app resolves `hono` from the package's own dependencies.
  const root = await createPackageFixtureDir(packageRoot, 'void-dev-cors-');
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify(
      target === 'node' ? { target } : { worker: { compatibility_date: '2026-02-24' } },
    ),
  );
  await mkdir(join(root, 'middleware'));
  await writeFile(
    join(root, 'middleware', '01.cors.ts'),
    [
      "import { cors } from 'hono/cors';",
      "import { defineMiddleware } from 'void';",
      '',
      "const apiCors = cors({ origin: 'https://example.com' });",
      '',
      'export default defineMiddleware((c, next) =>',
      "  c.req.path.startsWith('/api/') ? apiCors(c, next) : next(),",
      ');',
      '',
    ].join('\n'),
  );
  await mkdir(join(root, 'routes', 'api'), { recursive: true });
  await writeFile(
    join(root, 'routes', 'api', 'hello.ts'),
    "export const GET = () => ({ hello: 'world' });\n",
  );
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return root;
}

/** Checks that the app's `cors()` answered, as it does in the deployed app. */
async function expectAppCorsAnswers(base: string): Promise<void> {
  const url = new URL('/api/hello', base);
  const preflight = (origin: string) =>
    fetch(url, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });

  const allowed = await preflight('https://example.com');
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get('access-control-allow-origin')).toBe('https://example.com');

  // Vite's own CORS middleware allows any localhost origin; the app allows only example.com.
  const localhost = await preflight('http://localhost:3000');
  expect(localhost.headers.get('access-control-allow-origin')).toBeNull();

  const read = await fetch(url, { headers: { Origin: 'http://localhost:3000' } });
  expect(await read.json()).toEqual({ hello: 'world' });
  expect(read.headers.get('access-control-allow-origin')).toBeNull();
}

// Each server gets new plugin instances, as each `vp` command does.
function config(root: string): InlineConfig {
  return { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] };
}

async function expectDevCorsAnswers(root: string): Promise<void> {
  const server = await createServer({
    ...config(root),
    server: { host: '127.0.0.1', port: 0 },
  });
  try {
    await server.listen();
    await expectAppCorsAnswers(server.resolvedUrls!.local[0]);
  } finally {
    await server.close();
  }
}

describe('CORS middleware', () => {
  it('answers CORS requests in dev and in preview of a Cloudflare app', async () => {
    const root = await createApp('cloudflare');
    await expectDevCorsAnswers(root);

    // `null` picks the builder as `vp build` does.
    await (await createBuilder(config(root), null)).buildApp();
    const server = await preview({ ...config(root), preview: { host: '127.0.0.1', port: 0 } });
    try {
      await expectAppCorsAnswers(server.resolvedUrls!.local[0]);
    } finally {
      await server.close();
    }
  });

  // A built Node app imports `@hono/node-server`, which this package does not install.
  // Preview takes `server.cors` the same way for both targets.
  it('answers CORS requests in dev of a Node app', async () => {
    await expectDevCorsAnswers(await createApp('node'));
  });
});
