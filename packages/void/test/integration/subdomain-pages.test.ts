import { renameSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';
import { renderVoidConfig } from '../../src/config-write.ts';

const repository = join(import.meta.dirname, '../../../..');

const PAGES = {
  react: {
    file: '[...slug].tsx',
    source: (label: string) => `import { useState } from 'react';
export default function Page() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>${label} {count}</button>;
}
`,
  },
  solid: {
    file: '[...slug].tsx',
    source: (label: string) => `import { createSignal } from 'solid-js';
export default function Page() {
  const [count, setCount] = createSignal(0);
  return <button onClick={() => setCount(count() + 1)}>${label} {count()}</button>;
}
`,
  },
  svelte: {
    file: '[...slug].svelte',
    source: (label: string) => `<script>
  let count = $state(0);
</script>
<button onclick={() => count++}>${label} {count}</button>
`,
  },
  vue: {
    file: '[...slug].vue',
    source: (label: string) => `<script setup>
import { ref } from 'vue';
const count = ref(0);
</script>
<template><button @click="count++">${label} {{ count }}</button></template>
`,
  },
};

let browser: Browser;
beforeAll(async () => {
  browser = await launchPagesBrowser();
});
afterAll(() => browser.close());

async function createFixture(framework: keyof typeof PAGES) {
  const fixture = await createIsolatedPlayground(repository, `playground/${framework}-pages`);
  onTestFinished(fixture.cleanup);
  await rm(join(fixture.root, 'middleware'), { recursive: true, force: true });
  await writeFile(
    join(fixture.root, 'void.config.ts'),
    `import { defineConfig } from 'void/config';
export default defineConfig({
  routing: { subdomains: true },
  worker: { compatibility_date: '2026-02-24' },
});
`,
  );
  return fixture;
}

/** Opens a page, on a subdomain by default, and collects what the browser reports as an error. */
async function openTab(base: string, path: string, hostname = 'x7k2.localhost') {
  const tab = await browser.newPage();
  onTestFinished(() => tab.close());
  const failures: Array<string> = [];
  tab.on('console', (message) => {
    if (message.type() === 'error') {
      failures.push(message.text());
    }
  });
  const url = new URL(path, base);
  url.hostname = hostname;
  await tab.goto(url.href, { waitUntil: 'networkidle' });
  return { tab, failures };
}

/** Opens the catch-all page on a subdomain, uses it, then edits it. */
async function checkPage(framework: keyof typeof PAGES, server = '{}'): Promise<void> {
  const { file, source } = PAGES[framework];
  const fixture = await createFixture(framework);
  const page = join(fixture.root, 'pages', file);
  await writeFile(page, source('Count'));
  await writeFile(
    join(fixture.root, 'vite.shared.ts'),
    `export default (port: number) => (${server});\n`,
  );
  const config = join(fixture.root, 'vite.config.ts');
  const { base, child } = await startServer((port) => {
    // The options under test name the port of the dev server.
    const wrapped = `import { mergeConfig } from 'vite-plus';
import shared from './vite.shared.ts';
import app from './vite.app.ts';
export default mergeConfig(app, { server: shared(${port}) });
`;
    renameSync(config, join(fixture.root, 'vite.app.ts'));
    writeFileSync(config, wrapped);
    return spawnFixtureServer(fixture.root, 'dev', port);
  }, 60_000);
  onTestFinished(() => killChild(child));

  const { tab, failures } = await openTab(base, '/guide');
  const button = tab.getByRole('button');
  await button.click({ timeout: 10_000 });
  await expect.poll(() => button.textContent()).toMatch(/^Count\s*1$/);

  await writeFile(page, source('Edited'));
  await expect.poll(() => button.textContent(), { timeout: 20_000 }).toMatch(/^Edited/);
  expect(failures).toEqual([]);

  // Vite's client reloads the page once the dev server is back.
  await tab.evaluate(() => Object.assign(window, { beforeRestart: true }));
  await appendFile(join(fixture.root, 'vite.shared.ts'), '// Restarts the dev server.\n');
  await expect
    .poll(() => tab.evaluate(() => 'beforeRestart' in window).catch(() => true), {
      timeout: 20_000,
    })
    .toBe(false);
}

describe('a catch-all page on a subdomain in dev', () => {
  it.each(Object.keys(PAGES) as Array<keyof typeof PAGES>)(
    'hydrates and hot reloads with %s',
    { timeout: 120_000 },
    (framework) => checkPage(framework),
  );

  it.each([
    '{ hmr: { clientPort: port } }',
    "{ hmr: { path: '/custom-ws' } }",
    "{ hmr: { host: '127.0.0.1' } }",
    "{ hmr: { protocol: 'ws' } }",
    '{ hmr: { port } }',
    '{ hmr: { port: port + 1 } }',
  ])('hot reloads with server: %s', { timeout: 120_000 }, (server) => checkPage('react', server));
});

it("starts an index.html app below Vite's base in dev", { timeout: 120_000 }, async () => {
  const fixture = await createFixture('react');
  // The playground's own pages and routes.
  for (const path of ['db', 'pages', 'routes', 'src/live.ts']) {
    await rm(join(fixture.root, path), { recursive: true });
  }
  for (const [file, source] of Object.entries({
    'index.html': '<button></button><script type="module" src="/src/main.ts"></script>\n',
    'src/data.json': '{ "label": "Count" }\n',
    'src/note.txt': 'from text',
    'src/main.css': 'button { color: rgb(1, 2, 3); }\n',
    'src/main.ts': `import data from './data.json';
import note from './note.txt?raw';
import './main.css';
const button = document.querySelector('button')!;
let count = 0;
const show = () => (button.textContent = \`\${data.label} \${note} \${count++}\`);
button.onclick = show;
show();
`,
    'vite.config.ts': `import { voidPlugin } from 'void';
export default { base: '/app/', plugins: [voidPlugin()] };
`,
  })) {
    await writeFile(join(fixture.root, file), source);
  }
  const { base, child } = await startServer(
    (port) => spawnFixtureServer(fixture.root, 'dev', port),
    60_000,
  );
  onTestFinished(() => killChild(child));
  for (const host of ['localhost', 'x7k2.localhost']) {
    for (const path of ['/app/', '/app/deep/link']) {
      const { tab, failures } = await openTab(base, path, host);
      const button = tab.getByRole('button');
      await button.click({ timeout: 10_000 });
      await expect.poll(() => button.textContent()).toBe('Count from text 1');
      expect(await button.evaluate((element) => getComputedStyle(element).color), host).toBe(
        'rgb(1, 2, 3)',
      );
      expect(failures, host + path).toEqual([]);
    }
  }
});

describe('a sign-in check in dev', () => {
  it.each([
    ['a page beside it', {}],
    ['a page that matches every path', { 'pages/[...slug].tsx': PAGES.react.source('Any') }],
    ['Node.js as its target', { 'void.config.ts': renderVoidConfig({ target: 'node' }) }],
  ])(
    'redirects to a login page that hydrates, also when it is reloaded, with %s',
    { timeout: 120_000 },
    async (_name, files) => {
      const fixture = await createFixture('react');
      // The playground's own pages and routes need Cloudflare.
      for (const path of ['db', 'pages', 'routes', 'src/live.ts']) {
        await rm(join(fixture.root, path), { recursive: true });
      }
      await mkdir(join(fixture.root, 'pages'));
      await mkdir(join(fixture.root, 'middleware'));
      await writeFile(
        join(fixture.root, 'middleware/01.sign-in.ts'),
        `import { defineMiddleware } from 'void';

export const paths = ['/**', '!/assets/**'];

export default defineMiddleware((c, next) =>
  c.req.path === '/login' ? next() : c.redirect('/login'),
);
`,
      );
      // Middleware for a folder that has the login page's module, but not for the module.
      await writeFile(
        join(fixture.root, 'middleware/02.reports.ts'),
        `import { defineMiddleware } from 'void';

export const paths = ['/pages/reports/**'];

export default defineMiddleware((c) => c.text('no reports', 403));
`,
      );
      await writeFile(join(fixture.root, 'pages/login.css'), 'button { color: rgb(1, 2, 3); }\n');
      for (const [file, source] of Object.entries({
        ...files,
        'pages/login.tsx': `import './login.css';\n${PAGES.react.source('Sign in')}`,
      })) {
        await writeFile(join(fixture.root, file), source);
      }
      const { base, child } = await startServer(
        (port) => spawnFixtureServer(fixture.root, 'dev', port),
        60_000,
      );
      onTestFinished(() => killChild(child));

      // Subdomains are for apps on Cloudflare.
      const hosts = 'void.config.ts' in files ? ['localhost'] : ['localhost', 'x7k2.localhost'];
      for (const host of hosts) {
        const { tab, failures } = await openTab(base, '/', host);
        expect(new URL(tab.url()).pathname).toBe('/login');
        const checkLogin = async () => {
          const button = tab.getByRole('button', { name: 'Sign in' });
          await button.click({ timeout: 10_000 });
          await expect.poll(() => button.textContent()).toBe('Sign in 1');
          expect(await button.evaluate((element) => getComputedStyle(element).color)).toBe(
            'rgb(1, 2, 3)',
          );
          expect(failures).toEqual([]);
        };
        await checkLogin();
        // The browser then asks whether the modules that it has are still the same.
        await tab.reload({ waitUntil: 'networkidle' });
        await checkLogin();
      }
    },
  );
});
