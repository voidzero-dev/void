import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { assert, beforeAll, describe, expect, it } from 'vite-plus/test';
import { waitForIslandsHydrated } from './browser-helpers.ts';
import { waitForServer } from './integration-helpers.ts';

type HmrWindow = Window & { __hmr_marker?: boolean };

/** Keep independent island coverage for every adapter without copying the tests. */
export function defineSharedIslandTests(
  getBase: () => string,
  getBrowser: () => Browser,
  options: {
    waitForValidation?: (page: Page) => Promise<unknown>;
    coverage?: 'smoke' | 'full';
  } = {},
): void {
  describe.concurrent('shared island behavior', () =>
    registerIslandTests(
      getBase,
      getBrowser,
      options.waitForValidation ??
        ((page) =>
          page.waitForFunction(() => document.body?.textContent?.includes('Title is required'))),
      options.coverage ?? 'full',
    ));
}

function registerIslandTests(
  getBase: () => string,
  getBrowser: () => Browser,
  waitForValidation: (page: Page) => Promise<unknown>,
  coverage: 'smoke' | 'full',
) {
  let BASE: string;
  beforeAll(() => {
    BASE = getBase();
  });

  async function newPage(): Promise<Page> {
    const context = await getBrowser().newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    return page;
  }

  it('island layouts leave links inactive without a router', async () => {
    const page = await newPage();
    try {
      const response = await page.goto(BASE + '/blog');
      assert(response, 'Expected an HTML response for the blog.');
      expect(response.status()).toBe(200);
      await waitForIslandsHydrated(page, 2);
      expect(await page.locator('nav a').count()).toBeGreaterThan(0);
      expect(await page.locator('nav a[aria-current], nav a[data-void-active]').count()).toBe(0);
    } finally {
      await page.context().close();
    }
  });

  it('island hydration and interaction: counter increments on click', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/blog');
      await waitForIslandsHydrated(page, 2);

      expect(await page.getByTestId('island-date').textContent()).toBe('2026-11-08T00:00:00.000Z');
      const countBefore = await page.textContent('[data-testid="count"]');
      expect(countBefore).toBe('Count: 0');

      await page.click("button:has-text('Increment')");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="count"]')?.textContent === 'Count: 1',
      );

      const countAfter = await page.textContent('[data-testid="count"]');
      expect(countAfter).toBe('Count: 1');
    } finally {
      await page.context().close();
    }
  });

  // The dev island check exercises loading and hydration as well as browser
  // interaction. The remaining scenarios run against each production build.
  if (coverage === 'smoke') {
    return;
  }

  it('island form: validation errors display', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/blog');
      await waitForIslandsHydrated(page, 2);

      await page.click('button:has-text("Add Post")');
      await waitForValidation(page);

      const text = await page.textContent('body');
      expect(text).toContain('Title is required');
      expect(text).toContain('Body is required');
    } finally {
      await page.context().close();
    }
  });

  it('island form: successful submission reloads page', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/blog');
      await waitForIslandsHydrated(page, 2);

      await page.fill('input:near(:text("Title:"))', 'New Post');
      await page.fill('textarea:near(:text("Body:"))', 'Some content');

      await page.click('button:has-text("Add Post")');
      await page.waitForFunction(() => document.body?.textContent?.includes('New Post'));

      const text = await page.textContent('body');
      expect(text).toContain('New Post');
    } finally {
      await page.context().close();
    }
  });

  it('cross-navigation: Inertia page to island page falls back to full navigation', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/');
      await page.waitForSelector('#app[data-hydrated="true"]');

      // Set SPA marker to detect full page reload
      await page.evaluate(() => {
        (window as Window & { __SPA_MARKER?: boolean }).__SPA_MARKER = true;
      });

      // Click Blog link (goes through Void Router visit)
      await page.click('a[href="/blog"]');
      await page.waitForFunction(() => document.querySelector('h1')?.textContent?.includes('Blog'));

      expect(page.url()).toBe(BASE + '/blog');

      // SPA marker should be gone — full page navigation happened
      const marker = await page.evaluate(
        () => (window as Window & { __SPA_MARKER?: boolean }).__SPA_MARKER,
      );
      expect(marker).toBeUndefined();

      await waitForIslandsHydrated(page, 2);
    } finally {
      await page.context().close();
    }
  });
}

/** Edit the playground's blog island files while its dev server runs. */
export function defineSharedIslandHmrTests({
  getBase,
  getBrowser,
  counterFile: getCounterFile,
  islandFile: getIslandFile,
  hmrKeepsState,
  prepareHmr,
  waitForHmr,
}: {
  getBase: () => string;
  getBrowser: () => Browser;
  /** Resolved when a case runs: the files live in a fixture copy created in `beforeAll`. */
  counterFile: () => string;
  islandFile: () => string;
  hmrKeepsState: boolean;
  /** Runs before the page loads. */
  prepareHmr?: (page: Page) => Promise<void>;
  /** Runs once the islands hydrate, before the edit. */
  waitForHmr?: (page: Page) => Promise<void>;
}): void {
  it('island component HMR updates without full page reload', { retry: 2 }, async () => {
    const base = getBase();
    const counterFile = getCounterFile();
    const original = readFileSync(counterFile, 'utf8');

    const context = await getBrowser().newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);

    try {
      await prepareHmr?.(page);
      await page.goto(`${base}/blog`);
      await waitForIslandsHydrated(page, 2);
      await waitForHmr?.(page);

      await page.click("button:has-text('Increment')");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="count"]')?.textContent === 'Count: 1',
      );

      // A full page reload drops this marker.
      await page.evaluate(() => {
        (window as HmrWindow).__hmr_marker = true;
      });

      writeFileSync(counterFile, original.replace('Count: ', 'Total: '));

      await page.waitForFunction(
        () => document.querySelector('[data-testid="count"]')?.textContent?.startsWith('Total:'),
        { timeout: 15_000 },
      );

      expect(await page.evaluate(() => (window as HmrWindow).__hmr_marker === true)).toBe(true);
      expect(await page.textContent('[data-testid="count"]')).toBe(
        hmrKeepsState ? 'Total: 1' : 'Total: 0',
      );
    } finally {
      await page.context().close();
      writeFileSync(counterFile, original);
      await waitForServer(`${base}/blog`, 10_000, { expectBody: 'Count:' });
    }
  });

  it('island file edit triggers reload with updated content', { retry: 2 }, async () => {
    const base = getBase();
    const islandFile = getIslandFile();
    const original = readFileSync(islandFile, 'utf8');

    try {
      const initialRes = await fetch(`${base}/blog`);
      expect(initialRes.status).toBe(200);
      expect(await initialRes.text()).toContain('<h1>Blog</h1>');

      writeFileSync(islandFile, original.replace('<h1>Blog</h1>', '<h1>Blog Updated</h1>'));

      // Every request while the edit lands must succeed.
      const start = Date.now();
      let updatedHtml = '';
      while (Date.now() - start < 10_000) {
        await new Promise((r) => {
          setTimeout(r, 100);
        });
        const res = await fetch(`${base}/blog`);
        expect(res.status).toBe(200);
        updatedHtml = await res.text();
        if (updatedHtml.includes('Blog Updated')) {
          break;
        }
      }

      expect(updatedHtml).toContain('<h1>Blog Updated</h1>');
      expect(updatedHtml).toContain('data-island=');
    } finally {
      writeFileSync(islandFile, original);
      await waitForServer(`${base}/blog`, 10_000, { expectBody: '<h1>Blog</h1>' });
    }
  });
}

type PrefetchHmrWindow = HmrWindow & { __userPrefetches?: Array<{ id: string; path: string }> };

/**
 * Editing a page's `prefetch` hot-updates the page, and the router calls the edited
 * `prefetch` on the next client navigation instead of the one it first imported.
 */
export function defineSharedPagePrefetchHmrTest({
  getBase,
  getBrowser,
  pageFile: getPageFile,
  prepareHmr,
  waitForHmr,
}: {
  getBase: () => string;
  getBrowser: () => Browser;
  /** The `users/[id]` page, which exports `prefetch`. */
  pageFile: () => string;
  /** Runs before the page loads. */
  prepareHmr?: (page: Page) => Promise<void>;
  /** Runs once the page hydrates, before the edit. */
  waitForHmr?: (page: Page) => Promise<void>;
}): void {
  it('calls the edited prefetch after a hot update', { retry: 2 }, async () => {
    const base = getBase();
    const pageFile = getPageFile();
    const original = readFileSync(pageFile, 'utf8');
    assert(original.includes('Email:'), 'The users/[id] page shows "Email:".');
    assert(original.includes('id: params.id'), 'The users/[id] prefetch records params.id.');

    const context = await getBrowser().newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const prefetchedIds = (path: string) =>
      page.evaluate(
        (path) =>
          ((window as PrefetchHmrWindow).__userPrefetches ?? [])
            .filter((call) => call.path === path)
            .map((call) => call.id),
        path,
      );

    try {
      // Links prefetch when visible. Keep them still so only the visits call `prefetch`.
      await page.addInitScript(() => {
        window.IntersectionObserver = class {
          observe() {}
          unobserve() {}
          disconnect() {}
          takeRecords() {
            return [];
          }
        } as unknown as typeof IntersectionObserver;
      });
      await prepareHmr?.(page);
      await page.goto(`${base}/users`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await waitForHmr?.(page);
      // A full page reload drops this marker.
      await page.evaluate(() => {
        (window as HmrWindow).__hmr_marker = true;
      });

      // The router imports the page and calls its `prefetch`.
      await page.click('a[href="/users/1"]');
      await page.waitForFunction(() => document.body.textContent?.includes('Email: '));
      await expect.poll(() => prefetchedIds('/users/1'), { timeout: 5000 }).toEqual(['1']);

      writeFileSync(
        pageFile,
        original.replace('Email:', 'Mail:').replace('id: params.id', "id: 'edited-' + params.id"),
      );
      await page.waitForFunction(() => document.body.textContent?.includes('Mail: '), undefined, {
        timeout: 15_000,
      });

      // The old prefetch ran for this URL within its cacheFor. The edited one runs anyway.
      await page.click('a[href="/users"]');
      await page.click('a[href="/users/1"]');
      await page.waitForFunction(() => document.body.textContent?.includes('Mail: '));
      await expect
        .poll(() => prefetchedIds('/users/1'), { timeout: 5000 })
        .toEqual(['1', 'edited-1']);
      expect(await page.evaluate(() => (window as HmrWindow).__hmr_marker === true)).toBe(true);
    } finally {
      await page.context().close();
      writeFileSync(pageFile, original);
      await waitForServer(`${base}/users/1`, 10_000, { expectBody: 'Email:' });
    }
  });
}

export function defineSharedClientPropsDevTests({
  getBase,
  getBrowser,
  pageFile: getPageFile,
  pending = false,
  prepareHmr,
  waitForHmr,
}: {
  getBase: () => string;
  getBrowser: () => Browser;
  /** The `client-props/[name]` page. Its `clientProps` imports `_helper.ts` beside it. */
  pageFile: () => string;
  /** Skips the hot-update test until the adapter can hot-update this page's script. */
  pending?: boolean;
  prepareHmr?: (page: Page) => Promise<void>;
  waitForHmr?: (page: Page) => Promise<void>;
}): void {
  async function open(path: string) {
    const context = await getBrowser().newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await prepareHmr?.(page);
    await page.goto(`${getBase()}${path}`);
    await page.waitForSelector('#app[data-hydrated="true"]');
    await waitForHmr?.(page);
    await page.evaluate(() => {
      (window as HmrWindow).__hmr_marker = true;
    });
    return page;
  }

  async function restore(original: string) {
    writeFileSync(getPageFile(), original);
    await waitForServer(`${getBase()}/client-props/ada`, 10_000, { expectBody: 'Refresh' });
  }

  it.skipIf(pending)(
    'uses the newest clientProps and its imports after a hot update, without a reload',
    { retry: 2 },
    async () => {
      const pageFile = getPageFile();
      const helperFile = join(dirname(pageFile), '_helper.ts');
      const original = readFileSync(pageFile, 'utf8');
      const helper = readFileSync(helperFile, 'utf8');
      const edited = original.replace(/source: (["'])client\1/, 'source: $1client-edited$1');
      assert(edited !== original, 'clientProps returns source "client".');
      assert(helper.includes('clientVisits = 2'), 'The helper sets clientVisits = 2.');
      const page = await open('/client-props/ada');
      const source = () => page.getByTestId('client-props-source').textContent();
      const visits = () => page.getByTestId('client-props-visits').textContent();
      const hotUpdated = () =>
        page.waitForEvent('console', {
          predicate: (message) => message.text().includes('[vite] hot updated'),
          timeout: 15_000,
        });
      try {
        let update = hotUpdated();
        writeFileSync(pageFile, edited);
        await update;
        await page.click('a[href="/client-props/bob"]');
        await page.getByRole('heading', { name: 'Profile bob', exact: true }).waitFor();
        expect(await source()).toBe('client-edited');

        update = hotUpdated();
        writeFileSync(helperFile, helper.replace('clientVisits = 2', 'clientVisits = 3'));
        await update;
        await page.goBack();
        await page.getByRole('heading', { name: 'Profile ada', exact: true }).waitFor();
        await expect.poll(visits).toBe('Visits: 3');
        expect(await source()).toBe('client-edited');
        expect(await page.evaluate(() => (window as HmrWindow).__hmr_marker === true)).toBe(true);
      } finally {
        await page.context().close();
        writeFileSync(helperFile, helper);
        await restore(original);
      }
    },
  );

  it('reloads open tabs when a page adds or removes clientProps', { retry: 2 }, async () => {
    const pageFile = getPageFile();
    const original = readFileSync(pageFile, 'utf8');
    assert(original.includes('export const clientProps'), 'The page exports clientProps.');
    const page = await open('/client-props');
    const source = () => page.getByTestId('client-props-source').textContent();
    const reloaded = () =>
      page.waitForFunction(() => (window as HmrWindow).__hmr_marker !== true, undefined, {
        timeout: 15_000,
      });
    try {
      writeFileSync(pageFile, original.replace('export const clientProps', 'const clientProps'));
      await reloaded();
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.click('a[href="/client-props/ada"]');
      await page.getByRole('heading', { name: 'Profile ada', exact: true }).waitFor();
      expect(await source()).toBe('loader');

      await page.evaluate(() => {
        (window as HmrWindow).__hmr_marker = true;
      });
      writeFileSync(pageFile, original);
      await reloaded();
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.click('a[href="/client-props/bob"]');
      await page.getByRole('heading', { name: 'Profile bob', exact: true }).waitFor();
      expect(await source()).toBe('client');
    } finally {
      await page.context().close();
      await restore(original);
    }
  });
}
