import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import type { Plugin } from 'vite';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

type HookWithHandler<T> = { handler: T };
type LoadHook = (id: string) => Promise<string | undefined> | string | undefined;
type PagesPluginHooks = {
  buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
  load?: LoadHook | HookWithHandler<LoadHook>;
};
type Renderer = {
  renderPage: (
    pageObj: Record<string, unknown>,
    assetTags: Record<string, string>,
    requestUrl: string,
    // The runtime passes Hono's request; the renderer reads its `raw` Request.
    request: { raw: Request },
  ) => Promise<ReadableStream<Uint8Array>>;
};

function handler<T>(hook: T | HookWithHandler<T> | undefined): T {
  if (hook && typeof hook === 'object' && 'handler' in hook) {
    return hook.handler;
  }
  if (hook === undefined) {
    throw new Error('Expected Vite hook handler.');
  }
  return hook;
}

// A finished boundary large enough for React's default 12.8KB chunk size to outline it.
const CONTENT = 'x'.repeat(14_000);
const PAGE = `import { Suspense } from 'react';
export default function Home() {
  return (
    <main>
      <Suspense fallback={<p>Loading</p>}>
        <p id="post">{${JSON.stringify(CONTENT)}}</p>
      </Suspense>
    </main>
  );
}
`;

async function renderHome(options?: { progressiveChunkSize?: number }): Promise<string> {
  const root = await createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    '.tmp-chunk-size-',
  );
  onTestFinished(async () => await rm(root, { recursive: true, force: true }));
  const pagesDir = join(root, 'pages');
  await mkdir(pagesDir, { recursive: true });
  await writeFile(join(pagesDir, 'index.tsx'), PAGE);

  // The renderer the build ships, so the test sees the options it really passes to React.
  const pages = pagesPlugin(pagesDir, options) as PagesPluginHooks;
  await handler(pages.buildStart).call({});
  const rendererCode = await handler(pages.load)('\0virtual:void-pages-renderer');
  const renderer: Plugin = {
    name: 'test-renderer',
    resolveId: (id) => (id === 'virtual:test-renderer' ? '\0virtual:test-renderer' : undefined),
    load: (id) => (id === '\0virtual:test-renderer' ? rendererCode : undefined),
  };
  const server = await createServer({
    root,
    configFile: false,
    cacheDir: join(root, '.vite'),
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    plugins: [react(), renderer],
  });
  onTestFinished(() => server.close());
  const { renderPage } = (await server.ssrLoadModule('virtual:test-renderer')) as Renderer;
  const page = { component: 'index', props: {}, url: '/', params: {}, query: {}, shared: {} };
  const url = 'http://localhost/';
  const stream = await renderPage(page, { css: '', preloads: '', body: '' }, url, {
    raw: new Request(url),
  });
  return new Response(stream).text();
}

it('keeps finished boundaries inline by default', async () => {
  const html = await renderHome();
  expect(html.includes(`<!--$--><p id="post">${CONTENT}</p><!--/$-->`), 'inline').toBe(true);
  expect(html).not.toContain('$RC(');
});

it('passes progressiveChunkSize to React', async () => {
  const html = await renderHome({ progressiveChunkSize: 12_800 });
  expect(html).toContain('<!--$?--><template id="B:0"></template><p>Loading</p>');
  expect(html).toContain('$RC(');
});
