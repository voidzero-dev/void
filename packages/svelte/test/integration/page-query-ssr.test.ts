import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';
import type { Plugin } from 'vite';
import { expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

type HookWithHandler<T> = { handler: T };
type LoadHook = (id: string) => Promise<string | undefined> | string | undefined;
type PagesPluginHooks = {
  buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
  config?: ((config: Record<string, unknown>, env: { command: 'build' }) => void) | object;
  load?: LoadHook | HookWithHandler<LoadHook>;
};
type Renderer = {
  renderPage: (
    pageObj: Record<string, unknown>,
    assetTags: Record<string, string>,
    requestUrl: string,
  ) => Promise<string>;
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

const PAGE = `<script>
  import { usePageQuery } from "@void/svelte";
  const query = usePageQuery();
</script>
<p id="status">status={query.status}</p>
`;

it('renders usePageQuery() on the server with the page query', async () => {
  const root = await createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    '.tmp-page-query-ssr-',
  );
  const pagesDir = join(root, 'pages');
  await mkdir(pagesDir, { recursive: true });
  await writeFile(join(pagesDir, 'index.svelte'), PAGE);

  // The renderer the build ships, so the test sees the props it really passes.
  const pages = pagesPlugin(pagesDir) as PagesPluginHooks;
  const config = handler(pages.config);
  if (typeof config === 'function') {
    config({}, { command: 'build' });
  }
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
    plugins: [svelte(), renderer],
  });
  try {
    const { renderPage } = (await server.ssrLoadModule('virtual:test-renderer')) as Renderer;
    const page = { component: 'index', props: {}, url: '/?status=paid', params: {} };
    const assets = { css: '', preloads: '', body: '' };
    const url = 'http://localhost/?status=paid';
    expect(await renderPage(page, assets, url)).toContain('<p id="status">status=paid</p>');
    expect(await renderPage({ ...page, query: { status: 'PAID' } }, assets, url)).toContain(
      '<p id="status">status=PAID</p>',
    );
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
