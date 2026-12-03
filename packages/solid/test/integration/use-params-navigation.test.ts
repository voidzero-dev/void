import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import solid from 'vite-plugin-solid';
import { expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { imagePlugin } from '../../../void/src/plugin-image.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const PAGE = `import { Link, useParams } from "@void/solid";
export default function Post(props) {
  const params = useParams();
  return <main>
    <h1 id="title">{props.title}</h1>
    <p id="slug">{params.slug}</p>
    <Link href="/posts/b">Post b</Link>
    <Link href="/about">About</Link>
  </main>;
}`;

const LAYOUT = `import { Link, useLinkStatus, usePageQuery, useParams, useRouter } from "@void/solid";
import { Show, createEffect, createSignal } from "solid-js";
function Mounted() {
  window.linkChildMounts = (window.linkChildMounts ?? 0) + 1;
  return <span>Post a</span>;
}
export default function Layout(props) {
  const params = useParams();
  const query = usePageQuery();
  const router = useRouter();
  const status = useLinkStatus(() => params.slug ? "/posts/b" : "/about");
  const [observed, setObserved] = createSignal([]);
  const [refreshes, setRefreshes] = createSignal(0);
  const [statusRuns, setStatusRuns] = createSignal([]);
  createEffect(() => {
    const slug = params.slug;
    setObserved(values => [...values, slug ?? null]);
  });
  createEffect(() => {
    const { current, active, pending } = status();
    setStatusRuns(runs => [...runs, [current, active, pending].map(Number).join("")]);
  });
  return <div>
    <output id="link-current">{String(status().current)}</output>
    <Link href="/posts" activeMatch="prefix">{({ active }) => active ? "Posts section" : "Other section"}</Link>
    <Link href="/posts/a"><Show when={true}><Mounted /></Show></Link>
    <p id="layout-slug">{params.slug}</p>
    <output id="query-key-type">{typeof query.hasOwnProperty}</output>
    <output id="observed-slugs">{JSON.stringify(observed())}</output>
    <output id="status-runs">{JSON.stringify(statusRuns())}</output>
    <button onClick={async () => {
      await router.refresh();
      setRefreshes(count => count + 1);
    }}>Refresh page</button>
    <output id="refreshes">{refreshes()}</output>
    {props.children}
  </div>;
}`;

function pageData(slug: string | null) {
  return {
    component: slug === null ? 'about' : 'posts/[slug]',
    props: { title: slug === null ? 'About' : `Post ${slug}` },
    params: slug === null ? {} : { slug },
    shared: {},
    query: slug === 'b' ? { hasOwnProperty: 'next' } : {},
    url: slug === null ? '/about' : `/posts/${slug}`,
  };
}

// The document a Void Worker sends for a client-rendered page. It boots the real
// generated pages client, which then fetches pageData() as JSON on a Link navigation.
function clientDocument(slug: string | null): string {
  return `<!doctype html>
<script id="__VOID_PAGE_DATA__" type="application/json">${JSON.stringify(pageData(slug))}</script>
<div id="app" data-void-ssr="false"></div>
<script type="module" src="/@id/__x00__virtual:void-pages-client"></script>`;
}

it('keeps useParams reactive without notifying unchanged values', async () => {
  const root = createPackageFixtureDir(join(import.meta.dirname, '../..'), '.tmp-use-params-');
  const pages = join(root, 'pages');
  mkdirSync(join(pages, 'posts'), { recursive: true });
  writeFileSync(join(pages, 'layout.tsx'), LAYOUT);
  writeFileSync(join(pages, 'posts', '[slug].tsx'), PAGE);
  writeFileSync(join(pages, 'about.tsx'), PAGE);

  const browser = await chromium.launch();
  const server = await createServer({
    root,
    configFile: false,
    cacheDir: join(root, '.vite'),
    logLevel: 'silent',
    appType: 'custom',
    server: { port: 0, host: '127.0.0.1' },
    resolve: {
      alias: [
        {
          find: /^@void\/solid$/,
          replacement: join(import.meta.dirname, '../../src/runtime/index.ts'),
        },
      ],
    },
    plugins: [
      solid(),
      pagesPlugin(pages, { root }),
      // As `voidPlugin()` does: the browser gets the client entry of `void/image`.
      imagePlugin(root, { images: undefined, configFile: 'void.config.ts' }),
      {
        name: 'test:void-page-responses',
        configureServer(viteServer) {
          viteServer.middlewares.use((req, res, next) => {
            const slug = /^\/posts\/(\w+)$/.exec(req.url ?? '')?.[1] ?? null;
            if (slug === null && req.url !== '/about') {
              next();
              return;
            }
            if (req.headers['x-voidpages']) {
              res.setHeader('Content-Type', 'application/json');
              res.setHeader('X-VoidPages', 'true');
              res.end(JSON.stringify(pageData(slug)));
              return;
            }
            res.setHeader('Content-Type', 'text/html');
            res.end(clientDocument(slug));
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    const page = await browser.newPage();
    await page.goto(`${server.resolvedUrls!.local[0]}posts/a`);
    await page.waitForSelector('#app[data-hydrated="true"]');
    expect(await page.textContent('#slug')).toBe('a');
    expect(await page.textContent('#layout-slug')).toBe('a');
    expect(await page.textContent('#query-key-type')).toBe('function');
    expect(await page.textContent('#link-current')).toBe('false');
    expect(await page.textContent('a[href="/posts"]')).toBe('Posts section');

    // A full reload would also render "b", so check that the document survives.
    await page.evaluate(() => {
      document.documentElement.dataset.sameDocument = 'true';
    });
    await page.click('a[href="/posts/b"]');
    await page.waitForFunction(() => document.getElementById('title')?.textContent === 'Post b');
    expect(await page.textContent('#slug')).toBe('b');
    expect(await page.textContent('#layout-slug')).toBe('b');
    expect(await page.textContent('#query-key-type')).toBe('string');
    expect(await page.textContent('#link-current')).toBe('true');
    expect(await page.textContent('#observed-slugs')).toBe('["a","b"]');

    // A refresh commits a new page response, but unchanged params must not
    // rerun effects in persistent layouts (which could trigger more refreshes).
    await page.getByRole('button', { name: 'Refresh page' }).click();
    await page.waitForFunction(() => document.getElementById('refreshes')?.textContent === '1');
    expect(await page.textContent('#observed-slugs')).toBe('["a","b"]');

    await page.click('a[href="/about"]');
    await page.waitForFunction(() => document.getElementById('title')?.textContent === 'About');
    expect(await page.textContent('#layout-slug')).toBe('');
    expect(await page.textContent('#link-current')).toBe('true');
    expect(await page.textContent('a[href="/posts"]')).toBe('Other section');
    expect(await page.textContent('#observed-slugs')).toBe('["a","b",null]');

    await page.goBack();
    await page.waitForFunction(() => document.getElementById('title')?.textContent === 'Post b');
    expect(await page.textContent('#slug')).toBe('b');
    expect(await page.textContent('#layout-slug')).toBe('b');
    expect(await page.textContent('#observed-slugs')).toBe('["a","b",null,"b"]');
    expect(await page.getAttribute('html', 'data-same-document')).toBe('true');

    // Status memos compare by value, so effects never rerun for an unchanged status.
    const statusRuns: Array<string> = JSON.parse((await page.textContent('#status-runs')) ?? '[]');
    expect(statusRuns.length).toBeGreaterThan(1);
    expect(statusRuns.filter((run, index) => run === statusRuns[index - 1])).toEqual([]);
    // A child that is not a render function, such as <Show>, survives status changes.
    expect(
      await page.evaluate(() => (window as unknown as { linkChildMounts: number }).linkChildMounts),
    ).toBe(1);
  } finally {
    await server.close();
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});
