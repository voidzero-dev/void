import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

describe.each(['node', 'cloudflare'] as const)('trailing-slash Pages on %s', (target) => {
  let fixture: IsolatedPlayground;
  const children: Array<ReturnType<typeof spawn>> = [];
  const servers: Array<{ mode: string; base: string }> = [];
  beforeAll(async () => {
    fixture = await createIsolatedPlayground(repository, 'playground/node-app');
    await writeFile(
      join(fixture.root, 'void.config.ts'),
      renderVoidConfig({
        ...readConfig(fixture.root),
        target,
        output: 'static',
        routing: { trailingSlash: true },
      }),
    );
    await Promise.all(
      [
        ['posts', 'slug', 'hello'],
        ['files', '...path', 'guides/intro'],
      ].map(async ([directory, param, value]) => {
        await mkdir(join(fixture.root, 'pages', directory), { recursive: true });
        const name = param.replace('...', '');
        const file = join(fixture.root, 'pages', directory, `[${param}]`);
        await writeFile(
          `${file}.tsx`,
          `export default function Page({ value }) { return <h1>{value}</h1>; }`,
        );
        await writeFile(
          `${file}.server.ts`,
          `export const getPrerenderPaths = () => [{ ${name}: ${JSON.stringify(value)} }];
export const loader = (c) => ({ value: c.req.param(${JSON.stringify(name)}) });
export const action = (c) => c.json({ value: c.req.param(${JSON.stringify(name)}) });`,
        );
      }),
    );
    await mkdir(join(fixture.root, 'pages/og'), { recursive: true });
    await writeFile(
      join(fixture.root, 'pages/og/[name].tsx'),
      'export default function Page() { return <h1>Image</h1>; }',
    );
    await writeFile(
      join(fixture.root, 'pages/og/[name].server.ts'),
      `export const loader = () =>
  new Response('image', { headers: { 'Content-Type': 'image/png' } });`,
    );
    await writeFile(
      join(fixture.root, 'pages/[...fallback].tsx'),
      'export default function Page() { return <h1>Fallback route</h1>; }',
    );
    await mkdir(join(fixture.root, 'pages/wild'), { recursive: true });
    await writeFile(
      join(fixture.root, 'pages/wild/[...].tsx'),
      'export default function Page() { return <h1>Anonymous route</h1>; }',
    );
    // Reports what global middleware learned, on every response.
    await mkdir(join(fixture.root, 'middleware'), { recursive: true });
    await writeFile(
      join(fixture.root, 'middleware/99.page-request.ts'),
      `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  const page = c.isPageRequest();
  await next();
  c.header('X-Page-Request', String(page));
});`,
    );
    await mkdir(join(fixture.root, 'public'), { recursive: true });
    await Promise.all(
      ['asset.js', 'favicon.ico', 'terms.html', 'LICENSE'].map(async (file) => {
        await writeFile(join(fixture.root, 'public', file), 'public file');
      }),
    );
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    for (const mode of ['dev', 'production']) {
      const server = await startServer((port) => {
        const nodeProduction = target === 'node' && mode === 'production';
        const child = spawnTestServer(
          nodeProduction ? process.execPath : 'vp',
          nodeProduction
            ? ['dist/ssr/index.js']
            : [
                mode === 'dev' ? 'dev' : 'preview',
                '--host',
                '127.0.0.1',
                '--port',
                String(port),
                '--strictPort',
              ],
          {
            cwd: fixture.root,
            env: { ...process.env, PORT: String(port) },
          },
        );
        children.push(child);
        return child;
      }, 30_000);
      servers.push({ mode, base: server.base });
    }
  }, 90_000);
  afterAll(async () => {
    for (const child of children) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });
  it('tells global middleware a page renders only at its slash URL, for catch-all routes too', async () => {
    for (const { base, mode } of servers) {
      for (const path of ['about', 'posts/hello', 'files/guides/intro', 'wild/a/b']) {
        const redirect = await fetch(`${base}/${path}`, { redirect: 'manual' });
        expect([301, 307, 308], `${mode}: /${path}`).toContain(redirect.status);
        expect(redirect.headers.get('X-Page-Request'), `${mode}: /${path}`).toBe('false');
        await redirect.text();
        const page = await fetch(`${base}/${path}/`);
        expect(page.status, `${mode}: /${path}/`).toBe(200);
        expect(page.headers.get('X-Page-Request'), `${mode}: /${path}/`).toBe('true');
        await page.text();
      }
    }
  });
  it('builds directory HTML, page-data indexes and a 404 page', async () => {
    await Promise.all(
      [
        'index.html',
        'about/index.html',
        '_void/pages/about/index.json',
        'posts/hello/index.html',
        'files/guides/intro/index.html',
        '404.html',
      ].map(async (path) => {
        expect(await pathExists(join(fixture.root, 'dist/client', path)), path).toBe(true);
      }),
    );
    expect(await readFile(join(fixture.root, 'dist/client/about/index.html'), 'utf8')).toContain(
      'about-title',
    );
  });
  it.each(['GET', 'HEAD'])(
    'redirects %s to the page URL and leaves API routes alone',
    async (method) => {
      for (const { base, mode } of servers) {
        const redirect = await fetch(`${base}/about?test=1`, { method, redirect: 'manual' });
        expect([301, 307, 308], mode).toContain(redirect.status);
        expect(new URL(redirect.headers.get('location')!, base).href, mode).toBe(
          `${base}/about/?test=1`,
        );
        await redirect.text();
        const page = await fetch(`${base}/about/`, { method });
        expect(page.status).toBe(200);
        const html = await page.text();
        if (method === 'HEAD') {
          expect(html).toBe('');
        } else {
          expect(html).toContain('about-title');
        }
        for (const [path, value] of [
          ['posts/hello', 'hello'],
          ['files/guides/intro', 'guides/intro'],
        ]) {
          const dynamicRedirect = await fetch(`${base}/${path}`, { method, redirect: 'manual' });
          expect([301, 307, 308], `${mode}: ${path}`).toContain(dynamicRedirect.status);
          await dynamicRedirect.text();
          const dynamicPage = await fetch(`${base}/${path}/`, { method });
          expect(dynamicPage.status, `${mode}: ${path}`).toBe(200);
          const html = await dynamicPage.text();
          if (method === 'HEAD') {
            expect(html).toBe('');
          } else {
            expect(html).toContain(`<h1>${value}</h1>`);
          }
        }
        const api = await fetch(`${base}/api/hello`, { method, redirect: 'manual' });
        expect(api.status).toBe(200);
        await api.text();
      }
    },
  );
  it.each(['GET', 'HEAD'])(
    'keeps public files accessible to %s beside a catch-all page',
    async (method) => {
      for (const { base, mode } of servers) {
        for (const file of ['asset.js', 'favicon.ico', 'LICENSE']) {
          const response = await fetch(`${base}/${file}`, { method, redirect: 'manual' });
          expect(response.status, `${mode}: ${file}`).toBe(200);
          expect(await response.text(), `${mode}: ${file}`).toBe(
            method === 'HEAD' ? '' : 'public file',
          );
        }
        const html = await fetch(`${base}/terms.html`, { method });
        expect(html.status, mode).toBe(200);
        expect(await html.text(), mode).toBe(method === 'HEAD' ? '' : 'public file');
      }
    },
  );
  it('answers 404 for a missing file in the assets folder beside a catch-all page', async () => {
    for (const { base, mode } of servers) {
      const missing = await fetch(`${base}/assets/gone.js`, { redirect: 'manual' });
      expect(missing.status, mode).toBe(404);
      await missing.text();
      const page = await fetch(`${base}/other/v1.2`, { redirect: 'manual' });
      expect(page.status, mode).toBe(301);
    }
  });
  it('lets a page answer an image tag when no file has the URL', async () => {
    for (const { base, mode } of servers) {
      const image = await fetch(`${base}/og/ada.png`, { headers: { 'Sec-Fetch-Dest': 'image' } });
      expect(image.status, mode).toBe(200);
      expect(await image.text(), mode).toBe('image');
    }
  });
  it('gives the dev server the modules a page imports', async () => {
    const { base } = servers.find(({ mode }) => mode === 'dev')!;
    const module = await fetch(`${base}/pages/about.tsx`, {
      headers: { 'Sec-Fetch-Dest': 'script' },
      redirect: 'manual',
    });
    expect(module.status).toBe(200);
    expect(module.headers.get('Content-Type')).toContain('javascript');
    await module.text();
  });
  it('preserves catch-all parameters in actions and supports empty anonymous catch-alls', async () => {
    for (const { base, mode } of servers) {
      const action = await fetch(`${base}/files/guides/intro/`, {
        method: 'POST',
        headers: { Origin: base },
      });
      expect(action.status, mode).toBe(200);
      expect(await action.json(), mode).toEqual({ value: 'guides/intro' });
      const page = await fetch(`${base}/wild/`);
      expect(page.status, mode).toBe(200);
      expect(await page.text(), mode).toContain('<h1>Anonymous route</h1>');
    }
  });
});
