import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { describe, expect, it, beforeAll, afterAll } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';
import {
  assertPagesClientBuild,
  registerSharedClientTests,
  registerSharedDevSsrTest,
} from '../../../../test/pages-client-contract.ts';
import {
  defineSharedIslandHmrTests,
  defineSharedIslandTests,
} from '../../../../test/pages-island-contract.ts';

type NavElement = HTMLElement & { __stamp?: number };

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
// Both server groups build and serve one isolated copy of the playground, never its source.
let fixture: IsolatedPlayground;
let DEV_BASE: string;
let PREVIEW_BASE: string;

let browser: Browser;

beforeAll(async () => {
  fixture = createIsolatedPlayground(ROOT, 'playground/svelte-pages');
  writeFileSync(
    join(fixture.root, 'pages/query-keys.svelte'),
    `<script>
import { usePageQuery, useRouter } from '@void/svelte';

const query = usePageQuery();
const router = useRouter();
</script>

<p id="query-keys">{Object.keys(query).join(',')}:{typeof query.hasOwnProperty}:{query.tag}</p>
<button onclick={() => router.visit('/query-keys?hasOwnProperty=next&tag=new', { preserveState: true })}>Update query</button>`,
  );
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  fixture?.cleanup();
});

function defineClientTests(getBase: () => string, coverage: 'smoke' | 'full' = 'full') {
  const clientSuite = coverage === 'smoke' ? describe : describe.concurrent;
  clientSuite('shared client behavior', () => registerClientTests(getBase, coverage));
}

function registerClientTests(getBase: () => string, coverage: 'smoke' | 'full') {
  const diagnostics = new WeakMap<Page, () => string>();
  registerSharedClientTests({ getBase, newPage, waitForHydration, coverage });
  if (coverage === 'smoke') {
    return;
  }

  let BASE: string;
  beforeAll(() => {
    BASE = getBase();
  });

  async function newPage(): Promise<Page> {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    diagnostics.set(page, collectBrowserDiagnostics(page));
    return page;
  }

  async function waitForHydration(page: Page) {
    try {
      await page.waitForSelector('#app[data-hydrated="true"]');
    } catch (error) {
      console.error(diagnostics.get(page)?.());
      throw error;
    }
  }

  it('layout persists across navigation', async () => {
    const page = await newPage();

    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);

      await page.evaluate(() => {
        document.querySelector<NavElement>('nav')!.__stamp = 1;
      });

      await page.click('a[href="/users"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );

      const stamp = await page.evaluate(() => document.querySelector<NavElement>('nav')?.__stamp);
      expect(stamp).toBe(1);

      const navText = await page.textContent('nav');
      expect(navText).toContain('Svelte Pages Demo');
    } finally {
      await page.context().close();
    }
  });
}

const IMAGE_FIXED_TAG =
  '<img alt="Void image test" data-testid="image-fixed" loading="lazy" width="640" height="320" ' +
  'decoding="async" data-nimg="1" style="color:transparent" ' +
  'srcset="/_void/image?url=%2Fvoid-image-test.png&amp;w=640&amp;q=75 1x, ' +
  '/_void/image?url=%2Fvoid-image-test.png&amp;w=1920&amp;q=75 2x" ' +
  'src="/_void/image?url=%2Fvoid-image-test.png&amp;w=1920&amp;q=75" ' +
  // Svelte records load/error events that fire before hydration and replays them.
  'onload="this.__e=event" onerror="this.__e=event"/>';
const IMAGE_PRELOAD_LINK =
  '<link rel="preload" as="image" imagesrcset="' +
  '/_void/image?url=%2Fvoid-image-test.png&amp;w=640&amp;q=75 1x, ' +
  '/_void/image?url=%2Fvoid-image-test.png&amp;w=1080&amp;q=75 2x"/>';
const IMAGE_ENDPOINT = '/_void/image?url=%2Fvoid-image-test.png&q=75';

function imageTag(html: string, testId: string): string {
  const tag = html.match(new RegExp(`<img [^>]*data-testid="${testId}"[^>]*>`))?.[0];
  expect(tag, `<img data-testid="${testId}">`).toBeDefined();
  return tag!;
}

/** The `/_void/image` URL of the `?image` import's 1x candidate, decoded from the SSR markup. */
function importedImageUrl(html: string): string {
  const srcset = imageTag(html, 'image-import').match(/ srcset="([^"]+)"/)?.[1] ?? '';
  return srcset.split(', ')[0].replace(/ 1x$/, '').replaceAll('&amp;', '&');
}

/**
 * `pages/image.svelte`: SSR markup, the `<svelte:head>` preload link and the
 * `/_void/image` endpoint, which resizes through the local Images binding.
 */
function registerImageTests(getBase: () => string, mode: 'dev' | 'preview') {
  it(`${mode}: Image renders next/image markup and a <head> preload link`, async () => {
    const res = await fetch(`${getBase()}/image`);
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(imageTag(html, 'image-fixed')).toBe(IMAGE_FIXED_TAG);
    // `preload` drops `loading` and adds one preload link to <head> for
    // both preloaded copies of the image.
    expect(imageTag(html, 'image-preload')).not.toContain('loading=');
    expect(imageTag(html, 'image-preload-again')).not.toContain('loading=');
    const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? '';
    expect(head).toContain(IMAGE_PRELOAD_LINK);
    expect(html.match(/<link rel="preload" as="image"/g)).toHaveLength(1);

    const fill = imageTag(html, 'image-fill');
    expect(fill).toContain('data-nimg="fill"');
    expect(fill).toContain('sizes="320px"');
    expect(fill).toContain('object-fit:cover;color:transparent"');
    expect(fill).toContain(
      'srcset="/_void/image?url=%2Fvoid-image-test.png&amp;w=32&amp;q=75 32w, ',
    );
    expect(fill).toContain('/_void/image?url=%2Fvoid-image-test.png&amp;w=3840&amp;q=75 3840w"');

    // `?image` supplies the intrinsic size; builds fingerprint the file name.
    const imported = imageTag(html, 'image-import');
    expect(imported).toContain('width="64" height="32"');
    expect(importedImageUrl(html)).toMatch(
      mode === 'dev'
        ? /^\/_void\/image\?url=%2Fassets%2Fvoid-image-import\.png&w=64&q=75$/
        : /^\/_void\/image\?url=%2Fassets%2Fvoid-image-import-[\w-]+\.png&w=64&q=75$/,
    );
  });

  it(`${mode}: /_void/image resizes, negotiates the format and rejects other widths`, async () => {
    const base = getBase();
    const cacheControl =
      mode === 'dev'
        ? 'public, max-age=0, must-revalidate'
        : 'public, max-age=14400, must-revalidate';

    const webp = await fetch(`${base}${IMAGE_ENDPOINT}&w=640`, {
      headers: { Accept: 'image/webp,*/*' },
    });
    expect(webp.status).toBe(200);
    expect(webp.headers.get('content-type')).toBe('image/webp');
    expect(webp.headers.get('vary')).toBe('Accept');
    expect(webp.headers.get('cache-control')).toBe(cacheControl);
    const webpBytes = Buffer.from(await webp.arrayBuffer());
    expect(webpBytes.subarray(8, 12).toString('latin1')).toBe('WEBP');

    // Without WebP in Accept the source format is kept; the PNG IHDR width is at byte 16.
    const png = await fetch(`${base}${IMAGE_ENDPOINT}&w=640`, { headers: { Accept: '*/*' } });
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(png.headers.get('cache-control')).toBe(cacheControl);
    expect(Buffer.from(await png.arrayBuffer()).readUInt32BE(16)).toBe(640);

    const rejected = await fetch(`${base}${IMAGE_ENDPOINT}&w=641`);
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toBe('"w" parameter (width) of 641 is not allowed');
  });

  it(`${mode}: Image hydrates and loads through /_void/image`, async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const problems: Array<string> = [];
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    page.on('console', (msg) => {
      const text = msg.text();
      if (
        msg.type() === 'error' ||
        text.includes('[svelte]') ||
        /hydrat/i.test(text) ||
        text.includes('Image with src')
      ) {
        problems.push(`console.${msg.type()}: ${text}`);
      }
    });

    try {
      await page.goto(`${getBase()}/image`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      // `complete` is also true after an error, which leaves `naturalWidth` at 0.
      await page.waitForFunction(() =>
        ['image-fixed', 'image-import'].every(
          (id) => document.querySelector<HTMLImageElement>(`[data-testid="${id}"]`)?.complete,
        ),
      );
      const images = await page.evaluate(() =>
        Object.fromEntries(
          ['image-fixed', 'image-import'].map((id) => {
            const img = document.querySelector<HTMLImageElement>(`[data-testid="${id}"]`)!;
            const current = new URL(img.currentSrc);
            return [
              id,
              {
                naturalWidth: img.naturalWidth,
                currentSrc: current.pathname + current.search,
                srcset: img.getAttribute('srcset'),
              },
            ];
          }),
        ),
      );
      // A 1x screen picks the 640w candidate, so the 1200px source was resized.
      expect(images['image-fixed']).toEqual({
        naturalWidth: 640,
        currentSrc: '/_void/image?url=%2Fvoid-image-test.png&w=640&q=75',
        srcset:
          '/_void/image?url=%2Fvoid-image-test.png&w=640&q=75 1x, ' +
          '/_void/image?url=%2Fvoid-image-test.png&w=1920&q=75 2x',
      });
      expect(images['image-import'].naturalWidth).toBe(64);
      expect(images['image-import'].currentSrc).toMatch(/^\/_void\/image\?url=%2Fassets%2F/);
      // Hydration keeps the single <svelte:head> preload link.
      const preloadLinks = () =>
        page
          .locator('head link[rel="preload"][as="image"]')
          .evaluateAll((links) => links.map((link) => link.getAttribute('imagesrcset')));
      const preloadSrcSet =
        '/_void/image?url=%2Fvoid-image-test.png&w=640&q=75 1x, ' +
        '/_void/image?url=%2Fvoid-image-test.png&w=1080&q=75 2x';
      expect(await preloadLinks()).toEqual([preloadSrcSet]);
      // When the image that rendered the link unmounts, its copy takes it over.
      await page.click('[data-testid="image-preload-hide"]');
      await page.waitForSelector('[data-testid="image-preload"]', { state: 'detached' });
      expect(await preloadLinks()).toEqual([preloadSrcSet]);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

describe('svelte-pages client (dev)', () => {
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    const server = await startServer(
      (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
      20_000,
    );
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  it('preserves new query keys inherited from Object.prototype after navigation', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${DEV_BASE}/query-keys`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await page.textContent('#query-keys')).toBe(':function:');
      await page.getByRole('button', { name: 'Update query' }).click();
      await page.waitForFunction(() =>
        document.querySelector('#query-keys')?.textContent?.endsWith(':new'),
      );
      expect(await page.textContent('#query-keys')).toBe('hasOwnProperty,tag:string:new');
    } finally {
      await page.context().close();
    }
  });

  registerSharedDevSsrTest({ getBase: () => DEV_BASE, framework: 'Svelte' });
  registerImageTests(() => DEV_BASE, 'dev');

  defineClientTests(() => DEV_BASE, 'smoke');
  defineSharedIslandTests(
    () => DEV_BASE,
    () => browser,
    { coverage: 'smoke' },
  );

  defineSharedIslandHmrTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    counterFile: () => join(fixture.root, 'pages/blog/_Counter.svelte'),
    islandFile: () => join(fixture.root, 'pages/blog/index.island.svelte'),
    hmrKeepsState: false,
  });
});

describe('svelte-pages client (preview)', { retry: 2 }, () => {
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    execFileSync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
    assertPagesClientBuild(fixture.root);

    const server = await startServer(
      (port) => (child = spawnFixtureServer(fixture.root, 'preview', port)),
      30_000,
    );
    PREVIEW_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  defineClientTests(() => PREVIEW_BASE);
  defineSharedIslandTests(
    () => PREVIEW_BASE,
    () => browser,
  );
  registerImageTests(() => PREVIEW_BASE, 'preview');

  it('preview: the build binds IMAGES and serves imported images as immutable', async () => {
    const wrangler = JSON.parse(
      readFileSync(join(ROOT, 'playground/svelte-pages/dist/ssr/wrangler.json'), 'utf-8'),
    ) as { images?: unknown };
    expect(wrangler.images).toEqual({ binding: 'IMAGES' });

    // The imported file is above Vite's inline limit, so it is a fingerprinted asset.
    const html = await (await fetch(`${PREVIEW_BASE}/image`)).text();
    const imported = await fetch(`${PREVIEW_BASE}${importedImageUrl(html)}`, {
      headers: { Accept: 'image/webp,*/*' },
    });
    expect(imported.status).toBe(200);
    expect(imported.headers.get('content-type')).toBe('image/webp');
    expect(imported.headers.get('cache-control')).toBe('public, max-age=315360000, immutable');
    const importedBytes = Buffer.from(await imported.arrayBuffer());
    expect(importedBytes.subarray(8, 12).toString('latin1')).toBe('WEBP');
  });
});
