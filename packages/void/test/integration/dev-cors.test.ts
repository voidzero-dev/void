import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder, createServer, preview } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const roots: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** An app with the CORS middleware example from the Hono integration guide. */
function createApp(target: 'cloudflare' | 'node'): string {
  // `.native` expands Windows 8.3 names such as `RUNNER~1` in the CI temp dir.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'void-dev-cors-')));
  roots.push(root);
  // The package export is `dist/index.js`.
  const hono = realpathSync(dirname(dirname(fileURLToPath(import.meta.resolve('hono')))));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(
    hono,
    join(root, 'node_modules', 'hono'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', dependencies: { hono: '*', void: '*' } }),
  );
  writeFileSync(
    join(root, 'void.json'),
    JSON.stringify({
      ...(target === 'node' && { target }),
      worker: { compatibility_date: '2026-02-24' },
    }),
  );
  mkdirSync(join(root, 'middleware'));
  writeFileSync(
    join(root, 'middleware', '01.cors.ts'),
    [
      "import { cors } from 'hono/cors';",
      "import { defineMiddleware } from 'void';",
      '',
      "export default defineMiddleware(cors({ origin: 'https://example.com' }));",
      '',
    ].join('\n'),
  );
  mkdirSync(join(root, 'routes', 'api'), { recursive: true });
  writeFileSync(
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
    server: { host: '127.0.0.1', port: 0, fs: { allow: [root, repoRoot] } },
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
    const root = createApp('cloudflare');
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
    await expectDevCorsAnswers(createApp('node'));
  });
});
