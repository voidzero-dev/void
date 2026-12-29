import { join } from 'node:path';
import type { Browser } from 'playwright';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'navigation-fallback');
let server: ViteDevServer;
let browser: Browser;
let base: string;

beforeAll(async () => {
  server = await createServer({
    root: FIXTURE,
    configFile: false,
    // Match the adapter's React setup so dependency discovery cannot reload
    // the bare fixture while a page is mounting or a navigation is gated.
    resolve: { dedupe: ['react', 'react-dom'] },
    optimizeDeps: {
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom',
        'react-dom/client',
        'react-dom/server',
      ],
    },
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  base = server.resolvedUrls!.local[0];
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

it.each([
  { method: 'POST', fallback: true },
  { method: 'GET', fallback: false },
  { method: 'POST', fallback: false },
])(
  'retains the pending destination and $method through rendering (fallback: $fallback)',
  async ({ method, fallback }) => {
    const page = await browser.newPage();
    const destination = '/dashboard?tab=traffic#details';
    await page.route('**/dashboard?tab=traffic', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        body: JSON.stringify({
          component: 'dashboard',
          props: {},
          params: {},
          shared: {},
          url: '/dashboard?tab=traffic',
          errors: null,
        }),
      }),
    );
    try {
      await page.goto(new URL(fallback ? '/' : '/?fallback=off', base).href);
      await page.locator('#app[data-hydrated="true"]').waitFor();
      await page.evaluate(
        async ({ destination, method }) => {
          window.__navigationSnapshots = [];
          window.__navigateInAction(destination, method);
        },
        { destination, method },
      );
      await page.waitForFunction(() => typeof window.__finishAction === 'function');
      await expect
        .poll(() => page.evaluate(() => window.__navigationSnapshots.at(-1)?.state))
        .toBe('loading');
      const snapshots = await page.evaluate(() => window.__navigationSnapshots);
      const pending = snapshots.filter((navigation) => navigation.state !== 'idle');
      expect(pending.length).toBeGreaterThan(0);
      expect(pending).toEqual(
        pending.map((navigation) => ({
          ...navigation,
          location: new URL(destination, base).href,
          method,
        })),
      );
      expect(snapshots.at(-1)?.state).toBe('loading');
      await page.evaluate(() => window.__finishAction!());
      await expect
        .poll(() => page.evaluate(() => window.__navigationSnapshots.at(-1)?.state))
        .toBe('idle');
    } finally {
      await page.evaluate(() => window.__finishAction?.());
      await page.close();
    }
  },
);

it.each(['render', 'data'] as const)(
  'rejects a visit waiting for %s if the current page throws before the response',
  async (resolveOn) => {
    const page = await browser.newPage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/dashboard', async (route) => {
      await gate;
      await route.abort();
    });
    try {
      await page.goto(new URL('/?fallback=off&throwOnLoad', base).href);
      await page.locator('#app[data-hydrated="true"]').waitFor();
      const visit = () =>
        page.evaluate(
          (resolveOn) =>
            window.__tryVisit('/dashboard', resolveOn === 'data' ? { resolveOn } : {}).then(
              () => 'resolved',
              (error: unknown) => (error instanceof Error ? error.message : String(error)),
            ),
          resolveOn,
        );
      await expect(visit()).resolves.toBe('Failed to render loading state');
      // A saved router cannot render into the unmounted root either.
      await expect(visit()).resolves.toBe('Failed to render loading state');
    } finally {
      release();
      await page.close();
    }
  },
);

it('restores document history scroll after the initial Suspense content commits', async () => {
  const page = await browser.newPage();
  const releasePage = async () => {
    await page.waitForFunction(
      () =>
        typeof (window as Window & { __resolveScrollPage?: () => void }).__resolveScrollPage ===
        'function',
    );
    // Hold the initial render past the startup frame, then let React commit it.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    await page.evaluate(() =>
      (window as Window & { __resolveScrollPage?: () => void }).__resolveScrollPage!(),
    );
    await page.getByRole('heading', { name: 'Delayed scroll page' }).waitFor();
  };
  try {
    await page.goto(new URL('/scroll.html', base).href);
    await releasePage();
    await page.mouse.move(400, 400);
    await page.mouse.wheel(0, 3500);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(3500);
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    await page.locator('[data-row="30"] a').click();
    await page.getByRole('heading', { name: 'Home' }).waitFor();
    const response = await page.goBack();
    if (response) {
      expect(response.status()).toBe(200);
    }
    expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(timeOrigin);
    await releasePage();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(3500);
  } finally {
    await page.close();
  }
});

it('shows the destination fallback before page data resolves', async () => {
  const page = await browser.newPage();
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await page.route('**/dashboard', async (route) => {
    if (route.request().headers()['x-voidpages'] !== 'true') {
      await route.continue();
      return;
    }
    await responseGate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      body: JSON.stringify({
        component: 'dashboard',
        props: {},
        params: {},
        shared: {},
        url: '/dashboard',
        errors: null,
      }),
    });
  });

  try {
    await page.goto(base);
    await page.getByRole('button', { name: 'Dashboard' }).click();
    await page.getByRole('heading', { name: 'Loading dashboard' }).waitFor({ state: 'visible' });
    expect(await page.getByRole('heading', { name: 'Home' }).count()).toBe(0);
    releaseResponse();
    await page.getByRole('heading', { name: 'Dashboard loaded' }).waitFor({ state: 'visible' });
    expect(page.url()).toBe(new URL('/dashboard', base).href);
  } finally {
    releaseResponse();
    await page.close();
  }
});

it.each([
  { way: 'a refresh', url: '/draft#guard', _refresh: true },
  { way: 'a visit to its query', url: '/draft?tab=2#guard', _refresh: false },
])('asks before another page replaces one after $way', async ({ url, _refresh }) => {
  const page = await browser.newPage();
  let component = 'draft';
  let gate = Promise.resolve();
  let release = () => {};
  await page.route(/\/draft(\?|$)/, async (route) => {
    await gate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      body: JSON.stringify({
        component,
        props: {},
        params: {},
        shared: {},
        url: '/draft',
        errors: null,
      }),
    });
  });
  try {
    await page.goto(base);
    await page.locator('#app[data-hydrated="true"]').waitFor();
    await page.evaluate(() => window.__visit('/draft#guard'));
    await page.getByLabel('Draft').fill('Unsaved');

    // The session ends, so the answer is another page. Only a visit shows the fallback until then.
    component = 'dashboard';
    gate = new Promise((resolve) => {
      release = resolve;
    });
    await page.evaluate(([url, _refresh]) => void window.__tryVisit(url, { _refresh }), [
      url,
      _refresh,
    ] as const);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    expect(await page.getByLabel('Draft').isVisible()).toBe(_refresh);
    expect(await page.getByRole('heading', { name: 'Loading dashboard' }).count()).toBe(
      _refresh ? 0 : 1,
    );
    release();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    expect(await page.getByLabel('Draft').inputValue()).toBe('Unsaved');
    expect(await page.getByRole('heading', { name: 'Dashboard loaded' }).count()).toBe(0);
  } finally {
    release();
    await page.close();
  }
});

it.each([
  { change: 'path', first: '/draft', second: '/dashboard' },
  { change: 'query', first: '/draft?tab=a', second: '/draft?tab=b' },
  { change: 'query, with a hash', first: '/draft?tab=a#top', second: '/draft?tab=b#top' },
  { change: 'hash', first: '/draft#one', between: '/dashboard', second: '/draft#two' },
  { change: 'nothing', first: '/draft', between: '/dashboard', second: '/draft' },
])(
  'shows the fallback only for a refresh of the page that Back or Forward loads (new $change)',
  async ({ first, between, second }) => {
    const page = await browser.newPage();
    let gate = Promise.resolve();
    let release = () => {};
    await page.route(/\/(draft|dashboard)(\?|$)/, async (route) => {
      const { pathname, search } = new URL(route.request().url());
      if (route.request().method() === 'GET') {
        await gate;
      }
      // A refresh ends the visit that Back started, and its request.
      await route
        .fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
          body: JSON.stringify({
            component: pathname.slice(1),
            props: {},
            params: {},
            shared: {},
            url: pathname + search,
            errors: null,
          }),
        })
        .catch(() => {});
    });
    const fallback = page.getByRole('heading', { name: 'Loading dashboard' });
    const shown = page.getByRole('heading', { name: /Draft page|Dashboard loaded/ });
    /** Until the last refresh is done. */
    const idle = () => page.evaluate(() => window.__refreshed);
    /** An action clears the saved page data, so Back and Forward have to load their page. */
    const act = async (url: string, replace: boolean) => {
      await page.evaluate(
        ([url, replace]) => window.__tryVisit(url, { method: 'POST', replace }).then(() => {}),
        [url, replace] as const,
      );
    };
    const hold = () => {
      gate = new Promise((resolve) => {
        release = resolve;
      });
    };
    const refresh = async () => {
      const requested = page.waitForRequest(/\/(draft|dashboard)(\?|$)/);
      await page.evaluate(() => {
        window.__refreshed = window.__refresh().then(() => {});
      });
      await requested;
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
    };
    const expectOnScreen = async (url: string) => {
      expect(page.url()).toBe(new URL(url, base).href);
      expect([await shown.isVisible(), await fallback.isVisible()]).toEqual([true, false]);
    };
    const refreshInPlace = async (url: string) => {
      hold();
      await refresh();
      await expectOnScreen(url);
      release();
      await idle();
    };
    const move = async (steps: number, url: string) => {
      hold();
      await page.evaluate((steps) => history.go(steps), steps);
      await fallback.waitFor();
      await refresh();
      expect(page.url()).toBe(new URL(url, base).href);
      expect([await shown.isVisible(), await fallback.isVisible()]).toEqual([false, true]);
      release();
      await shown.waitFor();
      await idle();
      await expectOnScreen(url);
    };
    try {
      await page.goto(base);
      await page.locator('#app[data-hydrated="true"]').waitFor();
      await act(first, false);
      if (between) {
        await act(between, false);
      }
      await act(second, false);
      await refreshInPlace(second);
      await act(second, true);
      await move(between ? -2 : -1, first);
      await refreshInPlace(first);
      await act(first, true);
      await move(between ? 2 : 1, second);
      await refreshInPlace(second);
    } finally {
      release();
      await page.close();
    }
  },
);

it('keeps the page on screen for a refresh after Back to another hash of it', async () => {
  const page = await browser.newPage();
  let gate = Promise.resolve();
  let release = () => {};
  await page.route(/\/draft$/, async (route) => {
    await gate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      body: JSON.stringify({ component: 'draft', props: {}, params: {}, url: '/draft' }),
    });
  });
  try {
    await page.goto(base);
    await page.locator('#app[data-hydrated="true"]').waitFor();
    await page.evaluate(() => window.__tryVisit('/draft#one').then(() => {}));
    await page.evaluate(() => window.__tryVisit('/draft#two').then(() => {}));
    for (const direction of ['back', 'forward'] as const) {
      const moved = page.waitForURL(direction === 'back' ? '**/draft#one' : '**/draft#two');
      await page.evaluate((direction) => history[direction](), direction);
      await moved;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      const requested = page.waitForRequest(/\/draft$/);
      await page.evaluate(() => void window.__refresh());
      await requested;
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      expect(await page.getByLabel('Draft').isVisible()).toBe(true);
      release();
    }
  } finally {
    release();
    await page.close();
  }
});

it('keeps the address of the query that Back loads when a refresh would drop unsaved changes', async () => {
  const page = await browser.newPage();
  let gate = Promise.resolve();
  let release = () => {};
  await page.route(/\/draft\?/, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    if (route.request().method() === 'GET') {
      await gate;
    }
    await route
      .fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        body: JSON.stringify({ component: 'draft', props: {}, params: {}, url: pathname + search }),
      })
      .catch(() => {});
  });
  try {
    // Without a navigation fallback, the page stays editable while Back loads.
    await page.goto(`${base}?fallback=off`);
    await page.locator('#app[data-hydrated="true"]').waitFor();
    for (const url of ['/draft?tab=a#guard', '/draft?tab=b#guard']) {
      await page.evaluate((url) => window.__tryVisit(url, { method: 'POST' }).then(() => {}), url);
    }
    await page.getByLabel('Draft').fill('Unsaved');
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const loading = page.waitForRequest(/\/draft\?tab=a$/);
    await page.evaluate(() => history.back());
    await loading;
    const refreshing = page.waitForRequest(/\/draft\?tab=a$/, { timeout: 5000 });
    await page.evaluate(() => void window.__refresh({ preserveState: false }));
    await refreshing;
    expect(page.url()).toBe(new URL('/draft?tab=a#guard', base).href);
    release();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    await page.waitForURL('**/draft?tab=b#guard');
    expect(await page.getByLabel('Draft').inputValue()).toBe('Unsaved');
  } finally {
    release();
    await page.close();
  }
});

it('restores the previous page when the destination request fails', async () => {
  const page = await browser.newPage();
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await page.route('**/dashboard', async (route) => {
    await responseGate;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      body: 'invalid json',
    });
  });

  try {
    await page.goto(base);
    await page.getByRole('button', { name: 'Dashboard' }).click();
    await page.getByRole('heading', { name: 'Loading dashboard' }).waitFor({ state: 'visible' });
    releaseResponse();
    await page.getByRole('heading', { name: 'Home' }).waitFor({ state: 'visible' });
    expect(page.url()).toBe(base);
  } finally {
    releaseResponse();
    await page.close();
  }
});

it('returns to the initial page before its shell refresh finishes', async () => {
  const page = await browser.newPage();
  const diagnostics = collectBrowserDiagnostics(page);
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  await page.route('**/*', async (route) => {
    if (route.request().headers()['x-voidpages'] !== 'true') {
      await route.continue();
      return;
    }
    const path = new URL(route.request().url()).pathname;
    if (path === '/') {
      await refreshGate;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      body: JSON.stringify({
        component: path === '/' ? 'home' : 'dashboard',
        props: {},
        params: {},
        shared: {},
        url: path,
        errors: null,
      }),
    });
  });

  try {
    await page.goto(base);
    const initialLayout = await page
      .locator('[data-layout-instance]')
      .getAttribute('data-layout-instance');
    await page.getByRole('button', { name: 'Dashboard' }).click();
    await page.getByRole('heading', { name: 'Dashboard loaded' }).waitFor({ state: 'visible' });
    const fallbackMounts = await page.evaluate(
      () =>
        (window as Window & { __navigationFallbackMounts?: number }).__navigationFallbackMounts ??
        0,
    );
    expect(await page.locator('[data-layout-instance]').getAttribute('data-layout-instance')).toBe(
      initialLayout,
    );
    const refresh = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/' && request.headers()['purpose'] === 'prefetch',
    );
    await page.getByRole('button', { name: 'Home' }).click();
    await page.getByRole('heading', { name: 'Home' }).waitFor({ state: 'visible' });
    await refresh;
    expect(
      await page.evaluate(
        () =>
          (window as Window & { __navigationFallbackMounts?: number }).__navigationFallbackMounts ??
          0,
      ),
    ).toBe(fallbackMounts);
    expect(await page.locator('[data-layout-instance]').getAttribute('data-layout-instance')).toBe(
      initialLayout,
    );
    expect(page.url()).toBe(base);
  } catch (error) {
    throw new Error(`Initial-page shell refresh failed:\n${diagnostics()}`, { cause: error });
  } finally {
    releaseRefresh();
    await page.close();
  }
});

it('shows a visited page without remounting the fallback while refreshing it', async () => {
  const page = await browser.newPage();
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  await page.route('**/dashboard', async (route) => {
    if (route.request().headers()['purpose'] === 'prefetch') {
      await refreshGate;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      body: JSON.stringify({
        component: 'dashboard',
        props: {},
        params: {},
        shared: {},
        url: '/dashboard',
        errors: null,
      }),
    });
  });

  try {
    await page.goto(base);
    await page.getByRole('button', { name: 'Dashboard' }).click();
    await page.getByRole('heading', { name: 'Dashboard loaded' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Home' }).click();
    await page.getByRole('heading', { name: 'Home' }).waitFor({ state: 'visible' });
    const fallbackMounts = await page.evaluate(
      () =>
        (window as Window & { __navigationFallbackMounts?: number }).__navigationFallbackMounts ??
        0,
    );
    const refresh = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/dashboard' &&
        request.headers()['purpose'] === 'prefetch',
    );
    await page.getByRole('button', { name: 'Dashboard' }).click();
    await page.getByRole('heading', { name: 'Dashboard loaded' }).waitFor({ state: 'visible' });
    await refresh;
    expect(
      await page.evaluate(
        () =>
          (window as Window & { __navigationFallbackMounts?: number }).__navigationFallbackMounts ??
          0,
      ),
    ).toBe(fallbackMounts);
  } finally {
    releaseRefresh();
    await page.close();
  }
});

it("gives each page its own prefetch signal, and keeps the leaving page's during a transition", async () => {
  const page = await browser.newPage();
  for (const path of ['signal', 'slow']) {
    await page.route(`**/${path}`, async (route) => {
      if (route.request().headers()['x-voidpages'] !== 'true') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        body: JSON.stringify({
          component: path,
          props: {},
          params: {},
          shared: {},
          url: `/${path}`,
          errors: null,
        }),
      });
    });
  }
  const signals = () =>
    page.evaluate(() => {
      const own = window.__prefetchSignals;
      return {
        signalRender: window.__renderSignals['/signal'] === own['/signal'],
        leaving: window.__leavingSignal === own['/signal'],
        slowRender: window.__renderSignals['/slow'] === own['/slow'],
        distinct: !!own['/signal'] && !!own['/slow'] && own['/signal'] !== own['/slow'],
      };
    });

  try {
    // Without a navigation fallback, the page on screen stays while the next one suspends.
    await page.goto(`${base}?fallback=off`);
    await page.getByRole('heading', { name: 'Home' }).waitFor();
    await page.evaluate(() => window.__visit('/signal'));
    await page.getByRole('heading', { name: 'Signal page' }).waitFor();
    await page.evaluate(() => window.__visit('/slow'));
    await page.waitForFunction(() => window.__slowPageRendering === true);
    // A shallow change to the leaving page must not be replayed onto the suspended page.
    await page.evaluate(() => window.__visit('/signal?panel=1', { shallow: true }));
    await page.waitForURL('**/signal?panel=1');
    await page.getByRole('button', { name: 'Read signal' }).click();
    await page.evaluate(() => window.__resolveSlowPage?.());
    await page.getByRole('heading', { name: 'Slow page' }).waitFor();
    expect(await page.locator('output').textContent()).toBe('/slow');
    expect(await signals()).toEqual({
      signalRender: true,
      leaving: true,
      slowRender: true,
      distinct: true,
    });
  } finally {
    await page.evaluate(() => window.__resolveSlowPage?.()).catch(() => {});
    await page.close();
  }
});

it('keeps the page and its draft when an action answers while the next page is still rendering', async () => {
  const page = await browser.newPage();
  const pageData = (component: string) => ({
    status: 200,
    contentType: 'application/json',
    headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    body: JSON.stringify({
      component,
      props: {},
      params: {},
      shared: {},
      url: `/${component}`,
      errors: null,
    }),
  });
  await page.route('**/slow', async (route) => {
    if (route.request().headers()['x-voidpages'] !== 'true') {
      await route.continue();
      return;
    }
    await route.fulfill(pageData('slow'));
  });
  await page.route('**/draft', async (route) => {
    if (route.request().headers()['x-voidpages'] !== 'true') {
      await route.continue();
      return;
    }
    await route.fulfill(
      route.request().method() === 'POST'
        ? { status: 409, contentType: 'text/plain', body: 'Conflict' }
        : pageData('draft'),
    );
  });

  try {
    // Without a navigation fallback, the draft page stays while the next one suspends.
    await page.goto(`${base}?fallback=off`);
    await page.getByRole('heading', { name: 'Home' }).waitFor();
    await page.evaluate(() => window.__visit('/draft'));
    await page.getByRole('heading', { name: 'Draft page' }).waitFor();
    await page.getByLabel('Draft').fill('Unsaved words');
    await page.evaluate(() => window.__visit('/slow'));
    await page.waitForFunction(() => window.__slowPageRendering === true);
    const conflict = page.waitForResponse(
      (response) => response.url().endsWith('/draft') && response.status() === 409,
    );
    await page.getByRole('button', { name: 'Save' }).click();
    await conflict;
    // The superseded render can now finish.
    await page.evaluate(() => window.__resolveSlowPage?.());
    await page.waitForTimeout(300);

    expect(await page.getByRole('heading', { name: 'Slow page' }).count()).toBe(0);
    expect(await page.getByLabel('Draft').inputValue()).toBe('Unsaved words');
    expect(new URL(page.url()).pathname).toBe('/draft');

    // Recovery belongs to the draft on screen, even after the cancelled render.
    await page.getByLabel('Draft').fill('Render failure');
    await page.locator('#app').waitFor({ state: 'detached' });
    expect(new URL(page.url()).pathname).toBe('/draft');
  } finally {
    await page.evaluate(() => window.__resolveSlowPage?.()).catch(() => {});
    await page.close();
  }
});

it('commits the destination when its layout effect starts an action that fails', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/draft', async (route) => {
      await route.fulfill(
        route.request().method() === 'POST'
          ? { status: 409, contentType: 'text/plain', body: 'Conflict' }
          : {
              status: 200,
              contentType: 'application/json',
              headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
              body: JSON.stringify({
                component: 'draft',
                props: { saveOnMount: true },
                url: '/draft',
              }),
            },
      );
    });
    await page.goto(`${base}?fallback=off`);
    await page.getByRole('heading', { name: 'Home' }).waitFor();
    const conflict = page.waitForResponse((r) => r.status() === 409);
    await page.evaluate(() => window.__visit('/draft'));
    await conflict;
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 1500 }).toBe('/draft');
    expect(await page.locator('output').textContent()).toBe('/draft');
  } finally {
    await page.close();
  }
});
