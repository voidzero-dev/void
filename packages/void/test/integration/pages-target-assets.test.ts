import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import type { spawn } from 'cross-spawn';
import { spawnSync } from 'cross-spawn';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');
const targets = [
  { target: 'node', command: process.execPath, args: [] },
  { target: 'bun', command: process.env.VOID_TEST_BUN_BIN ?? 'bun', args: [] },
  { target: 'deno', command: process.env.VOID_TEST_DENO_BIN ?? 'deno', args: ['run', '-A'] },
];

for (const { target, command, args } of targets) {
  // Node is the runtime executing this suite: its coverage is required, even if
  // an availability subprocess would time out. Only Bun and Deno are optional.
  let available =
    target === 'node' ||
    spawnSync(command, ['--version'], { timeout: 10_000, killSignal: 'SIGKILL' }).status === 0;
  if (target === 'deno' && available) {
    // Deno resolves the user's npm configuration before evaluating even a
    // no-import script. Check that optional runtime without altering registries;
    // failures in the built app still fail normally after this probe succeeds.
    const probe = spawnSync(
      command,
      ['eval', '--no-config', '--no-npm', '--no-remote', 'void 0;'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    if (probe.status !== 0) {
      if (probe.stderr?.includes('Failed to resolve .npmrc options')) {
        available = false;
        console.warn(
          'Skipping optional Deno Pages tests: the installed runtime cannot resolve user .npmrc configuration in a no-import preflight. No registry settings were changed.',
        );
      } else {
        throw new Error(`Deno no-import preflight failed (exit ${probe.status ?? 'unknown'}).`);
      }
    }
  }
  describe.skipIf(!available)(`${target} production Pages assets`, () => {
    let root: string;
    let playground: IsolatedPlayground;
    let base: string;
    let child: ReturnType<typeof spawn>;

    beforeAll(async () => {
      // Keep the copy on the same drive as the installed dependency links.
      playground = await createIsolatedPlayground(repository, 'playground/node-app');
      root = playground.root;
      const config = readConfig(root);
      await writeFile(
        join(root, 'void.config.ts'),
        renderVoidConfig({ ...config, target: target as 'node' | 'bun' | 'deno' }),
      );
      await writeFile(
        join(root, 'pages/index.tsx'),
        `
import { useState } from 'react';
import './index.css';
export default function Home() {
  const [count, setCount] = useState(0);
  return <button className="counter" onClick={() => setCount(count + 1)}>Count {count}</button>;
}
`,
      );
      await writeFile(join(root, 'pages/index.css'), '.counter { color: rgb(12, 34, 56); }');
      const layout = join(root, 'pages/layout.tsx');
      await writeFile(layout, `import './layout.css';\n${await readFile(layout, 'utf8')}`);
      await writeFile(join(root, 'pages/layout.css'), 'nav { outline-offset: 13px; }');
      await mkdir(join(root, 'public'));
      await writeFile(join(root, 'public/health.txt'), 'public asset');
      await writeFile(join(root, 'public/long.txt'), 'public asset '.repeat(500));
      await mkdir(join(root, 'middleware'), { recursive: true });
      await writeFile(
        join(root, 'middleware/01.compress.ts'),
        `import { defineMiddleware } from 'void';
import { compress } from 'hono/compress';
const run = compress();
export default defineMiddleware((c, next) => (c.req.header('x-compress') ? run(c, next) : next()));
`,
      );
      await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
      const server = await startServer((port) => {
        child = spawnTestServer(command, [...args, 'dist/ssr/index.js'], {
          cwd: root,
          env: { ...process.env, PORT: String(port) },
        });
        return child;
      }, 20_000);
      base = server.base;
    });

    afterAll(async () => {
      if (child) {
        await killChild(child);
      }
      await playground?.cleanup();
    });

    it('loads the real manifest and serves every referenced script and stylesheet from app-root startup', async () => {
      const response = await fetch(base);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).not.toContain('/@vite/');
      const scripts = Array.from(html.matchAll(/<script[^>]*src="([^"]+)"/g), (match) => match[1]);
      const styles = Array.from(
        html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g),
        (match) => match[1],
      );
      const preloads = Array.from(
        html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g),
        (match) => match[1],
      );
      expect(scripts.length).toBeGreaterThan(0);
      expect(styles.length).toBeGreaterThan(0);
      // The entry imports the route by dynamic import: its chunks must still load with the HTML.
      const manifest = JSON.parse(
        await readFile(join(root, 'dist/client/.vite/manifest.json'), 'utf8'),
      ) as Record<string, { file: string; isEntry?: boolean }>;
      for (const key of ['pages/layout.tsx', 'pages/index.tsx']) {
        expect(preloads, key).toContain('/' + manifest[key].file);
      }
      // Every page renders the root layout, so the client build has it as an entry of its own.
      expect(manifest['pages/layout.tsx'].isEntry).toBe(true);
      expect(preloads).not.toContain('/' + manifest['pages/about.tsx'].file);
      const servedCss = await Promise.all(
        styles.map(async (url) => (await fetch(new URL(url, base))).text()),
      );
      expect(servedCss.some((text) => text.includes('outline-offset:13px'))).toBe(true);
      for (const [urls, mime] of [
        [scripts, /javascript/],
        [preloads, /javascript/],
        [styles, /text\/css/],
      ] as const) {
        for (const url of urls) {
          const asset = await fetch(new URL(url, base));
          expect(asset.status, url).toBe(200);
          expect(asset.headers.get('content-type'), url).toMatch(mime);
          expect((await asset.text()).length).toBeGreaterThan(0);
        }
      }
      const head = await fetch(new URL(scripts[0], base), { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
      expect(await (await fetch(`${base}/health.txt`)).text()).toBe('public asset');
      expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
      expect((await fetch(`${base}/assets/..%2f..%2fssr/app.js`)).status).toBe(404);
      expect((await fetch(`${base}/assets/missing.js`, { method: 'POST' })).status).toBe(404);
      expect((await fetch(`${base}/api/hello`)).status).toBe(200);
    });

    it("sends files that the app's middleware compressed", async () => {
      const manifest = JSON.parse(
        await readFile(join(root, 'dist/client/.vite/manifest.json'), 'utf8'),
      ) as Record<string, { file: string }>;
      for (const path of ['/long.txt', `/${manifest['pages/index.tsx'].file}`]) {
        const headers = { 'accept-encoding': 'gzip', 'x-compress': '1' };
        // `fetch()` would decode the body.
        const [response] = (await once(httpGet(base + path, { headers }), 'response')) as [
          IncomingMessage,
        ];
        const body = await buffer(response);
        const sent = response.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
        expect(sent.equals(await readFile(join(root, 'dist/client', path))), path).toBe(true);
      }
    });

    it('resolves assets from the emitted module when the working directory changes', async () => {
      const elsewhere = join(root, 'another-working-directory');
      await mkdir(elsewhere);
      const relocated = await startServer(
        (port) =>
          spawnTestServer(command, [...args, join(root, 'dist/ssr/index.js')], {
            cwd: elsewhere,
            env: { ...process.env, PORT: String(port) },
          }),
        20_000,
      );
      const relocatedBase = relocated.base;
      try {
        const html = await (await fetch(relocatedBase)).text();
        const script = html.match(/<script[^>]*src="([^"]+)"/);
        expect(script).not.toBeNull();
        expect((await fetch(new URL(script![1], relocatedBase))).status).toBe(200);
        expect(await (await fetch(`${relocatedBase}/health.txt`)).text()).toBe('public asset');
      } finally {
        await killChild(relocated.child);
      }
    });

    // A server that embeds the client build (a Node single executable, or `bun build --compile`)
    // has no dist/client to read from. Moving it away proves the manifest, scripts and public files
    // all come from the supplied provider rather than the filesystem.
    it.skipIf(target === 'deno')(
      'serves the client build through an ASSETS provider the server supplies',
      async () => {
        const client = join(root, 'dist/client');
        const supplied = join(root, 'supplied-client');
        await rename(client, supplied);
        const serve =
          target === 'bun'
            ? `const server = Bun.serve({ fetch: (request, server) => app.fetch(request, { server, ASSETS }), port: Number(process.env.PORT) });
console.log('Listening on http://localhost:' + server.port);`
            : `serve({ fetch: (request, env) => app.fetch(request, { ...env, ASSETS }), port: Number(process.env.PORT) }, (info) => {
  console.log('Listening on http://localhost:' + info.port);
});`;
        await writeFile(
          join(root, 'supplied-server.mjs'),
          `
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
${target === 'bun' ? '' : "import { serve } from '@hono/node-server';"}
import app from './dist/ssr/app.js';

const types = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain' };
const ASSETS = {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    try {
      const body = await readFile(join(${JSON.stringify(supplied)}, pathname));
      return new Response(body, {
        headers: { 'content-type': types[extname(pathname)] ?? 'application/octet-stream', 'x-assets': 'supplied' },
      });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  },
};

${serve}
`,
        );
        try {
          const server = await startServer(
            (port) =>
              spawnTestServer(command, [...args, 'supplied-server.mjs'], {
                cwd: root,
                env: { ...process.env, PORT: String(port) },
              }),
            20_000,
          );
          try {
            const html = await (await fetch(server.base)).text();
            const scripts = Array.from(
              html.matchAll(/<script[^>]*src="([^"]+)"/g),
              (match) => match[1],
            );
            expect(scripts.length).toBeGreaterThan(0);
            for (const url of scripts) {
              const asset = await fetch(new URL(url, server.base));
              expect(asset.status, url).toBe(200);
              expect(asset.headers.get('x-assets'), url).toBe('supplied');
            }
            expect(await (await fetch(`${server.base}/health.txt`)).text()).toBe('public asset');
            expect((await fetch(`${server.base}/api/hello`)).status).toBe(200);
            // The default provider is never created, so nothing warns about a missing client directory.
            expect(server.output()).not.toContain('is not found');
          } finally {
            await killChild(server.child);
          }
        } finally {
          await rename(supplied, client);
        }
      },
    );

    it('hydrates an interactive page and applies its emitted CSS in a real browser', async () => {
      const browser = await chromium.launch();
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      try {
        await page.goto(base);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await page.getByRole('button', { name: 'Count 0' }).click();
        await page.getByRole('button', { name: 'Count 1' }).waitFor();
        expect(
          await page.locator('.counter').evaluate((element) => getComputedStyle(element).color),
        ).toBe('rgb(12, 34, 56)');
      } finally {
        await browser.close();
      }
    });
  });
}
