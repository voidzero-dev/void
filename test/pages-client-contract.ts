import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page, Request } from 'playwright';
import type { Manifest } from 'vite';
import { assert, beforeAll, describe, expect, it } from 'vite-plus/test';
import { PAGES_PROTOCOL_VERSION } from '../packages/edge/src/pages-protocol.ts';
import {
  decodePageData,
  deserializePageData,
  serializePageData,
} from '../packages/void/src/pages/serialize.ts';

export async function assertPagesClientBuild(root: string): Promise<void> {
  async function readManifest(output: string): Promise<Manifest> {
    const path = join(root, 'dist', output, '.vite/manifest.json');
    return JSON.parse(await readFile(path, 'utf8')) as Manifest;
  }

  const entry = 'virtual:void-pages-client';
  expect((await readManifest('client'))[entry]).toMatchObject({ isEntry: true });
  expect((await readManifest('ssr'))[entry]).toBeUndefined();
}

async function readJsonText(locator: Locator): Promise<unknown> {
  const value = await locator.textContent();
  assert(value !== null, 'Expected serialized JSON text.');
  return JSON.parse(value);
}

type TestWindow = Window & {
  __SPA_MARKER?: boolean;
  /** Content Security Policy violations the page reported. */
  __cspViolations?: Array<string>;
  __userPrefetches?: Array<{ id: string; path: string; appName: string; dataClient: string }>;
  /** The path whose next page prefetch rejects. */
  __failUserPrefetch?: string;
  /** The signal each users/[id] prefetch received, by path. */
  __userPrefetchSignals?: Record<string, AbortSignal>;
  /** The `router.prefetchSignal` the users/[id] page read while it rendered. */
  __userRenderSignal?: AbortSignal;
  /** The router of the users/[id] page. */
  __userRouter?: {
    refresh(): Promise<unknown>;
    flush(href: string): void;
    isPrefetched(href: string): boolean;
  };
  __linkOnClick?: boolean;
  __preventedClick?: boolean;
  __preventedNavigate?: boolean;
};

/**
 * Check the adapter's dev SSR output. The JSON, mutation and NDJSON responses come from void
 * core, so only the React suite checks them.
 */
export function registerSharedDevSsrTest({
  getBase,
  framework,
}: {
  getBase: () => string;
  /** The playground's framework name, as in `Vue Pages Demo`. */
  framework: string;
}): void {
  it('dev: SSR renders pages, island pages and deferred props', async () => {
    const base = getBase();
    const appName = `${framework} Pages Demo`;

    const rootRes = await fetch(`${base}/`);
    expect(rootRes.status).toBe(200);
    const rootHtml = await rootRes.text();
    expect(rootHtml).toContain('__VOID_PAGE_DATA__');
    expect(rootHtml).toContain('Welcome');
    expect(rootHtml).toContain(appName); // shared data from middleware

    // scriptProbe tries to close the inline page-data <script> tag early.
    const probe = '</script><script>alert(1)</script>\u2028\u2029&';
    const probeMatch = rootHtml.match(/<script id="__VOID_PAGE_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    assert(probeMatch, 'Expected the inline page data script.');
    const probeJson = probeMatch[1];
    expect(probeJson).not.toMatch(/<\/script/i);
    expect(
      deserializePageData<{ shared: { scriptProbe: string } }>(probeJson).shared.scriptProbe,
    ).toBe(probe);
    expect(rootHtml).toContain(`This is the ${framework} Pages playground.`);

    const usersRes = await fetch(`${base}/users`);
    expect(usersRes.status).toBe(200);
    const usersHtml = await usersRes.text();
    expect(usersHtml).toContain('__VOID_PAGE_DATA__');
    expect(usersHtml).toContain('Alice');
    expect(usersHtml).toContain('Bob');
    expect(usersHtml).toContain(appName); // layout with shared data

    const userRes = await fetch(`${base}/users/1`);
    expect(userRes.status).toBe(200);
    const userHtml = await userRes.text();
    expect(userHtml).toContain('Alice');
    expect(userHtml).toContain('alice@example.com');

    const blogRes = await fetch(`${base}/blog`);
    expect(blogRes.status).toBe(200);
    const blogHtml = await blogRes.text();
    expect(blogHtml).toContain('data-island=');
    expect(blogHtml).toContain('data-props=');
    expect(blogHtml).toContain('data-hydrate=');
    expect(blogHtml).not.toContain('__VOID_PAGE_DATA__');
    expect(blogHtml).toContain('Hello World');
    expect(blogHtml).toContain('Second Post');
    expect(blogHtml).toContain('Count:');

    const detailRes = await fetch(`${base}/blog/hello-world`);
    expect(detailRes.status).toBe(200);
    const detailHtml = await detailRes.text();
    expect(detailHtml).toContain('Hello World');
    expect(detailHtml).toContain('First post');
    expect(detailHtml).not.toContain('__VOID_PAGE_DATA__');

    const deferredSsr = await fetch(`${base}/deferred`);
    const deferredHtml = await deferredSsr.text();
    expect(deferredHtml).toContain('__VOID_PAGE_DATA__');
    expect(deferredHtml).toContain('Deferred Page');
    expect(deferredHtml).toContain('window.__resolveDeferred("stats"');
    expect(deferredHtml).toContain(
      serializePageData({ count: 42, date: new Date('2026-11-08T00:00:00Z') }),
    );
  });
}

/** Run the full browser contract in preview and navigation/history smoke tests in dev. */
export function registerSharedClientTests({
  getBase,
  newPage,
  waitForHydration,
  coverage = 'full',
}: {
  getBase: () => string;
  newPage: () => Promise<Page>;
  waitForHydration: (page: Page) => Promise<void>;
  coverage?: 'smoke' | 'full';
}): void {
  let BASE: string;
  beforeAll(() => {
    BASE = getBase();
  });

  it('sends no policy, nonce or report route when csp is not set', async () => {
    const response = await fetch(BASE, { headers: { accept: 'text/html' } });
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(response.headers.get('content-security-policy-report-only')).toBeNull();
    expect(await response.text()).not.toContain('csp-nonce');
    const report = await fetch(`${BASE}/_void/csp-report`, { method: 'POST', body: '{}' });
    expect(report.status).toBe(404);
  });

  it('renders under a strict nonce CSP without violations, with useNonce() styles', async () => {
    const page = await newPage();
    // Errors and warnings both count: a hydration mismatch on the nonce only warns.
    const problems: Array<string> = [];
    page.on('console', (message) => {
      const type = message.type();
      if (
        (type === 'error' || type === 'warning') &&
        !message.text().startsWith('Failed to load resource')
      ) {
        problems.push(`${type}: ${message.text()}`);
      }
    });
    await page.addInitScript(() => {
      const violations: Array<string> = [];
      (window as TestWindow).__cspViolations = violations;
      document.addEventListener('securitypolicyviolation', (event) => {
        violations.push(`${event.violatedDirective} ${event.blockedURI}`);
      });
    });
    const color = (selector: string) =>
      page.locator(selector).evaluate((element) => getComputedStyle(element).color);
    try {
      const response = await page.goto(BASE + '/csp-nonce');
      expect(response?.headers()['content-security-policy']).toContain("'nonce-");
      await waitForHydration(page);
      // The server rendered the style with the request's nonce.
      expect(await color('.csp-server-styled')).toBe('rgb(0, 128, 0)');
      // A style mounted in the browser gets the same nonce from useNonce().
      await page.getByRole('button', { name: 'Add a style' }).click();
      await page.locator('.csp-client-styled').waitFor();
      expect(await color('.csp-client-styled')).toBe('rgb(0, 0, 255)');
      // Client navigation keeps the document's policy, so the next page must not break it.
      await page.getByTestId('csp-home').click();
      await page.waitForURL(BASE + '/');
      await page.getByText('Welcome').first().waitFor();
      expect(await page.evaluate(() => (window as TestWindow).__cspViolations)).toEqual([]);
      expect(problems).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('navigates to a deferred page while its prefetch is still pending', async () => {
    const page = await newPage();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await page.route('**/deferred', async (route) => {
        const response = await route.fetch();
        if (route.request().headers()['purpose'] === 'prefetch') {
          await pending;
        }
        await route.fulfill({ response });
      });
      await page.goto(BASE + '/');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      const prefetch = page.waitForRequest(
        (request) =>
          request.url() === BASE + '/deferred' && request.headers()['purpose'] === 'prefetch',
      );
      await page.hover('a[href="/deferred"]');
      await prefetch;
      await page.click('a[href="/deferred"]');
      await page.getByRole('heading', { name: 'Deferred Page', exact: true }).waitFor();
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
    } finally {
      release();
      await page.context().close();
    }
  });

  it('prefetches the page behind a routing.rewrites URL and reuses it on click', async () => {
    const page = await newPage();
    const pageDataRequests: Array<string> = [];
    page.on('request', (request) => {
      if (request.url() === BASE + '/~1' && request.headers()['x-voidpages'] === 'true') {
        pageDataRequests.push(request.headers()['purpose'] ?? 'visit');
      }
    });
    try {
      await page.goto(BASE + '/users');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      const prefetched = page.waitForResponse(
        (response) =>
          response.url() === BASE + '/~1' && response.request().headers()['purpose'] === 'prefetch',
      );
      await page.hover('a[href="/~1"]');
      await (await prefetched).json();
      await page.click('a[href="/~1"]');
      await page.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
      expect(page.url()).toBe(BASE + '/~1');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      expect(pageDataRequests).toEqual(['prefetch']);
    } finally {
      await page.context().close();
    }
  });

  it('tells loaders a document load, a client navigation and a prefetch apart', async ({
    expect,
  }) => {
    const page = await newPage();
    const pageDataRequests: Array<string> = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/request-kind' && request.headers()['x-voidpages'] === 'true') {
        pageDataRequests.push(`${url.search} ${request.headers()['purpose'] ?? 'visit'}`);
      }
    });
    const prefetched = (search: string) =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).search === search &&
          response.request().headers()['purpose'] === 'prefetch',
      );
    const kind = page.getByTestId('request-kind');
    try {
      await page.goto(BASE + '/request-kind');
      await waitForHydration(page);
      expect(await kind.textContent()).toBe('document');
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });

      // A loader that only asks about client navigations has its prefetch reused.
      const navigationPrefetch = prefetched('?navigation');
      await page.hover('[data-testid="navigation-link"]');
      const navigationResponse = await navigationPrefetch;
      expect(navigationResponse.headers().vary).not.toMatch(/purpose/i);
      expect(
        decodePageData<{ props: { kind: string } }>(await navigationResponse.json()).props.kind,
      ).toBe('navigation');
      await page.click('[data-testid="navigation-link"]');
      await page.waitForURL(BASE + '/request-kind?navigation');
      await expect.poll(() => kind.textContent()).toBe('navigation');
      expect(pageDataRequests).toEqual(['?navigation prefetch']);

      // Asking about prefetches makes the response vary on Purpose, and the
      // navigation requests the page again instead of showing the prefetch.
      const prefetchPrefetch = prefetched('?prefetch');
      await page.hover('[data-testid="prefetch-link"]');
      const prefetchResponse = await prefetchPrefetch;
      expect(prefetchResponse.headers().vary).toMatch(/purpose/i);
      expect(
        decodePageData<{ props: { kind: string } }>(await prefetchResponse.json()).props.kind,
      ).toBe('prefetch');
      // A second hover within cacheFor reuses that prefetch.
      await page.hover('[data-testid="navigation-link"]');
      await page.hover('[data-testid="prefetch-link"]');
      await page.waitForTimeout(300);
      expect(pageDataRequests).toEqual(['?navigation prefetch', '?prefetch prefetch']);
      await page.click('[data-testid="prefetch-link"]');
      await page.waitForURL(BASE + '/request-kind?prefetch');
      await expect.poll(() => pageDataRequests.includes('?prefetch visit')).toBe(true);
      expect(pageDataRequests).toEqual([
        '?navigation prefetch',
        '?prefetch prefetch',
        '?prefetch visit',
      ]);
      await expect.poll(() => kind.textContent()).toBe('navigation');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('tells global middleware which requests render a page, and how', async ({ expect }) => {
    const page = await newPage();
    // Turns on the playground middleware that reports what it learned.
    await page.context().addCookies([{ name: 'void-request-kind', value: '1', url: BASE }]);
    const kindOf = (headers: Record<string, string>) => [
      headers['x-request-kind'],
      headers['x-request-kind-after'],
    ];
    const pageData = (search: string, purpose?: string) =>
      page.waitForResponse((response) => {
        const headers = response.request().headers();
        return (
          new URL(response.url()).search === search &&
          headers['x-voidpages'] === 'true' &&
          headers['purpose'] === purpose
        );
      });
    try {
      const document = await page.goto(BASE + '/request-kind');
      assert(document);
      expect(kindOf(document.headers())).toEqual(['page', 'page']);
      await waitForHydration(page);

      const prefetch = pageData('?navigation', 'prefetch');
      await page.hover('[data-testid="navigation-link"]');
      expect(kindOf((await prefetch).headers())).toEqual([
        'page navigation prefetch',
        'page navigation prefetch',
      ]);
      // The middleware asked c.isPrefetch(), so the navigation asks again.
      const navigation = pageData('?navigation');
      await page.click('[data-testid="navigation-link"]');
      expect(kindOf((await navigation).headers())).toEqual(['page navigation', 'page navigation']);

      // A page action the Pages client submits answers like a navigation.
      await page.goto(BASE + '/form-reset');
      await waitForHydration(page);
      const form = page.getByTestId('manual-form');
      const action = page.waitForResponse(
        (response) =>
          response.url() === BASE + '/form-reset' && response.request().method() === 'POST',
      );
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      expect(kindOf((await action).headers())).toEqual(['page navigation', 'page navigation']);

      // A server route, and URLs that match no page in an app without a
      // not-found page, render no page.
      for (const path of ['/api/health', '/no-such-page', '/no-such-file.png']) {
        const response = await page.request.get(BASE + path, { headers: { Accept: 'text/html' } });
        expect(kindOf(response.headers()), path).toEqual(['none', 'none']);
      }
    } finally {
      await page.context().close();
    }
  });

  describe("a page's client prefetch", () => {
    // Count only the rewritten link's calls.
    // `context` merges the playground's integration context and its own prefetch.context.
    const userPrefetches = (page: Page) =>
      page.evaluate(() =>
        ((window as TestWindow).__userPrefetches ?? [])
          .filter((call) => call.path === '/~1')
          .map(({ id, path, appName, dataClient }) => ({
            id,
            path,
            context: appName.endsWith(' Pages Demo') && dataClient === 'playground-data',
          })),
      );
    const waitForPrefetches = (page: Page, count: number) =>
      page.waitForFunction(
        (count) =>
          ((window as TestWindow).__userPrefetches ?? []).filter((call) => call.path === '/~1')
            .length === count,
        count,
      );
    const alice = { id: '1', path: '/~1', context: true };

    async function openUsers() {
      const page = await newPage();
      // The page's /users/[id] links prefetch when visible, and /users/1 is the same
      // destination as /~1. Keep them still so only the link under test prefetches.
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
      await page.goto(BASE + '/users');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      return page;
    }

    async function hoverAway(page: Page) {
      await page.getByRole('heading', { name: 'Users', exact: true }).hover();
    }

    it('runs once per hover or press within cacheFor, with the rewritten params', async () => {
      const page = await openUsers();
      try {
        await page.hover('a[href="/~1"]');
        await waitForPrefetches(page, 1);
        await hoverAway(page);
        await page.hover('a[href="/~1"]');
        await page.dispatchEvent('a[href="/~1"]', 'mousedown');
        await page.click('a[href="/~1"]');
        await page.getByRole('heading', { name: 'Alice', exact: true }).waitFor();

        expect(await userPrefetches(page)).toEqual([alice]);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('gives the page the signal of its own prefetch while it renders', async () => {
      const page = await openUsers();
      try {
        await page.click('a[href="/~1"]');
        await page.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
        // The page can render while the prefetch context loads, before `prefetch` is called
        // with the same signal.
        await waitForPrefetches(page, 1);
        expect(
          await page.evaluate(() => {
            const test = window as TestWindow;
            const rendered = test.__userRenderSignal;
            return {
              rendered: rendered !== undefined,
              own: rendered === test.__userPrefetchSignals?.['/~1'],
            };
          }),
        ).toEqual({ rendered: true, own: true });
      } finally {
        await page.context().close();
      }
    });

    it('runs when pressing a link, before the hover delay', async () => {
      const page = await openUsers();
      try {
        await page.dispatchEvent('a[href="/~1"]', 'mousedown');
        await waitForPrefetches(page, 1);

        expect(await userPrefetches(page)).toEqual([alice]);
      } finally {
        await page.context().close();
      }
    });

    it('runs as a visit starts, before the page data arrives', async () => {
      const page = await openUsers();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await page.route('**/~1', async (route) => {
          const headers = route.request().headers();
          if (headers['x-voidpages'] === 'true' && headers['purpose'] !== 'prefetch') {
            await held;
          }
          await route.continue();
        });
        // A click without hover or press: nothing prefetched the page.
        await page.evaluate(() => {
          document.querySelector<HTMLAnchorElement>('a[href="/~1"]')?.click();
        });
        await waitForPrefetches(page, 1);
        expect(await page.getByRole('heading', { name: 'Alice', exact: true }).count()).toBe(0);

        release();
        await page.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
        expect(await userPrefetches(page)).toEqual([alice]);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        release();
        await page.context().close();
      }
    });

    it('retries a rejected call on the next hover', async () => {
      const page = await openUsers();
      try {
        await page.evaluate(() => {
          (window as TestWindow).__failUserPrefetch = '/~1';
        });
        await page.hover('a[href="/~1"]');
        await waitForPrefetches(page, 1);
        await hoverAway(page);
        await page.hover('a[href="/~1"]');
        await waitForPrefetches(page, 2);

        expect(await userPrefetches(page)).toEqual([alice, alice]);
      } finally {
        await page.context().close();
      }
    });

    it('runs again on router.refresh() and keeps the page prefetched', async () => {
      const page = await openUsers();
      try {
        await page.hover('a[href="/~1"]');
        await waitForPrefetches(page, 1);
        await page.click('a[href="/~1"]');
        await page.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
        expect(await userPrefetches(page)).toEqual([alice]);
        // Forget the hover's prefetch, so only the refresh can make the page prefetched.
        await page.evaluate(() => (window as TestWindow).__userRouter?.flush('/~1'));
        expect(
          await page.evaluate(() => (window as TestWindow).__userRouter?.isPrefetched('/~1')),
        ).toBe(false);

        await page.evaluate(() => (window as TestWindow).__userRouter?.refresh());
        await waitForPrefetches(page, 2);

        expect(await userPrefetches(page)).toEqual([alice, alice]);
        expect(
          await page.evaluate(() => (window as TestWindow).__userRouter?.isPrefetched('/~1')),
        ).toBe(true);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('reports no prefetch on a page that middleware rendered instead', async () => {
      const page = await openUsers();
      try {
        // The browser matches /users/rerouted to the users/[id] page; middleware renders /rerouted.
        await page.hover('a[href="/users/rerouted"]');
        await page.waitForFunction(() =>
          ((window as TestWindow).__userPrefetches ?? []).some(
            (call) => call.path === '/users/rerouted',
          ),
        );
        await page.click('a[href="/users/rerouted"]');
        await page.getByRole('heading', { name: 'Rerouted', exact: true }).waitFor();

        expect(await page.textContent('[data-testid="rerouted-prefetched"]')).toBe('false');
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });
  });

  it.each(['the pointer leaves', 'the link unmounts'])(
    'cancels queued prefetch when %s',
    async (cleanup) => {
      const page = await newPage();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const paths: Array<string> = [];
      const prefetchFor = (path: string) =>
        page.waitForRequest(
          (request) => request.url() === BASE + path && request.headers().purpose === 'prefetch',
        );
      try {
        await page.clock.install();
        await page.route('**/*', async (route) => {
          const request = route.request();
          if (request.headers().purpose === 'prefetch') {
            const { pathname } = new URL(request.url());
            paths.push(pathname);
            if (pathname === '/users/1' || pathname === '/deferred') {
              await pending;
            }
          }
          await route.continue();
        });
        const visible = prefetchFor('/users/1');
        await page.goto(BASE + '/users');
        await waitForHydration(page);
        await visible;

        const deferred = prefetchFor('/deferred');
        await page.hover('a[href="/deferred"]');
        await deferred;
        const queuedLink = page.locator('a[href="/~1"]');
        await queuedLink.hover();
        await page.clock.runFor(100);
        if (cleanup === 'the link unmounts') {
          // Unmount must release both queued interests for this link.
          await queuedLink.focus();
          // Navigate without moving the pointer away from the queued link.
          await page
            .locator('a[href="/users/1"]')
            .evaluate((link: HTMLAnchorElement) => link.click());
          await page.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
        }
        await page.hover('a[href="/"]');
        await page.clock.runFor(100);
        expect(paths).not.toContain('/');

        const home = prefetchFor('/');
        release();
        await home;
        expect(paths).not.toContain('/~1');
      } finally {
        release();
        await page.context().close();
      }
    },
  );

  it.each(['Redirect to anchor', 'Submit to anchor'])(
    'preserves redirect hashes and scrolls to the target through %s',
    async (button) => {
      const page = await newPage();
      try {
        await page.goto(BASE + '/scroll-restoration');
        await waitForHydration(page);
        await page.evaluate(() => {
          (window as TestWindow).__SPA_MARKER = true;
        });
        await page.getByRole('button', { name: button, exact: true }).click();
        await page.waitForFunction(() => window.location.search.includes('anchored=1'));
        expect(page.url()).toBe(BASE + '/scroll-restoration?anchored=1#details');
        await page.waitForFunction(() => {
          const details = document.getElementById('details');
          return details !== null && Math.abs(details.getBoundingClientRect().top) < 1;
        });
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    },
  );

  it('scrolls to a hash target that renders after a client navigation', async ({ expect }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/scroll-restoration');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.getByRole('link', { name: 'Late anchor', exact: true }).click();
      await expect.poll(() => page.getByTestId('scroll-page').textContent()).toBe('late');
      // Let the scroll that follows the commit run and find no target.
      await page.evaluate(async () => {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
          });
        });
      });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      // Stands in for Suspense or client-fetched content that commits after the route.
      await page.getByTestId('scroll-row-60').evaluate((row) => {
        row.insertAdjacentHTML('beforeend', '<h3 id="late-details">Late details</h3>');
      });
      await page.waitForFunction(() => {
        const target = document.getElementById('late-details');
        return target !== null && Math.abs(target.getBoundingClientRect().top) < 1;
      });
      expect(page.url()).toBe(BASE + '/scroll-restoration?page=late#late-details');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('scrolls to a hash target that renders after the first page load', async ({ expect }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/scroll-restoration?page=late#late-details');
      await waitForHydration(page);
      // The browser's own jump found no target.
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      // Stands in for Suspense or client-fetched content that commits after hydration.
      await page.getByTestId('scroll-row-60').evaluate((row) => {
        row.insertAdjacentHTML('beforeend', '<h3 id="late-details">Late details</h3>');
      });
      await page.waitForFunction(() => {
        const target = document.getElementById('late-details');
        return target !== null && Math.abs(target.getBoundingClientRect().top) < 1;
      });
    } finally {
      await page.context().close();
    }
  });

  it('keeps the page query and scroll for actions and forms, with resets for overrides and redirects', async ({
    expect,
  }) => {
    const page = await newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(BASE + '/scroll-restoration?page=2');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      const row = page.getByTestId('scroll-row-30');
      const historyLength = await page.evaluate(() => history.length);
      for (const [button, preserved] of [
        ['Update action', true],
        ['Update form', true],
        ['Reset action scroll', false],
        ['Redirect action', false],
      ] as const) {
        await row.scrollIntoViewIfNeeded();
        const before = await page.evaluate(() => window.scrollY);
        expect(before).toBeGreaterThan(1000);
        const request = page.getByTestId('scroll-request');
        const previousRequest = await request.textContent();
        await row.getByRole('button', { name: button, exact: true }).click();
        // Use the browser timeout for the real action request and its UI commit.
        await page.waitForFunction((previous) => {
          const request = document.querySelector('[data-testid="scroll-request"]');
          return request !== null && request.textContent !== previous;
        }, previousRequest);
        await page.waitForFunction(
          (scrollY) => Math.abs(window.scrollY - scrollY) < 0.5,
          preserved ? before : 0,
        );
        if (button !== 'Redirect action') {
          expect(page.url()).toBe(BASE + '/scroll-restoration?page=2');
          expect(await page.getByTestId('scroll-page').textContent()).toBe('2');
          expect(await page.evaluate(() => history.length)).toBe(historyLength);
        }
      }
      // The page query only re-renders the page in place; a redirect does not carry it.
      expect(page.url()).toBe(BASE + '/scroll-restoration?redirected=1');
      expect(await page.getByTestId('scroll-page').textContent()).toBe('');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('visits typed destinations', async ({ expect }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.getByTestId('typed-visit').click();
      await page.waitForURL(BASE + '/users/2?tab=visit');
      expect(await page.textContent('body')).toContain('Bob');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('Link matches absolute URLs consistently during SSR and hydration', async ({ expect }) => {
    const page = await newPage();
    const hydrationErrors: Array<string> = [];
    page.on('console', (message) => {
      if (/hydrat/i.test(message.text()) && ['warning', 'error'].includes(message.type())) {
        hydrationErrors.push(message.text());
      }
    });
    const links = (html = '') =>
      page.evaluate((html) => {
        const root = html ? new DOMParser().parseFromString(html, 'text/html') : document;
        return [
          'absolute-current-link',
          'protocol-relative-current-link',
          'external-localhost-link',
          'query-only-link',
        ].map((id) => {
          const link = root.querySelector(`[data-testid="${id}"]`);
          if (!link) {
            throw new Error(`Missing test link: ${id}`);
          }
          return [
            link.getAttribute('href'),
            link.getAttribute('aria-current'),
            link.getAttribute('data-void-active'),
          ];
        });
      }, html);
    const expected = [
      [`${BASE}/link-behavior`, 'page', ''],
      [`//${new URL(BASE).host}/link-behavior`, 'page', ''],
      ['http://localhost/link-behavior', null, null],
      // A link with a query is current only once the URL has its params.
      ['?view=compact', null, null],
    ];
    try {
      const response = await page.goto(BASE + '/link-behavior');
      assert(response, 'Expected an HTML response for the link page.');
      const html = await response.text();
      expect(await links(html)).toEqual(expected);
      await waitForHydration(page);
      expect(await links()).toEqual(expected);
      expect(hydrationErrors).toEqual([]);

      // The request origin is render context; serialized navigation URLs stay relative.
      const match = html.match(/<script id="__VOID_PAGE_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      assert(match, 'Expected inline page data for the link page.');
      const pageUrl = deserializePageData<{ url: string }>(match[1]).url;
      expect(pageUrl).toBe('/link-behavior');
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.getByTestId('query-only-link').click();
      await page.waitForURL(BASE + '/link-behavior?view=compact');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      await page.waitForSelector('[data-testid="query-only-link"][aria-current="page"]');
      expect(await links()).toEqual([...expected.slice(0, 3), ['?view=compact', 'page', '']]);
    } finally {
      await page.context().close();
    }
  });

  it('Link marks the link to the current page', async ({ expect }) => {
    const page = await newPage();
    // Users uses activeMatch="prefix" in every playground layout; Home matches exactly.
    const state = (html: string, href: string) =>
      page.evaluate(
        ({ html, href }) => {
          const root = html ? new DOMParser().parseFromString(html, 'text/html') : document;
          const link = root.querySelector(`nav a[href="${href}"]`);
          if (!link) {
            throw new Error(`No nav link to ${href}`);
          }
          return [link.getAttribute('aria-current'), link.getAttribute('data-void-active')];
        },
        { html, href },
      );
    const navLinks = (html = '') => Promise.all([state(html, '/'), state(html, '/users')]);
    try {
      await page.goto(BASE + '/users');
      const serverHtml = await (await page.request.get(BASE + '/users/1')).text();
      expect(await navLinks(serverHtml)).toEqual([
        [null, null],
        [null, ''],
      ]);

      await waitForHydration(page);
      expect(await navLinks()).toEqual([
        [null, null],
        ['page', ''],
      ]);

      await page.click('a[href="/users/1"]');
      await page.waitForSelector('nav a[href="/users"][data-void-active]:not([aria-current])');
      expect(await navLinks()).toEqual([
        [null, null],
        [null, ''],
      ]);

      await page.click('nav a[href="/"]');
      await page.waitForSelector('nav a[href="/"][aria-current="page"]');
      expect(await navLinks()).toEqual([
        ['page', ''],
        [null, null],
      ]);
    } finally {
      await page.context().close();
    }
  });

  it('Link marks links to the page that is loading', async ({ expect }) => {
    const page = await newPage();
    // Holds the matching requests, keeping the visit in flight until release().
    let release = () => {};
    const hold = (matches: (request: Request) => boolean) => {
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      return page.route('**/*', async (route) => {
        if (matches(route.request())) {
          await released;
        }
        await route.continue();
      });
    };
    const pending = (selector: string) =>
      page.locator(selector).first().getAttribute('data-void-pending');
    try {
      // The home page prefetches /users as it renders; this page doesn't.
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await hold((request) => request.method() === 'POST');
      await page.click('[data-testid="post-link"]');
      await page.waitForSelector('[data-testid="post-link"][data-void-pending]');
      const postLink = page.getByTestId('post-link');
      expect((await postLink.textContent())?.trim()).toBe('Submitting…');
      expect(await postLink.locator('..').getAttribute('aria-busy')).toBe('true');
      // A GET link to the same page isn't pending while it is submitting.
      expect(await pending('[data-testid="absolute-current-link"]')).toBeNull();
      release();
      await page.waitForSelector('[data-testid="post-link"]:not([data-void-pending])');
      expect((await postLink.textContent())?.trim()).toBe('Post to this page');
      expect(await postLink.locator('..').getAttribute('aria-busy')).toBe('false');
      await page.unrouteAll();

      // Page data, prefetched or not, comes from a JSON request.
      await hold((request) => request.headers().accept === 'application/json');
      await page.click('nav a[href="/users"]');
      await page.waitForSelector('nav a[href="/users"][data-void-pending]');
      expect(await pending('nav a[href="/"]')).toBeNull();
      release();
      await page.waitForSelector('nav a[href="/users"][aria-current="page"]');
      expect(await pending('nav a[href="/users"]')).toBeNull();
    } finally {
      release();
      await page.context().close();
    }
  });

  it('restores scroll after browser Back from an ordinary document link', async ({ expect }) => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));

    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      const ssrResponse = await page.request.get(BASE + '/scroll-restoration');
      expect(ssrResponse.status()).toBe(200);
      expect(await ssrResponse.text()).toContain('data-testid="scroll-row-30"');
      const response = await page.goto(BASE + '/scroll-restoration');
      expect(response?.status()).toBe(200);
      await waitForHydration(page);

      const row = page.getByTestId('scroll-row-30');
      const scrollY = await row.evaluate((element) =>
        Math.round(element.getBoundingClientRect().top - 100),
      );
      await page.mouse.move(400, 400);
      await page.mouse.wheel(0, scrollY);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeCloseTo(scrollY, 0);
      const before = await row.evaluate((element) => {
        (window as TestWindow).__SPA_MARKER = true;
        return {
          scrollY: window.scrollY,
          rowTop: element.getBoundingClientRect().top,
          timeOrigin: performance.timeOrigin,
        };
      });
      expect(before.scrollY).toBeGreaterThan(1000);

      await row.getByRole('link', { name: 'Go to Users' }).click();
      await page.waitForURL(BASE + '/users');
      await waitForHydration(page);
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBeUndefined();

      // Verify a new document even when the browser serves it from its HTTP cache.
      const backResponse = await page.goBack();
      if (backResponse) {
        expect(backResponse.status()).toBe(200);
      }
      expect(page.url()).toBe(BASE + '/scroll-restoration');
      await waitForHydration(page);
      const navigation = await page.evaluate(() => ({
        type: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type,
        timeOrigin: performance.timeOrigin,
        marker: (window as TestWindow).__SPA_MARKER,
      }));
      expect(navigation.type).toBe('back_forward');
      expect(navigation.timeOrigin).not.toBe(before.timeOrigin);
      expect(navigation.marker).toBeUndefined();
      expect(errors).toEqual([]);

      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeCloseTo(before.scrollY, 0);
      expect(await row.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(
        before.rowTop,
        0,
      );
    } finally {
      await page.context().close();
    }
  });

  it('useHead replaces the title and icons, and the loader head returns without duplicates', async () => {
    const page = await newPage();
    const loaderIcons = ['/favicon.ico', '/favicon.ico', '/app.svg'];
    const parentIcon = ['/parent.png'];
    const avatar = ['/avatars/ada.png'];
    const icons = () =>
      page.evaluate(() =>
        Array.from(document.head.querySelectorAll('link[rel="icon"]'), (el) =>
          el.getAttribute('href'),
        ),
      );
    const waitForTitle = (title: string) =>
      page.waitForFunction((expected) => document.title === expected, title);

    try {
      const response = await page.goto(BASE + '/head-override');
      expect(response?.status()).toBe(200);
      await waitForHydration(page);
      await page.evaluate(() => {
        // Every icon set the head passes through, after each batch of changes.
        const seen: Array<string> = [];
        (window as unknown as { __iconSets: Array<string> }).__iconSets = seen;
        new MutationObserver(() => {
          seen.push(
            Array.from(document.head.querySelectorAll('link[rel="icon"]'), (el) =>
              el.getAttribute('href'),
            ).join(),
          );
        }).observe(document.head, { childList: true, subtree: true, attributes: true });
      });

      await waitForTitle('~ada · Ada Lovelace | Head Demo');
      expect(await icons()).toEqual(avatar);

      await page.getByRole('button', { name: 'Hide', exact: true }).click();
      await waitForTitle('Ada | Head Demo');
      expect(await icons()).toEqual(parentIcon);

      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await waitForTitle('~ada · Ada Lovelace | Head Demo');
      expect(await icons()).toEqual(avatar);

      await page.click('a[href="/head-override/next"]');
      await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Next');
      await waitForTitle('Next | Head Demo');
      expect(await icons()).toEqual(loaderIcons);

      await page.goBack();
      await waitForTitle('~ada · Ada Lovelace | Head Demo');
      expect(await icons()).toEqual(avatar);

      const iconSets = await page.evaluate(
        () => (window as unknown as { __iconSets: Array<string> }).__iconSets,
      );
      expect(new Set(iconSets)).toEqual(
        new Set([avatar.join(), parentIcon.join(), loaderIcons.join()]),
      );
    } finally {
      await page.context().close();
    }
  });

  it('leaves unchanged server-rendered head links in place on navigation', async () => {
    const page = await newPage();
    const waitForCanonical = (path: string) =>
      page.waitForSelector(`link[rel="canonical"][href="${path}"]`, { state: 'attached' });
    try {
      // No `useHead` here: it would reconcile the server's tags before the navigation.
      await page.goto(BASE + '/users');
      await waitForHydration(page);
      await page.evaluate(() => {
        // Moving a link removes it first, and re-inserting a preload starts it again.
        const removed: Array<string | null> = [];
        (window as unknown as { __removedLinks: Array<string | null> }).__removedLinks = removed;
        new MutationObserver((records) => {
          for (const node of records.flatMap((record) => Array.from(record.removedNodes))) {
            if (node instanceof HTMLLinkElement && node.rel === 'alternate') {
              removed.push(node.getAttribute('href'));
            }
          }
        }).observe(document.head, { childList: true });
      });

      await page.click('a[href="/users/1"]');
      await waitForCanonical('/users/1');
      await page.click('nav a[href="/users"]');
      await waitForCanonical('/users');

      const { removed, links } = await page.evaluate(() => ({
        removed: (window as unknown as { __removedLinks: Array<string | null> }).__removedLinks,
        links: Array.from(document.head.querySelectorAll('link[rel="alternate"]'), (el) =>
          el.getAttribute('href'),
        ),
      }));
      expect(removed).toEqual([]);
      expect(links).toEqual(['/en', '/de', '/fr']);
    } finally {
      await page.context().close();
    }
  });

  it('loads a relative stylesheet again when navigation changes what it resolves to', async () => {
    const page = await newPage();
    const waitForTheme = (theme: string) =>
      page.waitForFunction(
        (expected) =>
          getComputedStyle(document.documentElement).getPropertyValue('--theme').trim() ===
          expected,
        theme,
      );
    try {
      // Both pages declare `./styles/theme.css`, which is a different file for each of them.
      await page.goto(BASE + '/users');
      await waitForHydration(page);
      await waitForTheme('list');
      await page.click('a[href="/users/1"]');
      await waitForTheme('detail');
      await page.goBack();
      await waitForTheme('list');
      expect(await page.locator('head link[href="./styles/theme.css"]').count()).toBe(1);
    } finally {
      await page.context().close();
    }
  });

  it("keeps the layout's stylesheet after a relative one that navigation replaces", async () => {
    const page = await newPage();
    // Both stylesheets set `--accent` with the same specificity, so the later one wins.
    const waitForStyles = (theme: string) =>
      page.waitForFunction((expected) => {
        const styles = getComputedStyle(document.documentElement);
        return (
          styles.getPropertyValue('--theme').trim() === expected &&
          styles.getPropertyValue('--accent').trim() === 'layout'
        );
      }, theme);
    try {
      // The stylesheet is the only tag in these pages' heads, so no managed tag survives. In React's
      // playground, the config's meta tags do.
      await page.goto(BASE + '/head-prefix');
      await waitForHydration(page);
      await waitForStyles('list');
      await page.click('a[href="/head-prefix/untitled"]');
      await waitForStyles('untitled');
      await page.goBack();
      await waitForStyles('list');
    } finally {
      await page.context().close();
    }
  });

  it('wraps the page title with a useHead titleTemplate, and leaves a default title unwrapped', async () => {
    // The server renders a default title as written and wraps the page's own.
    const ssrTitle = async (path: string) =>
      /<title>(.*?)<\/title>/.exec(await (await fetch(BASE + path)).text())?.[1];
    expect(await ssrTitle('/head-prefix/untitled')).toBe('Head Demo');
    expect(await ssrTitle('/head-prefix')).toBe('Inbox | Head Demo');

    const page = await newPage();
    const waitForTitle = (title: string) =>
      page.waitForFunction((expected) => document.title === expected, title);
    const unread = page.getByRole('button', { name: 'Unread', exact: true });
    try {
      await page.goto(BASE + '/head-prefix/untitled');
      await waitForHydration(page);
      expect(await page.title()).toBe('Head Demo');

      await unread.click();
      await waitForTitle('(1) Head Demo');

      // A navigation's title is wrapped again, outside the page's template.
      await page.click('a[href="/head-prefix"]');
      await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
      await waitForTitle('(1) Inbox | Head Demo');

      await unread.click();
      await waitForTitle('(2) Inbox | Head Demo');

      await page.click('a[href="/head-prefix/untitled"]');
      await page.getByRole('heading', { name: 'Untitled', exact: true }).waitFor();
      await waitForTitle('(2) Head Demo');

      // Leaving the layout unmounts its useHead, so the prefix goes with it.
      await page.click('a[href="/head-override/next"]');
      await page.getByRole('heading', { name: 'Next', exact: true }).waitFor();
      await waitForTitle('Next | Head Demo');
    } finally {
      await page.context().close();
    }
  });

  describe('a page with clientProps', () => {
    const source = (page: Page) => page.getByTestId('client-props-source').textContent();
    const heading = (page: Page, name: string) =>
      page.getByRole('heading', { name: `Profile ${name}`, exact: true }).waitFor();

    /**
     * Opens the hub and records every page-data request after it, as "path purpose",
     * and every uncaught page error.
     */
    async function openHub() {
      const page = await newPage();
      const pageErrors: Array<string> = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      const pageDataRequests: Array<string> = [];
      page.on('request', (request) => {
        if (request.headers()['x-voidpages'] === 'true') {
          const purpose = request.headers()['purpose'] ?? 'visit';
          pageDataRequests.push(`${new URL(request.url()).pathname} ${purpose}`);
        }
      });
      await page.goto(BASE + '/client-props');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      return { page, pageDataRequests, pageErrors };
    }

    it('renders an already-resolved deferred prop once the page commits', async () => {
      const { page, pageDataRequests, pageErrors } = await openHub();
      try {
        await page.click('a[href="/client-props/ada"]');
        await heading(page, 'ada');
        await page.getByTestId('client-props-visits').getByText('Visits: 2').waitFor();
        // The hub, which reads its own props, never rendered with the destination's.
        expect(pageErrors).toEqual([]);
        expect(pageDataRequests).toEqual([]);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('renders from clientProps without waiting on page data, on links and Back', async () => {
      const { page, pageDataRequests } = await openHub();
      try {
        // Page data would never arrive, so the page can only render without it.
        await page.route('**/client-props/**', async (route) => {
          if (route.request().headers()['x-voidpages'] === 'true') {
            return;
          }
          await route.fallback();
        });
        await page.click('a[href="/client-props/ada"]');
        await heading(page, 'ada');
        expect(await source(page)).toBe('client');
        expect(page.url()).toBe(BASE + '/client-props/ada');

        await page.click('a[href="/client-props/bob"]');
        await heading(page, 'bob');
        await page.goBack();
        await heading(page, 'ada');
        expect(await source(page)).toBe('client');
        expect(page.url()).toBe(BASE + '/client-props/ada');

        expect(pageDataRequests).toEqual([]);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it("drops the previous page's head and keeps the layout's shared data", async () => {
      const { page } = await openHub();
      const description = () => page.locator('meta[name="description"]').count();
      try {
        expect(await description()).toBe(1);
        await page.click('a[href="/client-props/ada"]');
        await heading(page, 'ada');
        // React's playground sets a titleTemplate; the others have none.
        await page.waitForFunction(() => /^Profile ada( \| .+)?$/.test(document.title));
        // The hub's head() added the description; the site defaults have none.
        expect(await description()).toBe(0);
        expect(await page.locator('nav').textContent()).toMatch(/ Pages Demo/);
      } finally {
        await page.context().close();
      }
    });

    it('prefetches its code but no page data', async () => {
      const { page, pageDataRequests } = await openHub();
      try {
        await page.hover('a[href="/client-props/grace"]');
        await page.waitForTimeout(300);
        await page.click('a[href="/client-props/grace"]');
        await heading(page, 'grace');
        expect(await source(page)).toBe('client');
        expect(pageDataRequests).toEqual([]);
      } finally {
        await page.context().close();
      }
    });

    it('runs the loader when clientProps returns undefined, and on router.refresh()', async ({
      expect,
    }) => {
      const { page, pageDataRequests } = await openHub();
      try {
        await page.click('a[href="/client-props/loader"]');
        await heading(page, 'loader');
        expect(await source(page)).toBe('loader');
        expect(pageDataRequests).toEqual(['/client-props/loader visit']);

        await page.click('a[href="/client-props/bob"]');
        await heading(page, 'bob');
        expect(await source(page)).toBe('client');
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await expect.poll(() => source(page)).toBe('loader');
        expect(pageDataRequests).toEqual(['/client-props/loader visit', '/client-props/bob visit']);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('asks the server for a URL only middleware rewrites to the page', async () => {
      const { page, pageDataRequests } = await openHub();
      try {
        await page.click('a[href="/client-props-alias/ada"]');
        await heading(page, 'ada');
        expect(await source(page)).toBe('loader');
        expect(pageDataRequests).toEqual(['/client-props-alias/ada visit']);
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    if (coverage === 'full') {
      it('reloads once when a newer deployment removed its code', async () => {
        const { page, pageDataRequests } = await openHub();
        try {
          const loaded = new Set(
            await page.evaluate(() =>
              performance.getEntriesByType('resource').map((entry) => entry.name),
            ),
          );
          // The tab's build is gone: chunks it has not loaded fail, and the server
          // answers page data from another build.
          let deployed = true;
          await page.route('**/*', async (route) => {
            const request = route.request();
            if (request.headers()['x-voidpages'] === 'true') {
              deployed = false;
              const response = await route.fetch();
              await route.fulfill({
                response,
                headers: { ...response.headers(), 'x-voidpages-build': 'newer-build' },
              });
            } else if (
              deployed &&
              request.resourceType() === 'script' &&
              !loaded.has(request.url())
            ) {
              await route.abort();
            } else {
              await route.fallback();
            }
          });
          await Promise.all([page.waitForEvent('load'), page.click('a[href="/client-props/ada"]')]);
          await heading(page, 'ada');
          expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBeUndefined();
          expect(page.url()).toBe(BASE + '/client-props/ada');
          expect(await source(page)).toBe('loader');
          expect(pageDataRequests).toEqual(['/client-props/ada visit']);
        } finally {
          await page.context().close();
        }
      });
    }
  });

  if (coverage === 'smoke') {
    it('SPA navigation: home → users', async () => {
      const page = await newPage();

      try {
        await page.goto(BASE + '/');
        await waitForHydration(page);

        // Set a marker to detect if a full page reload happens
        await page.evaluate(() => {
          (window as TestWindow).__SPA_MARKER = true;
        });

        await page.click('a[href="/users"]');
        await page.waitForFunction(() =>
          document.querySelector('h1')?.textContent?.includes('Users'),
        );

        expect(page.url()).toBe(BASE + '/users');
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);

        const text = await page.textContent('body');
        expect(text).toContain('Alice');
        expect(text).toContain('Bob');
      } finally {
        await page.context().close();
      }
    });
    return;
  }

  it('restores document scroll after reload', async ({ expect }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/scroll-restoration');
      await waitForHydration(page);
      await page.mouse.move(400, 400);
      await page.mouse.wheel(0, 3500);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(3500);
      await page.reload();
      await waitForHydration(page);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(3500);
    } finally {
      await page.context().close();
    }
  });

  it('restores scroll on SPA Back after visiting a shorter page', async ({ expect }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/scroll-restoration');
      await waitForHydration(page);
      await page.mouse.move(400, 400);
      await page.mouse.wheel(0, 3500);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(3500);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.getByTestId('scroll-row-30').getByRole('link', { name: 'Visit Users' }).click();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      await page.goBack();
      await page.getByRole('heading', { name: 'Scroll restoration' }).waitFor();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(3500);
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('hard-reloads a legacy navigation and resumes current-client navigation', async () => {
    const page = await newPage();
    let legacyRequests = 0;
    const versions: Array<string | undefined> = [];
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.route('**/users', async (route) => {
        const headers = route.request().headers();
        if (headers['x-voidpages'] === 'true') {
          versions.push(headers['x-voidpages-version']);
          delete headers['x-voidpages-version'];
          legacyRequests++;
        }
        await route.continue({ headers });
      });
      await page.goto(BASE + '/');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.click('nav a[href="/users"]');
      await page.waitForURL(BASE + '/users');
      await waitForHydration(page);
      expect(legacyRequests).toBeGreaterThan(0);
      expect(versions.every((version) => version === PAGES_PROTOCOL_VERSION)).toBe(true);
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBeUndefined();
      expect(await page.textContent('body')).toContain('Alice');
      await page.unroute('**/users');
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.click('nav a[href="/"]');
      await page.waitForURL(BASE + '/');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('replaces shared data when a page response omits a previous key', async () => {
    const page = await newPage();
    await page.route('**/users', async (route) => {
      if (route.request().headers()['x-voidpages'] !== 'true') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const pageData = decodePageData<Record<string, unknown>>(await response.json());
      await route.fulfill({
        response,
        body: serializePageData({ ...pageData, shared: {} }),
      });
    });

    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);
      expect(await page.locator('nav span').textContent()).toContain('Pages Demo');

      await page.click('a[href="/users"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      await page.waitForFunction(() => document.querySelector('nav span')?.textContent === '');

      await page.click('a[href="/"]');
      await page.waitForFunction(() =>
        document.querySelector('nav span')?.textContent?.includes('Pages Demo'),
      );
    } finally {
      await page.context().close();
    }
  });

  it('hydrates rich page props and streamed deferred results', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/deferred');
      await waitForHydration(page);
      await page.getByTestId('deferred-date').waitFor();
      expect(await page.getByTestId('page-date').textContent()).toBe('2026-11-08T00:00:00.000Z');
      expect(await page.getByTestId('deferred-date').textContent()).toBe(
        '2026-11-08T00:00:00.000Z',
      );
    } finally {
      await page.context().close();
    }
  });

  it('revisits prefetched deferred pages without nesting their resolved props', async () => {
    const page = await newPage();
    let deferredRequests = 0;
    page.on('request', (request) => {
      if (request.url() === BASE + '/deferred') {
        deferredRequests++;
      }
    });
    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      const prefetched = page.waitForResponse(
        (response) =>
          response.url() === BASE + '/deferred' &&
          response.request().headers()['purpose'] === 'prefetch',
      );
      await page.hover('a[href="/deferred"]');
      await (await prefetched).json();
      for (let visit = 0; visit < 3; visit++) {
        await page.click('a[href="/deferred"]');
        await page.waitForFunction(() =>
          document.querySelector('[data-testid="deferred-resolved"]')?.textContent?.includes('42'),
        );
        expect(await page.getByTestId('page-date').textContent()).toBe('2026-11-08T00:00:00.000Z');
        expect(await page.getByTestId('deferred-date').textContent()).toBe(
          '2026-11-08T00:00:00.000Z',
        );
        expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
        await page.click('a[href="/"]');
        await page.waitForFunction(() => window.location.pathname === '/');
      }
      expect(deferredRequests).toBe(1);
    } finally {
      await page.context().close();
    }
  });

  // The longer journey also covers both forward navigation steps and their
  // rendered data, so separate list/detail browser contexts add no coverage.
  it('browser back/forward navigation', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (
        message.type() === 'error' ||
        (message.type() === 'warning' && /\[Vue warn\]|hydrat/i.test(message.text()))
      ) {
        errors.push(message.text());
      }
    });

    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);
      expect(await page.locator('h1').textContent()).toContain('Welcome');
      expect(errors).toEqual([]);
      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });

      await page.click('a[href="/users"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(page.url()).toBe(BASE + '/users');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      expect(await page.textContent('body')).toContain('Bob');

      await page.click('a[href="/users/1"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Alice'),
      );
      expect(page.url()).toBe(BASE + '/users/1');
      expect(await page.textContent('body')).toContain('alice@example.com');

      await page.goBack();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(page.url()).toBe(BASE + '/users');

      await page.goBack();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Welcome'),
      );
      expect(page.url()).toBe(BASE + '/');

      await page.goForward();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(page.url()).toBe(BASE + '/users');
    } finally {
      await page.context().close();
    }
  });

  it('Form preserves a draft and displays quota failures until retry is available', async () => {
    const page = await newPage();
    let submissions = 0;
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    try {
      await page.clock.install();
      await page.route('**/users', async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        submissions++;
        await route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'usage_limit',
            resource: 'ai',
            reason: 'rate_limit',
            message: 'Your draft is still editable.',
            retryAt,
          }),
        });
      });
      await page.goto(BASE + '/users');
      await waitForHydration(page);
      await page.locator('form input').nth(0).fill('Quota draft');
      await page.locator('form input').nth(1).fill('quota@example.com');
      await page.click('button[type="submit"]');
      await page.waitForFunction(() =>
        document
          .querySelector('[data-void-form-error]')
          ?.textContent?.includes('Your draft is still editable.'),
      );
      expect(await page.locator('form input').nth(0).inputValue()).toBe('Quota draft');
      expect(await page.locator('form').getAttribute('aria-busy')).toBe('false');
      expect(await page.locator('[role="alert"]').textContent()).toContain('Try again after');
      await page.locator('form input').nth(0).fill('Edited draft');
      await page.click('button[type="submit"]');
      expect(submissions).toBe(1);
      await page.clock.fastForward(61_000);
      const retried = page.waitForRequest(
        (request) => request.method() === 'POST' && request.url() === BASE + '/users',
      );
      await page.click('button[type="submit"]');
      await retried;
      expect(submissions).toBe(2);
      expect(await page.locator('form input').nth(0).inputValue()).toBe('Edited draft');
    } finally {
      await page.context().close();
    }
  });

  it('form resets preserve nested snapshots and update dirty state after repeated submits', async ({
    expect,
  }) => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const initial = { profile: { name: '' }, tags: [] };
    const edited = { profile: { name: 'edited' }, tags: ['edited'] };

    try {
      await page.goto(BASE + '/form-reset');
      await waitForHydration(page);

      for (const automatic of [false, true]) {
        const form = page.getByTestId(automatic ? 'automatic-form' : 'manual-form');
        async function assertState(data: typeof edited, dirty: boolean) {
          await expect
            .poll(async () => ({
              data: await readJsonText(form.getByTestId('values')),
              dirty: await form.getByTestId('dirty').textContent(),
            }))
            .toEqual({ data, dirty: String(dirty) });
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await form.getByRole('button', { name: 'Edit', exact: true }).click();
          await assertState(edited, true);
          await form.getByRole('button', { name: 'Reset current', exact: true }).click();
          await assertState(initial, false);
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await form.getByRole('button', { name: 'Edit', exact: true }).click();
          const response = page.waitForResponse(
            (response) =>
              response.url() === BASE + '/form-reset' && response.request().method() === 'POST',
          );
          await form.getByRole('button', { name: 'Save', exact: true }).click();
          expect((await response).ok()).toBe(true);
          await assertState(automatic ? initial : edited, false);
          expect(await form.getByTestId('success').textContent()).toBe('true');
          if (!automatic) {
            await form.getByRole('button', { name: 'Edit', exact: true }).click();
            await assertState({ ...edited, tags: ['edited', 'edited'] }, true);
            await form.getByRole('button', { name: 'Reset current', exact: true }).click();
            await assertState(edited, false);
            await form.getByRole('button', { name: 'Reset profile', exact: true }).click();
            await assertState({ profile: { name: '' }, tags: ['edited'] }, true);
            await form.getByRole('button', { name: 'Reset initial', exact: true }).click();
            await assertState(initial, true);
          }
        }
      }
      expect(errors).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  describe('form field errors', () => {
    async function openForm() {
      const page = await newPage();
      await page.goto(BASE + '/form-errors');
      await waitForHydration(page);
      return page;
    }

    it('keeps authentication and server failures inline and allows retrying with the draft intact', async ({
      expect,
    }) => {
      const page = await openForm();
      const errors: Array<string> = [];
      page.on('pageerror', (error) => errors.push(error.message));
      let status = 401;
      await page.route('**/form-errors', async (route) => {
        if (route.request().method() !== 'POST' || status === 200) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify({ errors: { email: 'Not a validation failure' } }),
        });
      });
      try {
        await page.getByLabel('Email', { exact: true }).fill('draft@example.com');
        await page.getByLabel('Name', { exact: true }).fill('Keep this draft');
        for (const failureStatus of [401, 403, 503]) {
          status = failureStatus;
          await page.getByRole('button', { name: 'Save', exact: true }).click();
          await expect
            .poll(() => page.getByTestId('action-error').textContent())
            .toBe(String(status));
          expect(await page.getByLabel('Email', { exact: true }).inputValue()).toBe(
            'draft@example.com',
          );
          expect(await page.getByLabel('Name', { exact: true }).inputValue()).toBe(
            'Keep this draft',
          );
          expect(await page.getByTestId('errors').textContent()).toBe('{}');
        }
        status = 200;
        const retry = page.waitForResponse(
          (response) =>
            response.url() === BASE + '/form-errors' && response.request().method() === 'POST',
        );
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        expect((await retry).status()).toBe(200);
        await expect
          .poll(() => page.getByRole('button', { name: 'Save', exact: true }).isEnabled())
          .toBe(true);
        await expect.poll(() => page.getByTestId('action-error').textContent()).toBe('');
        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    });

    it('preserves new client validation errors and clears only edited fields', async ({
      expect,
    }) => {
      const page = await openForm();
      const readErrors = () => readJsonText(page.getByTestId('errors'));
      try {
        await page.getByRole('button', { name: 'Set errors', exact: true }).click();
        await expect.poll(readErrors).toEqual({
          email: 'Email invalid',
          name: 'Name invalid',
          profile: 'Profile invalid',
          tags: 'Tags invalid',
        });
        await page.getByLabel('Email', { exact: true }).fill('invalid');
        await expect.poll(readErrors).toEqual({
          email: 'Client email invalid',
          name: 'Name invalid',
          profile: 'Profile invalid',
          tags: 'Tags invalid',
        });
        await page.getByLabel('Name', { exact: true }).fill('Alice');
        await page.getByLabel('Email', { exact: true }).fill('alice@example.com');
        await expect.poll(readErrors).toEqual({ profile: 'Profile invalid', tags: 'Tags invalid' });
        await page.getByRole('button', { name: 'Clear all', exact: true }).click();
        await expect.poll(readErrors).toEqual({});
      } finally {
        await page.context().close();
      }
    });

    it('clears errors after repeated nested object and array edits', async ({ expect }) => {
      const page = await openForm();
      const readErrors = () => readJsonText(page.getByTestId('errors'));
      try {
        for (let edit = 0; edit < 3; edit++) {
          await page.getByRole('button', { name: 'Set nested errors', exact: true }).click();
          await expect
            .poll(readErrors)
            .toEqual({ profile: 'Profile invalid', tags: 'Tags invalid' });
          await page.getByLabel('Profile', { exact: true }).fill('Name ' + edit);
          await expect.poll(readErrors).toEqual({ tags: 'Tags invalid' });
          await page.getByRole('button', { name: 'Add tag', exact: true }).click();
          await expect.poll(readErrors).toEqual({});
        }
      } finally {
        await page.context().close();
      }
    });

    it('merges client and server errors without reviving cleared errors', async ({ expect }) => {
      const page = await openForm();
      const readErrors = () => readJsonText(page.getByTestId('errors'));
      try {
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect
          .poll(readErrors)
          .toEqual({ email: 'Email is required', name: 'Name is required' });
        await page.getByRole('button', { name: 'Set nested errors', exact: true }).click();
        await expect.poll(readErrors).toEqual({
          email: 'Email is required',
          name: 'Name is required',
          profile: 'Profile invalid',
          tags: 'Tags invalid',
        });
        await page.getByRole('button', { name: 'Clear email', exact: true }).click();
        await page.getByLabel('Name', { exact: true }).fill('Alice');
        await expect.poll(readErrors).toEqual({ profile: 'Profile invalid', tags: 'Tags invalid' });
        await page.getByRole('button', { name: 'Clear all', exact: true }).click();
        await expect.poll(readErrors).toEqual({});
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect.poll(readErrors).toEqual({ email: 'Email is required' });
        await page.getByLabel('Email', { exact: true }).fill('alice@example.com');
        await expect.poll(readErrors).toEqual({});
      } finally {
        await page.context().close();
      }
    });
  });

  it('form validation errors display', async () => {
    const page = await newPage();

    try {
      await page.goto(BASE + '/users');
      await waitForHydration(page);

      await page.click('button[type="submit"]');
      await page.waitForFunction(() => document.body?.textContent?.includes('Name is required'));

      const text = await page.textContent('body');
      expect(text).toContain('Name is required');
      expect(text).toContain('Email is required');

      // User list should still be present (GET re-ran)
      expect(text).toContain('Alice');
      expect(text).toContain('Bob');
    } finally {
      await page.context().close();
    }
  });

  it('form submission adds a user and navigates to its detail', { concurrent: false }, async () => {
    const page = await newPage();
    const id = crypto.randomUUID();
    const name = `Browser Dana ${id}`;
    const email = `dana-${id}@example.com`;

    try {
      await page.goto(BASE + '/users');
      await waitForHydration(page);

      await page.fill('input:near(:text("Name:"))', name);
      await page.fill('input:near(:text("Email:"))', email);
      await page.click('button[type="submit"]');
      await page.waitForFunction((value) => document.body?.textContent?.includes(value), name);
      const submittedText = await page.textContent('body');
      expect(submittedText).not.toContain('Name is required');
      expect(submittedText).not.toContain('Email is required');
      expect(page.url()).toBe(BASE + '/users');

      await page.getByRole('link', { name, exact: true }).click();
      await page.waitForFunction(
        (value) => document.querySelector('h1')?.textContent?.includes(value),
        name,
      );

      expect(page.url()).toMatch(/\/users\/\d+$/);
      const text = await page.textContent('body');
      expect(text).toContain(name);
      expect(text).toContain(email);
    } finally {
      await page.context().close();
    }
  });

  it('Link composes user onClick before SPA navigation', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.click('[data-testid="onclick-link"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );

      expect(await page.evaluate(() => (window as TestWindow).__linkOnClick)).toBe(true);
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBe(true);
      expect(page.url()).toBe(BASE + '/users');
    } finally {
      await page.context().close();
    }
  });

  it('Link respects onClick preventDefault', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await page.click('[data-testid="prevented-click-link"]');
      await page.waitForFunction(() => (window as TestWindow).__preventedClick === true);

      expect(page.url()).toBe(BASE + '/link-behavior');
    } finally {
      await page.context().close();
    }
  });

  it('Link supports cancellable onNavigate', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await page.click('[data-testid="prevented-navigate-link"]');
      await page.waitForFunction(() => (window as TestWindow).__preventedNavigate === true);

      expect(page.url()).toBe(BASE + '/link-behavior');
    } finally {
      await page.context().close();
    }
  });

  it('Link replace updates the current history entry', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);

      await page.click('a[href="/link-behavior"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Link Behavior'),
      );
      await waitForHydration(page);

      await page.click('[data-testid="replace-link"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(page.url()).toBe(BASE + '/users');

      await page.goBack();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Welcome'),
      );
      expect(page.url()).toBe(BASE + '/');
    } finally {
      await page.context().close();
    }
  });

  it('Link reloadDocument uses browser navigation', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await page.evaluate(() => {
        (window as TestWindow).__SPA_MARKER = true;
      });
      await page.click('[data-testid="reload-link"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );

      expect(page.url()).toBe(BASE + '/users');
      expect(await page.evaluate(() => (window as TestWindow).__SPA_MARKER)).toBeUndefined();
    } finally {
      await page.context().close();
    }
  });

  it('Link leaves target and download links to the browser', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      const popupPromise = page.context().waitForEvent('page');
      await page.click('[data-testid="blank-link"]');
      const popup = await popupPromise;
      await popup.waitForLoadState();
      expect(page.url()).toBe(BASE + '/link-behavior');
      expect(popup.url()).toBe(BASE + '/users');
      await popup.close();

      const downloadPromise = page.waitForEvent('download');
      await page.click('[data-testid="download-link"]');
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('users.html');
      expect(page.url()).toBe(BASE + '/link-behavior');
      await download.delete();
    } finally {
      await page.context().close();
    }
  });

  it('Link merges GET data into href and navigation URL', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      const href = await page.getAttribute('[data-testid="query-data-link"]', 'href');
      expect(href).toBe('/link-behavior?tag=a&tag=b&page=2&active=true');

      await page.click('[data-testid="query-data-link"]');
      await page.waitForURL(BASE + '/link-behavior?tag=a&tag=b&page=2&active=true');
      expect(page.url()).toBe(BASE + '/link-behavior?tag=a&tag=b&page=2&active=true');
    } finally {
      await page.context().close();
    }
  });
}

export type PagesFramework = 'react' | 'vue' | 'svelte' | 'solid';

const HEAD_OVERRIDE_SERVER = {
  '_head.ts': `import { defineHead } from 'void';
export const pageHead = (title: string) =>
  defineHead(() => ({
    title,
    titleTemplate: '%s | Head Demo',
    link: [
      { rel: 'icon', href: '/favicon.ico', sizes: '16x16' },
      { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
      { rel: 'icon', type: 'image/svg+xml', href: '/app.svg' },
    ],
  }));
`,
  'index.server.ts': `import { pageHead } from './_head';
export const head = pageHead('~ada');
`,
  'next.server.ts': `import { pageHead } from './_head';
export const head = pageHead('Next');
`,
};

// Each Profile learns the name after it mounts, as it would from a client-side cache. The page
// sets its own head too: Profile, its child, must win even though its effects run first.
const HEAD_OVERRIDE_PAGES: Record<PagesFramework, Record<string, string>> = {
  react: {
    'next.tsx': `export default function Page() { return <h1>Next</h1>; }
`,
    'index.tsx': `import { useEffect, useState } from 'react';
import { Link, useHead } from '@void/react';
function Profile() {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => setName('Ada Lovelace'), []);
  useHead({
    title: name ? '~ada · ' + name : '~ada',
    link: [{ rel: 'icon', href: '/avatars/ada.png' }],
  });
  return <h1>{name ?? '~ada'}</h1>;
}
export default function Page() {
  useHead({ title: 'Ada', link: [{ rel: 'icon', href: '/parent.png' }] });
  const [shown, setShown] = useState(true);
  return <>
    {shown && <Profile />}
    <button onClick={() => setShown(!shown)}>{shown ? 'Hide' : 'Show'}</button>
    <Link href="/head-override/next">Next</Link>
  </>;
}
`,
  },
  vue: {
    'next.vue': `<template><h1>Next</h1></template>
`,
    '_Profile.vue': `<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useHead } from '@void/vue';
const name = ref<string | null>(null);
onMounted(() => {
  name.value = 'Ada Lovelace';
});
useHead(() => ({
  title: name.value ? '~ada · ' + name.value : '~ada',
  link: [{ rel: 'icon', href: '/avatars/ada.png' }],
}));
</script>
<template><h1>{{ name ?? '~ada' }}</h1></template>
`,
    'index.vue': `<script setup lang="ts">
import { ref } from 'vue';
import { Link, useHead } from '@void/vue';
import Profile from './_Profile.vue';
useHead({ title: 'Ada', link: [{ rel: 'icon', href: '/parent.png' }] });
const shown = ref(true);
</script>
<template>
  <Profile v-if="shown" />
  <button @click="shown = !shown">{{ shown ? 'Hide' : 'Show' }}</button>
  <Link href="/head-override/next">Next</Link>
</template>
`,
  },
  svelte: {
    'next.svelte': `<h1>Next</h1>
`,
    '_Profile.svelte': `<script lang="ts">
  import { onMount } from 'svelte';
  import { useHead } from '@void/svelte';
  let name = $state<string | null>(null);
  onMount(() => {
    name = 'Ada Lovelace';
  });
  useHead(() => ({
    title: name ? '~ada · ' + name : '~ada',
    link: [{ rel: 'icon', href: '/avatars/ada.png' }],
  }));
</script>
<h1>{name ?? '~ada'}</h1>
`,
    'index.svelte': `<script lang="ts">
  import { Link, useHead } from '@void/svelte';
  import Profile from './_Profile.svelte';
  useHead({ title: 'Ada', link: [{ rel: 'icon', href: '/parent.png' }] });
  let shown = $state(true);
</script>
{#if shown}<Profile />{/if}
<button onclick={() => (shown = !shown)}>{shown ? 'Hide' : 'Show'}</button>
<Link href="/head-override/next">Next</Link>
`,
  },
  solid: {
    'next.tsx': `export default function Page() { return <h1>Next</h1>; }
`,
    'index.tsx': `import { createSignal, onMount, Show } from 'solid-js';
import { Link, useHead } from '@void/solid';
function Profile() {
  const [name, setName] = createSignal<string | null>(null);
  onMount(() => setName('Ada Lovelace'));
  useHead(() => ({
    title: window.localStorage.getItem('profile-title') ?? (name() ? '~ada · ' + name() : '~ada'),
    link: [{ rel: 'icon', href: '/avatars/ada.png' }],
  }));
  return <h1>{name() ?? '~ada'}</h1>;
}
export default function Page() {
  useHead({ title: 'Ada', link: [{ rel: 'icon', href: '/parent.png' }] });
  const [shown, setShown] = createSignal(true);
  return <>
    <Show when={shown()}><Profile /></Show>
    <button onClick={() => setShown(!shown())}>{shown() ? 'Hide' : 'Show'}</button>
    <Link href="/head-override/next">Next</Link>
  </>;
}
`,
  },
};

// Middleware gives the section a default title and a template. The layout prefixes every page's
// title with an unread count through `useHead({ titleTemplate })`, which has no title of its own.
const HEAD_PREFIX_MIDDLEWARE = `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.path.startsWith('/head-prefix')) {
    c.set('headDefaults', {
      ...c.get('headDefaults'),
      title: 'Head Demo',
      titleTemplate: '%s | Head Demo',
      link: [{ rel: 'stylesheet', href: './styles/theme.css' }],
    });
  }
  await next();
});
`;

const HEAD_LINKS_MIDDLEWARE = `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.path.startsWith('/users')) {
    c.set('headDefaults', {
      ...c.get('headDefaults'),
      link: [
        { rel: 'canonical', href: c.req.path },
        { rel: 'alternate', hreflang: 'en', href: '/en' },
        { rel: 'alternate', hreflang: 'de', href: '/de' },
        { rel: 'alternate', hreflang: 'fr', href: '/fr' },
        { rel: 'stylesheet', href: './styles/theme.css' },
      ],
    });
  }
  await next();
});
`;

const HEAD_PREFIX_LINKS = `<Link href="/head-prefix">Inbox</Link>
  <Link href="/head-prefix/untitled">Untitled</Link>
  <Link href="/head-override/next">Leave</Link>`;

const HEAD_PREFIX_PAGES: Record<PagesFramework, Record<string, string>> = {
  react: {
    'layout.tsx': `import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useHead } from '@void/react';
import './layout.css';
export default function Layout({ children }: { children: ReactNode }) {
  const [unread, setUnread] = useState(0);
  useHead({ titleTemplate: unread ? '(' + unread + ') %s' : undefined });
  return <>
    <button onClick={() => setUnread(unread + 1)}>Unread</button>
    ${HEAD_PREFIX_LINKS}
    {children}
  </>;
}
`,
    'index.tsx': `export default function Page() { return <h1>Inbox</h1>; }
`,
    'untitled.tsx': `export default function Page() { return <h1>Untitled</h1>; }
`,
  },
  vue: {
    'layout.vue': `<script setup lang="ts">
import { ref } from 'vue';
import { Link, useHead } from '@void/vue';
import './layout.css';
const unread = ref(0);
useHead(() => ({ titleTemplate: unread.value ? '(' + unread.value + ') %s' : undefined }));
</script>
<template>
  <button @click="unread++">Unread</button>
  ${HEAD_PREFIX_LINKS}
  <slot />
</template>
`,
    'index.vue': `<template><h1>Inbox</h1></template>
`,
    'untitled.vue': `<template><h1>Untitled</h1></template>
`,
  },
  svelte: {
    'layout.svelte': `<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Link, useHead } from '@void/svelte';
  import './layout.css';
  let { children }: { children: Snippet } = $props();
  let unread = $state(0);
  useHead(() => ({ titleTemplate: unread ? '(' + unread + ') %s' : undefined }));
</script>
<button onclick={() => unread++}>Unread</button>
${HEAD_PREFIX_LINKS}
{@render children()}
`,
    'index.svelte': `<h1>Inbox</h1>
`,
    'untitled.svelte': `<h1>Untitled</h1>
`,
  },
  solid: {
    'layout.tsx': `import { createSignal } from 'solid-js';
import type { JSX } from 'solid-js';
import { Link, useHead } from '@void/solid';
import './layout.css';
export default function Layout(props: { children: JSX.Element }) {
  const [unread, setUnread] = createSignal(0);
  useHead(() => ({ titleTemplate: unread() ? '(' + unread() + ') %s' : undefined }));
  return <>
    <button onClick={() => setUnread(unread() + 1)}>Unread</button>
    ${HEAD_PREFIX_LINKS}
    {props.children}
  </>;
}
`,
    'index.tsx': `export default function Page() { return <h1>Inbox</h1>; }
`,
    'untitled.tsx': `export default function Page() { return <h1>Untitled</h1>; }
`,
  },
};

/**
 * Write the `/head-override` and `/head-prefix` pages that {@link registerSharedClientTests}
 * uses for `useHead` and title templates.
 */
export async function writeHeadOverrideFixture(
  root: string,
  framework: PagesFramework,
): Promise<void> {
  const write = async (dir: string, files: Record<string, string>) => {
    await mkdir(join(root, dir), { recursive: true });
    await Promise.all(
      Object.entries(files).map(async ([file, source]) => {
        await writeFile(join(root, dir, file), source);
      }),
    );
  };
  await write('pages/head-override', {
    ...HEAD_OVERRIDE_SERVER,
    ...HEAD_OVERRIDE_PAGES[framework],
  });
  await write('pages/head-prefix', {
    'index.server.ts': `import { defineHead } from 'void';
export const head = defineHead(() => ({ title: 'Inbox' }));
`,
    ...HEAD_PREFIX_PAGES[framework],
    'layout.css': ':root { --accent: layout; }\n',
  });
  // What `./styles/theme.css` resolves to on `/users` and `/head-prefix`, on `/users/1`, and on
  // `/head-prefix/untitled`.
  await write('public/styles', { 'theme.css': ':root { --theme: list; --accent: theme; }\n' });
  await write('public/users/styles', { 'theme.css': ':root { --theme: detail; }\n' });
  await write('public/head-prefix/styles', {
    'theme.css': ':root { --theme: untitled; --accent: theme; }\n',
  });
  await write('middleware', {
    '03.head-prefix.ts': HEAD_PREFIX_MIDDLEWARE,
    '04.head-links.ts': HEAD_LINKS_MIDDLEWARE,
  });
}
