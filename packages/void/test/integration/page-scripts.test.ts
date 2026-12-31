import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { dirname, join } from 'node:path';
import type { spawn } from 'cross-spawn';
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
import { ACCESS_IDENTITY_BINDING } from '../../../edge/src/access.ts';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

/** A page that needs its script, a module and a style of the app, and two that a plugin makes up. */
const counter = (label: string, source: string) => `import { useState } from 'react';
import '${source}/button.css';
import '${source}/button.made.css';
import { step } from '${source}/step.js';
import { made } from '${source}/step.made.js';
export default function Page() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + step * made)}>${label} {count}</button>;
}
`;

const page = (label: string) => `export default function Page() { return <p>${label}</p>; }\n`;

const sources: Record<string, string> = {
  'pages/[...slug].tsx': counter('Root', '../src'),
  'pages/[...slug].server.ts': `export const action = (c) => c.json({ method: c.req.method });\n`,
  'pages/docs/[...slug].tsx': counter('Docs', '../../src'),
  'pages/docs/[...slug].server.ts': `export const loader = (c) =>
  ['guide', 'v1.2'].includes(c.req.param('slug')) ? {} : c.notFound();
export const action = (c) => c.json({ acted: true });
`,
  'pages/og/[name].tsx': counter('Image', '../../src'),
  'pages/og/[name].server.ts': `export const loader = () =>
  new Response('image', { headers: { 'Content-Type': 'image/png' } });
`,
  'pages/_not-found.tsx': 'export default function Page() { return <h1>Nothing here</h1>; }',
  'pages/login.tsx': counter('Login', '../src'),
  'src/step.js': 'export const step = 1;',
  'src/button.css': 'button { color: rgb(1, 2, 3); }',
  'public/robots.txt': 'public file',
  'public/clip.mp4': 'video',
  // Two pages match this one.
  'public/docs/clip.mp4': 'video',
  // Reports each read of the video by the dev server. Vite streams it, and Void's Node server doesn't.
  'report-reads.mjs': `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
for (const [module, name] of [[fs, 'createReadStream'], [fs.promises, 'open']]) {
  const read = module[name];
  module[name] = (file, ...options) => {
    if (String(file).endsWith('clip.mp4')) console.log('READ clip.mp4');
    return read(file, ...options);
  };
}
syncBuiltinESMExports();
`,
  'middleware/01.sign-in.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.header('X-Signed-Out') && c.isPageRequest() && c.req.path !== '/login') {
    return c.redirect('/login');
  }
  await next();
  if (c.req.header('X-Ask-Again')) {
    await c.res.text();
    c.res = await c.notFound();
  }
});
`,
};

/** `fetch()` sets `Sec-Fetch-Mode` itself. */
function getAs(
  url: string,
  kind: string,
  mode: string,
): Promise<{ status: number | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    get(url, { headers: { 'Sec-Fetch-Dest': kind, 'Sec-Fetch-Mode': mode } }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, text }));
    }).on('error', reject);
  });
}

/** `platform` is the build that `void deploy` uploads to a Void platform. */
const targets = ['cloudflare', 'platform', 'node'] as const;

describe.each(targets)('scripts beside catch-all pages on %s', (target) => {
  const build = {
    cloudflare: `environments: { client: { build: { assetsDir: 'bundles/js' } } }`,
    platform: `build: {}`,
    node: `build: { assetsDir: './static' }`,
  }[target];
  const assets = { cloudflare: 'bundles/js', platform: 'assets', node: 'static' }[target];
  let fixture: IsolatedPlayground;
  const servers: Array<{ mode: 'dev' | 'production'; base: string; output: () => string }> = [];
  const children: Array<ReturnType<typeof spawn>> = [];

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(repository, 'playground/node-app');
    const write = async (file: string, content: string) => {
      await mkdir(dirname(join(fixture.root, file)), { recursive: true });
      await writeFile(join(fixture.root, file), content);
    };
    await write(
      'void.config.ts',
      renderVoidConfig({
        ...readConfig(fixture.root),
        target: target === 'node' ? 'node' : 'cloudflare',
        // A platform sets this binding. The app then keeps its signals for the router.
        ...(target === 'platform' && {
          cloudflare: { vars: { [ACCESS_IDENTITY_BINDING]: '0' } },
        }),
      }),
    );
    await write(
      'vite.config.ts',
      `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
// Makes up modules in src/ that no file has, as plugins for CSS in TypeScript do.
const made = {
  name: 'made',
  enforce: 'pre',
  resolveId: (id) =>
    id.includes('.made.') ? import.meta.dirname + '/src/' + id.split('/').pop() : undefined,
  load: (id) =>
    id.endsWith('.made.css')
      ? 'button { cursor: wait }'
      : id.endsWith('.made.js')
        ? 'export const made = 1;'
        : undefined,
};
export default defineConfig({
  ${build},
  plugins: [made, voidPlugin(), voidReact()],
});
`,
    );
    const files = {
      ...sources,
      // Vite adds this extension when it looks for a file at `/docs/v1.2`.
      'docs/v1.2.json': '{}\n',
      'routes/uploads/[name].ts': "export const POST = (c) => c.text('saved');\n",
      'uploads/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
      NOTICE: 'free to use\n',
      // A page that is itself in the assets folder.
      [`pages/${assets}/notes/[file].tsx`]: page('Note'),
      [`pages/${assets}/notes/[file].server.ts`]: sources['pages/[...slug].server.ts'],
    };
    await Promise.all(
      Object.entries(files).map(async ([file, source]) => {
        await write(file, source);
      }),
    );
    await execFileAsync('vp', ['build'], {
      cwd: fixture.root,
      stdio: 'pipe',
      timeout: 60_000,
      env: { ...process.env, VOID_DEPLOY_PROJECT_ID: target === 'platform' ? 'test' : undefined },
    });
    for (const mode of target === 'platform'
      ? (['production'] as const)
      : (['dev', 'production'] as const)) {
      const server = await startServer((port) => {
        const built = target === 'node' && mode === 'production';
        const child = spawnTestServer(
          built ? process.execPath : 'vp',
          built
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
            env: {
              ...process.env,
              VOID_INSPECTOR_PORT: 'false',
              PORT: String(port),
              ...(mode === 'dev' && { NODE_OPTIONS: '--import=./report-reads.mjs' }),
            },
          },
        );
        children.push(child);
        return child;
      }, 30_000);
      servers.push({ mode, base: server.base, output: server.output });
    }
  }, 120_000);

  afterAll(async () => {
    for (const child of children) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('serves every built script and hydrates the page', async () => {
    const folder = join(fixture.root, 'dist/client', assets);
    const production = servers.find(({ mode }) => mode === 'production')!;
    const scripts = (await readdir(folder)).filter((file) => file.endsWith('.js'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      const response = await fetch(`${production.base}/${assets}/${encodeURIComponent(script)}`);
      expect(response.status, script).toBe(200);
      expect(response.headers.get('Content-Type'), script).toContain('javascript');
      expect(await response.text(), script).toBe(await readFile(join(folder, script), 'utf8'));
    }
    const browser = await chromium.launch();
    try {
      for (const { mode, base } of servers) {
        for (const [path, label] of [
          ['guide', 'Root'],
          ['docs/guide', 'Docs'],
        ]) {
          const tab = await browser.newPage();
          await tab.goto(`${base}/${path}`, { waitUntil: 'networkidle' });
          const button = tab.getByRole('button', { name: label });
          await button.click({ timeout: 10_000 });
          await expect.poll(() => button.textContent(), { message: mode }).toBe(`${label} 1`);
          const style = await button.evaluate((element) => {
            const { color, cursor } = getComputedStyle(element);
            return { color, cursor };
          });
          expect(style, mode).toEqual({ color: 'rgb(1, 2, 3)', cursor: 'wait' });
          await tab.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('answers 404 for a missing script', async () => {
    for (const { mode, base } of servers) {
      const missing = await fetch(`${base}/${assets}/gone.js`);
      expect(missing.status, mode).toBe(404);
      expect(await missing.text(), mode).not.toContain('<button');
      if (target === 'platform') {
        // The router then looks for the file in recent versions.
        expect(missing.headers.get('X-Void-Asset-Miss')).toBe('1');
      }
    }
  });

  it('leaves the scripts of the sign-in page out of page requests', async () => {
    const { base } = servers.find(({ mode }) => mode === 'production')!;
    const signedOut = { headers: { 'X-Signed-Out': '1' }, redirect: 'manual' } as const;
    expect((await fetch(`${base}/guide`, signedOut)).status).toBe(302);
    const login = await (await fetch(`${base}/login`, signedOut)).text();
    const [, script] = /<script[^>]+src="([^"]+)"/.exec(login)!;
    const response = await fetch(base + script, signedOut);
    expect(response.status).toBe(200);
    await response.text();
  });

  it('tells middleware that a page answers a URL with an extension', async () => {
    for (const { mode, base } of servers) {
      const ask = (path: string, kind: string) =>
        fetch(`${base}/${path}`, {
          headers: { 'X-Signed-Out': '1', 'Sec-Fetch-Dest': kind },
          redirect: 'manual',
        });
      for (const [path, kind] of [
        ['docs/v1.2', 'empty'],
        ['og/ada.png', 'image'],
        ['og/ada.js', 'script'],
      ]) {
        const page = await ask(path, kind);
        await page.text();
        expect([page.status, page.headers.get('Location')], `${mode}: ${path}`).toEqual([
          302,
          '/login',
        ]);
      }
      const file = await ask('robots.txt', 'empty');
      expect([file.status, await file.text()], mode).toEqual([200, 'public file']);
      if (mode === 'dev') {
        for (const path of ['src/step.js', 'src/button.css']) {
          const module = await ask(path, 'script');
          expect(module.headers.get('Content-Type'), path).toContain('text/javascript');
          await module.text();
        }
      }
    }
  });

  it('lets a page answer an image tag when no file has the URL', async () => {
    // The queries are the ones that Vite gives a meaning, which don't say that there is a file.
    const queries = [
      '',
      'import',
      'import=',
      'import=x',
      'url',
      'raw',
      'inline',
      'worker',
      't=1',
      'v=1',
    ];
    for (const { mode, base } of servers) {
      for (const [path, kind] of [
        ['og/ada.png', 'image'],
        ['og/ada.js', 'script'],
        ['og/ada.txt', 'script'],
      ]) {
        for (const query of queries) {
          const url = `${base}/${path}?${query}`;
          const image = await fetch(url, { headers: { 'Sec-Fetch-Dest': kind } });
          expect(image.status, `${mode}: ${kind} ${url}`).toBe(200);
          expect(await image.text(), `${mode}: ${kind} ${url}`).toBe('image');
        }
      }
    }
  });

  it('gives a page its own requests on a dev server without fetch metadata', async () => {
    // Over plain HTTP on another host, the browser sends only the referring page.
    for (const { mode, base } of servers) {
      const headers = { Referer: `${base}/guide`, Origin: base };
      const data = await fetch(`${base}/docs/v1.2`, { headers });
      expect(await data.text(), mode).toContain('<button>Docs');
      const action = await fetch(`${base}/docs/v1.2`, { method: 'POST', headers });
      expect(await action.json(), mode).toEqual({ acted: true });
    }
  });

  it('renders the not-found page for a query that names an import', async () => {
    for (const { mode, base } of servers) {
      for (const query of ['?import', '?import=', '?import=csv']) {
        const missing = await fetch(`${base}/docs/gone${query}`);
        expect(missing.status, `${mode}: ${query}`).toBe(404);
        expect(await missing.text(), `${mode}: ${query}`).toContain('Nothing here');
      }
      const data = await fetch(`${base}/docs/gone?import`, {
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      await data.text();
      expect(data.headers.get('X-VoidPages'), mode).toBe('true');
    }
  });

  it("keeps a page's actions in the assets folder", async () => {
    for (const { mode, base } of servers) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const action = await fetch(`${base}/${assets}/notes/note.md`, {
          method,
          headers: { Origin: base },
        });
        expect(action.status, `${mode}: ${method}`).toBe(200);
        expect(await action.json(), `${mode}: ${method}`).toEqual({ method });
      }
    }
  });

  it('answers a path in the assets folder only from a page inside it', async () => {
    for (const { mode, base } of servers) {
      const draft = await fetch(`${base}/${assets}/.draft/edit`);
      expect(draft.status, mode).toBe(404);
      await draft.text();
    }
  });

  it.runIf(target === 'cloudflare')(
    'leaves only the folder that the client build uses',
    async () => {
      for (const { mode, base } of servers) {
        const page = await fetch(`${base}/assets/v1.2`);
        expect(page.status, mode).toBe(200);
        expect(await page.text(), mode).toContain('<button>Root');
      }
    },
  );

  it.runIf(target !== 'platform')('looks once for a file that two pages match in dev', async () => {
    const { base, output } = servers.find(({ mode }) => mode === 'dev')!;
    const reads = () => output().split('READ clip.mp4').length - 1;
    for (const path of ['clip.mp4', 'docs/clip.mp4']) {
      const before = reads();
      const video = await fetch(`${base}/${path}`, { headers: { 'Sec-Fetch-Dest': 'video' } });
      expect(await video.text(), path).toBe('video');
      await expect.poll(reads, { message: path }).toBeGreaterThan(before);
      expect(reads() - before, path).toBe(1);
    }
  });

  it.runIf(target !== 'platform')(
    'keeps the refusal of middleware that read the file first in dev',
    async () => {
      const { base } = servers.find(({ mode }) => mode === 'dev')!;
      const video = await fetch(`${base}/clip.mp4`, {
        headers: { 'Sec-Fetch-Dest': 'video', 'X-Ask-Again': '1' },
      });
      expect(video.status).toBe(404);
      expect(await video.text()).not.toBe('video');
    },
  );

  it('answers with a page beside a file that has its URL and one more extension', async () => {
    const requests: Array<Record<string, string>> = [
      { 'Sec-Fetch-Dest': 'empty' },
      { 'Sec-Fetch-Dest': 'image' },
      // From another computer on plain HTTP, the browser doesn't say what it loads.
      { Host: '192.0.2.1' },
    ];
    for (const { mode, base } of servers) {
      for (const headers of requests) {
        const response = await fetch(`${base}/docs/v1.2`, { headers });
        const asked = `${mode}: ${JSON.stringify(headers)}`;
        expect(response.status, asked).toBe(200);
        expect(await response.text(), asked).toContain('<button>Docs');
      }
    }
  });

  it('serves files that a page loads beside a route that only answers POST', async () => {
    for (const { base } of servers.filter(({ mode }) => mode === 'dev')) {
      const logo = `${base}/uploads/logo.svg`;
      const image = await fetch(logo, { headers: { 'Sec-Fetch-Dest': 'image' } });
      expect(image.headers.get('Content-Type')).toBe('image/svg+xml');
      expect(await (await fetch(logo, { method: 'POST' })).text()).toBe('saved');
      // `import notice from '../NOTICE?raw'`, whose URL has no extension.
      const { status, text } = await getAs(`${base}/NOTICE?import&raw`, 'script', 'cors');
      expect([status, text]).toEqual([200, expect.stringContaining('export default "free to use')]);
    }
  });

  it('keeps every other URL with an extension on the page', async () => {
    for (const { mode, base } of servers) {
      for (const [path, label] of [
        ['docs/v1.2', 'Docs'],
        ['missing.txt', 'Root'],
        ['src/step.js', 'Root'],
      ]) {
        const response = await fetch(`${base}/${path}`);
        expect(response.status, `${mode}: ${path}`).toBe(200);
        expect(await response.text(), `${mode}: ${path}`).toContain(`<button>${label}`);
      }
      const data = await fetch(`${base}/docs/v1.2`, {
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      expect(await data.text(), mode).toContain('docs/');
      expect(data.headers.get('X-VoidPages'), mode).toBe('true');
    }
  });
});
