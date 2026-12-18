import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { loadPagesRenderer, requestStreamingCspPage } from '../../../../test/pages-csp-contract.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

// A workspace package that installs React 19.0.0, the oldest version the adapter supports.
const REACT_19_0 = join(import.meta.dirname, '../../../../test/fixtures/react-19-0');

// The boundary is still pending when the shell flushes, so React reveals it later with an
// inline script that must carry the nonce.
const PAGE = `import { Suspense, use, version } from 'react';
let ready: Promise<string> | undefined;
function Later() {
  ready ??= new Promise((resolve) => setTimeout(() => resolve('Ready'), 100));
  return <p id="later">{use(ready)}</p>;
}
export default function Home() {
  return (
    <main>
      <p id="react-version">{version}</p>
      <Suspense fallback={<p id="later">loading</p>}>
        <Later />
      </Suspense>
    </main>
  );
}
`;

let root: string;
let renderer: Awaited<ReturnType<typeof loadPagesRenderer>> | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  root = await createPackageFixtureDir(REACT_19_0, '.tmp-react-19-0-');
  renderer = await loadPagesRenderer({
    root,
    mode: 'production',
    files: { 'pages/index.tsx': PAGE },
    pagesPlugin,
    vite: {
      // Bundle the adapter so its react-dom import resolves to the fixture's React 19.0, not
      // the workspace's newer copy beside the adapter. Resolve it as a Worker would: React
      // 19.0's Node build has no renderToReadableStream.
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: {
        noExternal: ['@void/react'],
        resolve: { conditions: ['workerd'], externalConditions: ['workerd'] },
      },
      plugins: [react()],
    },
  });
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await renderer?.close();
  await rm(root, { recursive: true, force: true });
});

it('reveals streamed Suspense content under a nonce policy on React 19.0', async () => {
  const { html, csp } = await requestStreamingCspPage(renderer!.renderPage);
  expect(html).toContain('<p id="react-version">19.0.0</p>');
  // React streamed the boundary and its reveal script rather than inlining it.
  expect(html).toContain('$RC(');

  const page = await browser!.newPage();
  const violations: Array<string> = [];
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) {
      violations.push(message.text());
    }
  });
  await page.route('http://csp.test/**', (route) =>
    new URL(route.request().url()).pathname === '/'
      ? route.fulfill({
          contentType: 'text/html',
          headers: { 'Content-Security-Policy': csp },
          body: html,
        })
      : route.fulfill({ status: 404 }),
  );
  await page.goto('http://csp.test/');
  await expect.poll(() => page.textContent('#later')).toBe('Ready');
  expect(violations).toEqual([]);
  await page.close();
});
