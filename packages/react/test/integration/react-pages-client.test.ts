import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { describe, expect, it, beforeAll, afterAll, vi } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
  waitForServer,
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
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { decodePageData, deserializePageData } from '../../../void/src/pages/serialize.ts';

declare global {
  interface Window {
    __SPA_MARKER?: boolean;
    __visitAwaitObserved?: string | null;
    __visitAwaitRenders?: number;
    __hashNavigationReady?: boolean;
    __headRefs?: {
      font: Element | null;
      stylesheet: Element | null;
    };
  }
}

type NavElement = HTMLElement & { __stamp?: number };
type PageHead = {
  title: string;
  meta: ReadonlyArray<Record<string, unknown>>;
};

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
// Both server groups build and serve one isolated copy of the playground, never its source.
let fixture: IsolatedPlayground | undefined;
let REACT_PAGES_ROOT: string;
let REACT_PAGES_LAYOUT: string;
let LATE_WORKER_DEPS_ROOT: string;
const OPTIMIZER_PROBE_FILES = {
  '_optimizer-helper.ts': `import { value } from '@void-repro/worker-only';
export const readWorkerValue = () => value;`,
  '_optimizer-browser.ts': `export { value } from '@void-repro/browser-only';`,
  'optimizer-probe/[id].tsx': `import { value } from '../_optimizer-browser';
export default function Probe() { return <p>{value}</p>; }`,
  'optimizer-probe/[id].server.ts': `import { defineHandler } from 'void/handler';
import { readWorkerValue } from '../_optimizer-helper';
export const loader = defineHandler(() => ({ value: readWorkerValue() }));`,
  'optimizer-island.island.tsx': `import Probe from './_OptimizerIsland' with { island: 'load' };
import { readWorkerValue } from './_optimizer-helper';
export default function IslandPage() { return <><p>{readWorkerValue()}</p><Probe /></>; }`,
  '_OptimizerIsland.tsx': `import { value } from '@void-repro/island-only';
export default function Probe() { return <p>{value}</p>; }`,
};
// `pages/image.tsx`: srcset widths follow Next.js (the smallest configured size
// at least 1x and 2x the width), and React renders `srcSet` with that casing.
const IMAGE_ENDPOINT = '/_void/image?url=%2Fvoid-image-test.png';
const FIXED_IMAGE_HTML =
  '<img alt="Void image test" data-testid="image-fixed" loading="lazy" width="640" height="320" decoding="async" data-nimg="1" style="color:transparent"' +
  ` srcSet="${IMAGE_ENDPOINT}&amp;w=640&amp;q=75 1x, ${IMAGE_ENDPOINT}&amp;w=1920&amp;q=75 2x"` +
  ` src="${IMAGE_ENDPOINT}&amp;w=1920&amp;q=75"/>`;
// `ReactDOM.preload` puts the link at the start of the rendered page, inside `#app`.
const PRELOAD_IMAGE_LINK = `<div id="app"><link rel="preload" as="image" imageSrcSet="${IMAGE_ENDPOINT}&amp;w=384&amp;q=75 1x, ${IMAGE_ENDPOINT}&amp;w=640&amp;q=75 2x"/>`;
const IMAGE_TEST_IDS = ['image-fixed', 'image-preload', 'image-fill', 'image-static'];
let DEV_BASE: string;
let PREVIEW_BASE: string;

let browser: Browser;

function writeLateWorkerDep(
  name: string,
  source: string,
  exports: string | Record<string, string> = './index.js',
) {
  const packageDir = join(LATE_WORKER_DEPS_ROOT, name);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: `@void-repro/${name}`,
      version: '1.0.0',
      type: 'module',
      exports,
    }),
  );
  writeFileSync(join(packageDir, 'index.js'), source);
}

function installLateWorkerDeps() {
  rmSync(LATE_WORKER_DEPS_ROOT, { recursive: true, force: true });
  writeLateWorkerDep('worker-only', 'export const value = "Worker value";', {
    workerd: './index.js',
  });
  writeLateWorkerDep('browser-only', 'export const value = "Browser value";');
  writeLateWorkerDep('island-only', 'export const value = "Island value";');
  for (const [file, source] of Object.entries(OPTIMIZER_PROBE_FILES)) {
    const path = join(REACT_PAGES_ROOT, 'pages', file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, source);
  }
  writeLateWorkerDep(
    'boundary',
    `import React from 'react';
export function Boundary({ children }) {
  return React.createElement(React.Fragment, null, children);
}
`,
  );
  writeLateWorkerDep(
    'cva',
    `export function cva(base) {
  return () => base;
}
`,
  );
  writeLateWorkerDep(
    'merge',
    `export function merge(...values) {
  return values.filter(Boolean).join(' ');
}
`,
  );
  writeLateWorkerDep(
    'slot',
    `import React from 'react';
export function Slot({ children }) {
  return React.Children.only(children);
}
`,
  );
  writeLateWorkerDep(
    'stack',
    `import React from 'react';
export default function Stack({ children, className }) {
  return React.createElement(
    'div',
    { className, style: { display: 'flex', flexDirection: 'column' } },
    children,
  );
}
`,
  );
}

function lateWorkerDepLayout() {
  return `import type { ReactNode } from 'react';
import { Boundary } from '@void-repro/boundary';
import { cva } from '@void-repro/cva';
import { merge } from '@void-repro/merge';
import { Slot } from '@void-repro/slot';
import Stack from '@void-repro/stack';

await new Promise((resolve) => setTimeout(resolve, 1000));
const { Link, useShared } = await import('@void/react');

const rootClass = cva('late-worker-dep-probe');

export default function Layout({ children }: { children: ReactNode }) {
  const shared = useShared();
  return (
    <Boundary>
      <Slot>
        <Stack className={merge(rootClass())}>
          <nav>
            <Link href="/" prefetch>
              Home
            </Link>{' '}
            |{' '}
            <Link href="/users" prefetch>
              Users
            </Link>{' '}
            |{' '}
            <Link href="/blog" prefetch>
              Blog
            </Link>{' '}
            |{' '}
            <Link href="/deferred" prefetch>
              Deferred
            </Link>{' '}
            |{' '}
            <Link href="/router-params" prefetch>
              Router Params
            </Link>{' '}
            |{' '}
            <Link href="/live" prefetch>
              Live
            </Link>{' '}
            |{' '}
            <Link href="/action-error" prefetch>
              Form Lab
            </Link>{' '}
            | <span>{shared.appName}</span>
          </nav>
          <hr />
          {children}
        </Stack>
      </Slot>
    </Boundary>
  );
}
`;
}

beforeAll(async () => {
  fixture = createIsolatedPlayground(ROOT, 'playground/react-pages');
  REACT_PAGES_ROOT = fixture.root;
  REACT_PAGES_LAYOUT = join(REACT_PAGES_ROOT, 'pages/layout.tsx');
  LATE_WORKER_DEPS_ROOT = join(REACT_PAGES_ROOT, 'node_modules/@void-repro');
  const statusFixture = join(REACT_PAGES_ROOT, 'pages/navigation-status');
  mkdirSync(statusFixture);
  writeFileSync(
    join(statusFixture, 'index.tsx'),
    'export default function Page() { return null; }',
  );
  writeFileSync(
    join(statusFixture, 'next.tsx'),
    'export default function Page() { return <h1>Arrived</h1>; }',
  );
  writeFileSync(
    join(statusFixture, 'layout.tsx'),
    `
import { useLayoutEffect, useRef } from 'react';
import { Link, NavigationContext, useLinkStatus, useNavigation, useRouter } from '@void/react';
const href = '/navigation-status/next';
function Reader({ id }: { id: string }) {
  const { state } = useNavigation();
  const { pending } = useLinkStatus(href);
  const commits = useRef<HTMLOutputElement>(null);
  useLayoutEffect(() => {
    commits.current!.textContent += state + '/' + pending + ' ';
  }, [state, pending]);
  return <section id={id}><output ref={commits} /><Link href={href} prefetch={false}>
    {({ pending }) => pending ? 'pending' : 'idle'}
  </Link></section>;
}
export default function Layout({ children }: { children: React.ReactNode }) {
  const url = useRouter().url;
  return <><Reader id="outer" /><NavigationContext.Provider
    value={{ state: 'loading', method: 'GET', location: new URL(href, url) }}>
    <Reader id="scoped" />
  </NavigationContext.Provider>{children}</>;
}`,
  );
  browser = await launchPagesBrowser();
});

/** Width of a PNG from its IHDR chunk. */
async function pngWidth(response: Response): Promise<number> {
  return Buffer.from(await response.arrayBuffer()).readUInt32BE(16);
}

/** Every `Image` on `/image` loads through the endpoint and hydrates cleanly. */
async function expectImagePageHydrates(base: string) {
  const context = await browser.newContext();
  const errors: Array<string> = [];
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('console', (msg) => {
      if (msg.type() === 'error' || /hydrat/i.test(msg.text())) {
        errors.push(msg.text());
      }
    });
    page.on('pageerror', (error) => {
      errors.push(error.message);
    });

    await page.goto(`${base}/image`);
    await page.waitForSelector('#app[data-hydrated="true"]');
    await page.waitForFunction(
      (ids) =>
        ids.every((id) => {
          const img = document.querySelector<HTMLImageElement>(`[data-testid="${id}"]`);
          return img?.complete && img.naturalWidth > 0;
        }),
      IMAGE_TEST_IDS,
    );

    const fixed = await page.evaluate(() => {
      const img = document.querySelector<HTMLImageElement>('[data-testid="image-fixed"]')!;
      return {
        naturalWidth: img.naturalWidth,
        srcset: img.getAttribute('srcset'),
        currentSrc: new URL(img.currentSrc).pathname + new URL(img.currentSrc).search,
      };
    });
    expect(fixed).toEqual({
      naturalWidth: 640,
      srcset: `${IMAGE_ENDPOINT}&w=640&q=75 1x, ${IMAGE_ENDPOINT}&w=1920&q=75 2x`,
      currentSrc: `${IMAGE_ENDPOINT}&w=640&q=75`,
    });
    expect(await page.getAttribute('[data-testid="image-static"]', 'src')).toMatch(
      /^\/_void\/image\?url=%2F/,
    );
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

afterAll(async () => {
  await browser?.close();
  fixture?.cleanup();
});

function defineClientTests(getBase: () => string, coverage: 'smoke' | 'full' = 'full') {
  // Cold dev clients each load the unbundled module graph. Keep that smoke
  // group serial; the full production contract still runs concurrently.
  const clientSuite = coverage === 'smoke' ? describe : describe.concurrent;
  clientSuite('shared client behavior', () => registerClientTests(getBase, coverage));
  describe.concurrent('deferred hydration', () => defineDeferredHydrationTests(getBase));
}

function defineDeferredHydrationTests(getBase: () => string) {
  it('still reports real hydration errors on a page with deferred props', async () => {
    const page = await browser.newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.route('**/deferred', async (route) => {
        const response = await route.fetch();
        const html = await response.text();
        expect(html).toContain('Deferred Page</h1>');
        await route.fulfill({
          response,
          body: html.replace('Deferred Page</h1>', 'Stale server heading</h1>'),
        });
      });
      await page.goto(getBase() + '/deferred');
      await page.getByTestId('deferred-resolved').waitFor();
      await page.waitForFunction(
        () => document.querySelector('h1')?.textContent === 'Deferred Page',
      );
      expect(errors.some((error) => /hydration|#418/i.test(error))).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('deferred props: useId hydrates without mismatches or recoverable errors', async () => {
    const page = await browser.newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text());
      }
    });
    try {
      await page.goto(getBase() + '/deferred');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="deferred-resolved"]'));
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLElement>('[data-testid="deferred-title"]')?.dataset.clientId,
      );

      const ids = await page.evaluate(() => {
        const title = document.querySelector<HTMLElement>('[data-testid="deferred-title"]')!;
        return { server: title.id, client: title.dataset.clientId };
      });
      expect(ids.server).toBe(ids.client);
      expect(errors).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
}

function defineTransitionAwaitTests(getBase: () => string, serverOutput: () => string = () => '') {
  describe.concurrent('React action completion', { retry: 0 }, () => {
    const cases = ['transition', 'form-action', 'action-state', 'plain', 'use-form'] as const;

    for (const operation of ['visit', 'refresh'] as const) {
      it.for(['transition', 'form-action', 'action-state', 'plain'] as const)(
        `router.${operation} with resolveOn data resolves when awaited from %s`,
        async (mode, { expect }) => {
          const context = await browser.newContext();
          const page = await context.newPage();
          const diagnostics = collectBrowserDiagnostics(page);
          const errors: Array<string> = [];
          page.on('pageerror', (error) => errors.push(error.message));
          let releaseResponse!: () => void;
          const responseGate = new Promise<void>((resolve) => {
            releaseResponse = resolve;
          });
          try {
            const url = `${getBase()}/transition-await`;
            const documentResponse = await page.goto(url);
            expect(documentResponse?.status()).toBe(200);
            await page.waitForSelector('#app[data-hydrated="true"]');
            await page.getByTestId('operation').selectOption(operation);
            await page.route('**/transition-await*', async (route) => {
              if (route.request().method() === 'GET') {
                await responseGate;
              }
              await route.continue();
            });
            const button = page.getByTestId(mode);
            const [response] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  new URL(response.url()).pathname === '/transition-await' &&
                  response.request().method() === 'GET' &&
                  Boolean(response.request().headers()['x-voidpages']),
              ),
              (async () => {
                await button.click();
                await expect.poll(() => button.textContent()).toBe('pending');
                releaseResponse();
              })(),
            ]);
            expect(response.status()).toBe(200);
            expect(
              decodePageData<{ props: { revision: string } }>(await response.json()).props.revision,
            ).toBe('updated');
            await expect
              .poll(() => page.getByTestId('completed').textContent(), { timeout: 2000 })
              .toBe('complete');
            await expect.poll(() => page.getByTestId('revision').textContent()).toBe('updated');
            await expect.poll(() => button.textContent()).toBe('run');
            expect(page.url()).toBe(operation === 'visit' ? `${url}?visited=1` : url);
            expect(errors).toEqual([]);
          } catch (error) {
            throw new Error(`${diagnostics()}\nServer output:\n${serverOutput()}`, {
              cause: error,
            });
          } finally {
            releaseResponse();
            await context.close();
          }
        },
      );
    }

    it.for(cases)('action resolves when awaited from %s', async (mode, { expect }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const diagnostics = collectBrowserDiagnostics(page);
      const errors: Array<string> = [];
      page.on('pageerror', (error) => errors.push(error.message));
      let releaseResponse!: () => void;
      const responseGate = new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });

      try {
        const documentResponse = await page.goto(`${getBase()}/transition-await`);
        expect(documentResponse?.status()).toBe(200);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await expect.poll(() => page.getByTestId('revision').textContent()).toBe('initial');
        await page.route('**/transition-await*', async (route) => {
          await responseGate;
          await route.continue();
        });
        const button = page.getByTestId(mode);
        const [response] = await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === '/transition-await' &&
              Boolean(response.request().headers()['x-voidpages']),
          ),
          (async () => {
            await button.click();
            await expect.poll(() => button.textContent()).toBe('pending');
            releaseResponse();
          })(),
        ]);
        expect(response.status()).toBe(200);
        expect(
          decodePageData<{ props: { revision: string } }>(await response.json()).props.revision,
        ).toBe('updated');

        // The server has finished. Awaiting its result must not keep React's
        // Action pending forever or prevent the new page from committing.
        await expect
          .poll(() => page.getByTestId('completed').textContent(), { timeout: 2000 })
          .toBe('complete');
        await expect.poll(() => page.getByTestId('revision').textContent()).toBe('updated');
        await expect.poll(() => button.textContent()).toBe('run');
        expect(errors).toEqual([]);
      } catch (error) {
        throw new Error(`${diagnostics()}\nServer output:\n${serverOutput()}`, { cause: error });
      } finally {
        releaseResponse();
        await context.close();
      }
    });

    it.for(['action', 'visit', 'refresh'] as const)(
      '%s preserves optimistic state and stays pending through the Action and Suspense',
      async (operation, { expect }) => {
        const context = await browser.newContext();
        const page = await context.newPage();
        const diagnostics = collectBrowserDiagnostics(page);
        const errors: Array<string> = [];
        page.on('pageerror', (error) => errors.push(error.message));
        let releaseResponse!: () => void;
        const responseGate = new Promise<void>((resolve) => {
          releaseResponse = resolve;
        });
        try {
          const url = `${getBase()}/transition-await`;
          const documentResponse = await page.goto(url);
          expect(documentResponse?.status()).toBe(200);
          await page.waitForSelector('#app[data-hydrated="true"]');
          await page.getByTestId('operation').selectOption(operation);
          const method = operation === 'action' ? 'POST' : 'GET';
          await page.route('**/transition-await*', async (route) => {
            if (route.request().method() === method) {
              await responseGate;
            }
            await route.continue();
          });
          const button = page.getByTestId('async-contract');
          // Cold dev compilation can exceed expect.poll's one-second default on
          // Windows. Wait for the server before checking the Action continuation.
          const [response] = await Promise.all([
            page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname === '/transition-await' &&
                response.request().method() === method &&
                Boolean(response.request().headers()['x-voidpages']),
            ),
            (async () => {
              await button.click();
              await expect.poll(() => button.textContent()).toBe('pending');
              await expect.poll(() => page.getByTestId('optimistic').textContent()).toBe('saving');
              releaseResponse();
            })(),
          ]);
          expect(response.status()).toBe(200);
          await expect.poll(() => page.getByTestId('data-ready').textContent()).toBe('ready');
          expect(await button.textContent()).toBe('pending');
          expect(await page.getByTestId('optimistic').textContent()).toBe('saving');
          expect(await page.getByTestId('revision').textContent()).toBe('initial');
          expect(page.url()).toBe(url);

          // The caller finishes, but the new page still suspends. The old page,
          // optimistic state and URL must stay until React can commit the new UI.
          await page.evaluate(() => window.dispatchEvent(new Event('finish-action')));
          await page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => resolve());
              }),
          );
          expect(await button.textContent()).toBe('pending');
          expect(await page.getByTestId('optimistic').textContent()).toBe('saving');
          expect(await page.getByTestId('revision').textContent()).toBe('initial');
          expect(page.url()).toBe(url);

          await page.evaluate(() => window.dispatchEvent(new Event('finish-render')));
          await expect.poll(() => page.getByTestId('revision').textContent()).toBe('updated');
          await expect.poll(() => page.getByTestId('optimistic').textContent()).toBe('updated');
          await expect.poll(() => button.textContent()).toBe('run');
          expect(page.url()).toBe(operation === 'visit' ? `${url}?visited=1` : url);
          expect(errors).toEqual([]);
        } catch (error) {
          throw new Error(`${diagnostics()}\nServer output:\n${serverOutput()}`, { cause: error });
        } finally {
          releaseResponse();
          await context.close();
        }
      },
    );
  });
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

  it.for(['default', 'commit'] as const)(
    'router.visit resolves after the React navigation commits with %s completion',
    async (completion) => {
      const page = await newPage();

      try {
        await page.goto(
          BASE + '/visit-await' + (completion === 'commit' ? '?resolveOn=commit' : ''),
        );
        await waitForHydration(page);

        await page.click('button:has-text("Visit users")');
        await page.waitForFunction(() =>
          document.querySelector('h1')?.textContent?.includes('Users'),
        );
        await page.waitForFunction(
          () => window.__visitAwaitObserved !== null && window.__visitAwaitObserved !== undefined,
        );

        const observedHeading = await page.evaluate(() => window.__visitAwaitObserved);
        expect(observedHeading).toBe('Users');
        expect(page.url()).toBe(BASE + '/users');
      } finally {
        await page.context().close();
      }
    },
  );

  it('keeps the current page from re-rendering while a visit loads', async () => {
    const page = await newPage();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });

    try {
      await page.route('**/users', async (route) => {
        if (route.request().headers().accept === 'application/json') {
          await released;
        }
        await route.continue();
      });
      await page.goto(BASE + '/visit-await');
      await waitForHydration(page);
      const renders = await page.evaluate(() => window.__visitAwaitRenders);

      await page.click('nav a[href="/users"]');
      await page.waitForSelector('nav a[href="/users"][data-void-pending]');
      expect(await page.evaluate(() => window.__visitAwaitRenders)).toBe(renders);

      release();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
    } finally {
      release();
      await page.context().close();
    }
  });

  it('hydrates scoped Links and commits pending status together with navigation', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await page.route('**/navigation-status/next', async (route) => {
        await waiting;
        await route.continue();
      });
      await page.goto(BASE + '/navigation-status');
      await waitForHydration(page);
      expect(await page.locator('#scoped a').textContent()).toBe('pending');
      expect(await page.locator('#outer a').textContent()).toBe('idle');
      expect(errors).toEqual([]);
      await page.click('#outer a');
      await page.waitForSelector('#outer a[data-void-pending]');
      const commits = await page.locator('#outer output').textContent();
      expect(commits).toContain('loading/true');
      expect(commits).not.toContain('loading/false');
      release();
      await page.waitForURL('**/navigation-status/next');
      await page.waitForSelector('#outer a:not([data-void-pending])');
      expect(await page.locator('#outer output').textContent()).not.toContain('idle/true');
    } finally {
      release();
      await page.context().close();
    }
  });

  it('router.visit works from an initial layout effect', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
    });

    try {
      await page.goto(BASE + '/initial-redirect');
      await waitForHydration(page);
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );

      expect(page.url()).toBe(BASE + '/users');
      expect(errors).not.toContain('router.visit() called before router initialized');
    } finally {
      await page.context().close();
    }
  });

  it('SPA navigation: loaderless dynamic page exposes current route params', async () => {
    const page = await newPage();

    try {
      await page.goto(BASE + '/router-params');
      await waitForHydration(page);

      await page.click('a[href="/router-params/alpha"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Router Param alpha'),
      );

      expect(page.url()).toBe(BASE + '/router-params/alpha');
      expect(await page.textContent('[data-testid="router-param-id"]')).toBe('alpha');
      expect(await page.textContent('[data-testid="router-path"]')).toBe('/router-params/alpha');

      await page.click('a[href="/router-params/bravo"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Router Param bravo'),
      );

      expect(page.url()).toBe(BASE + '/router-params/bravo');
      expect(await page.textContent('[data-testid="router-param-id"]')).toBe('bravo');
      expect(await page.textContent('[data-testid="router-path"]')).toBe('/router-params/bravo');
    } finally {
      await page.context().close();
    }
  });

  it('client-only page uses the shell on first load and mounts from loader props', async () => {
    const htmlRes = await fetch(BASE + '/client-only');
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('__VOID_PAGE_DATA__');
    expect(html).toContain('data-void-ssr="false"');
    expect(html).toContain('<title>Client-only Route | React Pages Demo</title>');
    expect(html).toContain('React Pages client-only route');
    expect(html).toContain('Client-only Route');
    expect(html).not.toContain('Client-only Page');
    expect(html).not.toContain('client-only page component rendered on the server');

    const page = await newPage();
    try {
      await page.goto(BASE + '/client-only');
      await waitForHydration(page);
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Client-only Page'),
      );

      expect(await page.textContent('[data-testid="client-only-title"]')).toBe('Client-only Route');
      expect(await page.textContent('[data-testid="client-only-marker"]')).toBe(
        'loader-props-available',
      );
    } finally {
      await page.context().close();
    }
  });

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
      expect(navText).toContain('React Pages Demo');
    } finally {
      await page.context().close();
    }
  });

  it('keeps the current route visible while back navigation loads', async () => {
    const page = await newPage();

    try {
      await page.route('**/users?keep-visible=1', async (route) => {
        if (route.request().headers()['x-voidpages']) {
          await new Promise((resolve) => {
            setTimeout(resolve, 750);
          });
        }
        await route.continue();
      });

      await page.goto(BASE + '/users?keep-visible=1');
      await waitForHydration(page);

      await page.click('a[href="/users/1"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Alice'),
      );

      const back = page.goBack({ waitUntil: 'commit' });
      await page.waitForURL(BASE + '/users?keep-visible=1');
      await page.waitForTimeout(50);

      expect(await page.textContent('body')).toContain('alice@example.com');

      await back;
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(await page.textContent('body')).toContain('Bob');
    } finally {
      await page.context().close();
    }
  });

  it('form call-site action errors stay in form state', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
        errors.push(msg.text());
      }
    });
    page.on('pageerror', (error) => {
      errors.push(error.message);
    });

    try {
      await page.goto(BASE + '/action-error');
      await waitForHydration(page);

      await page.click('button:has-text("Trigger conflict")');
      await page.waitForSelector('[data-testid="conflict-error"]');

      expect(await page.textContent('[data-testid="conflict-error"]')).toBe(
        'Conflict body="Conflict"',
      );
      expect(await page.textContent('body')).toContain('Action Error');
      expect(errors).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('deferred props: SPA navigation resolves in browser', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);

      await page.evaluate(() => {
        window.__SPA_MARKER = true;
      });

      // Avoid hover prefetch so this exercises the deferred NDJSON navigation path.
      await page.evaluate(() => {
        document.querySelector<HTMLAnchorElement>('a[href="/deferred"]')?.click();
      });
      await page.waitForFunction(() => document.querySelector('[data-testid="deferred-resolved"]'));

      const text = await page.textContent('[data-testid="deferred-resolved"]');
      expect(text).toContain('Count: 42');
      expect(await page.evaluate(() => window.__SPA_MARKER)).toBe(true);
      expect(page.url()).toBe(BASE + '/deferred');
    } finally {
      await page.context().close();
    }
  });

  it('SPA navigation updates document.title from head()', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);

      expect(await page.title()).toBe('Home | React Pages Demo');

      await page.click('a[href="/users"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      await page.click('a[href="/users/1"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Alice'),
      );
      expect(await page.title()).toBe('Alice | React Pages Demo');

      await page.goBack();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      await page.goBack();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Welcome'),
      );
      expect(await page.title()).toBe('Home | React Pages Demo');

      await page.click('a[href="/deferred"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Deferred'),
      );
      expect(await page.title()).toBe('');

      await page.goBack();
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Welcome'),
      );
      expect(await page.title()).toBe('Home | React Pages Demo');
    } finally {
      await page.context().close();
    }
  });

  it.for(['default', 'data'] as const)(
    'Link ignores aborted GET navigations from interrupted clicks with %s completion',
    async (completion) => {
      const page = await newPage();
      const errors: Array<string> = [];
      page.on('pageerror', (error) => {
        errors.push(error.message);
      });
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          errors.push(msg.text());
        }
      });

      try {
        await page.goto(BASE + '/link-behavior' + (completion === 'data' ? '?resolveOn=data' : ''));
        await waitForHydration(page);

        await page.click('button:has-text("Run interrupted navigation check")');
        await page.waitForFunction(() =>
          document
            .querySelector('[data-testid="abort-navigation-status"]')
            ?.textContent?.startsWith('Passed:'),
        );

        expect(errors.filter((error) => error.includes('Navigation aborted'))).toEqual([]);
        expect(errors.filter((error) => error.includes('AbortError'))).toEqual([]);
      } finally {
        await page.context().close();
      }
    },
  );

  it('Link keeps the current page when the target downloads a file', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
    });

    try {
      // A non-Void response makes the client fall back to a full page load, which only
      // downloads the file, so the current page must stay on screen.
      await page.route(BASE + '/users', (route) =>
        route.fulfill({
          status: 200,
          headers: {
            'content-type': 'text/csv',
            'content-disposition': 'attachment; filename="users.csv"',
          },
          body: 'id,name\n1,Ada\n',
        }),
      );
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      const download = page.waitForEvent('download');
      await page.click('[data-testid="onclick-link"]');
      await download;
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="navigation-state"]')?.textContent === 'idle' &&
          document.querySelector('h1')?.textContent === 'Link Behavior',
      );

      expect(errors).toEqual([]);
      expect(page.url()).toBe(BASE + '/link-behavior');
    } finally {
      await page.context().close();
    }
  });

  it('Link hash navigation runs the navigation lifecycle', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);
      await page.waitForFunction(() => window.__hashNavigationReady === true);

      await page.click('[data-testid="hash-link"]');
      await page.waitForURL(BASE + '/link-behavior#hash-target');
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="navigation-location"]')?.textContent ===
          '/link-behavior#hash-target',
      );

      expect(await page.textContent('[data-testid="navigation-location"]')).toBe(
        '/link-behavior#hash-target',
      );
    } finally {
      await page.context().close();
    }
  });

  it('plain hash anchor navigation does not fetch or replace managed head links', async () => {
    const page = await newPage();
    const requests: Array<string> = [];

    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);
      await page.waitForLoadState('networkidle');

      await page.evaluate(() => {
        window.__headRefs = {
          font: document.querySelector('link[rel="preload"][href="/hash-navigation-test.woff2"]'),
          stylesheet: document.querySelector(
            'link[rel="stylesheet"][href="/hash-navigation-test.css"]',
          ),
        };
      });

      page.on('request', (request) => {
        requests.push(request.url());
      });

      await page.click('[data-testid="plain-hash-link"]');
      await page.waitForURL(BASE + '/link-behavior#plain-hash-target');
      await page.waitForTimeout(100);

      const headRefs = await page.evaluate(() => {
        const refs = window.__headRefs!;
        return {
          fontPreserved:
            refs.font ===
            document.querySelector('link[rel="preload"][href="/hash-navigation-test.woff2"]'),
          stylesheetPreserved:
            refs.stylesheet ===
            document.querySelector('link[rel="stylesheet"][href="/hash-navigation-test.css"]'),
        };
      });
      expect(headRefs).toEqual({ fontPreserved: true, stylesheetPreserved: true });
      expect(
        requests.filter((url) => url.startsWith(BASE) && !url.endsWith('/favicon.ico')),
      ).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
  // The next pushState or replaceState call throws, like a browser that rate-limits history.
  async function failNextHistoryWrite(page: Page, method: 'pushState' | 'replaceState') {
    await page.evaluate((name) => {
      const original = History.prototype[name];
      History.prototype[name] = function () {
        History.prototype[name] = original;
        throw new DOMException('History blocked by test', 'SecurityError');
      };
    }, method);
  }

  async function waitForIdle(page: Page) {
    await page.waitForFunction(
      () => document.querySelector('[data-testid="navigation-state"]')?.textContent === 'idle',
    );
  }

  for (const [link, method] of [
    ['onclick-link', 'pushState'],
    ['replace-link', 'replaceState'],
  ] as const) {
    it(`${link} keeps the current page when ${method} fails`, async () => {
      const page = await newPage();
      const errors: Array<string> = [];
      page.on('pageerror', (error) => {
        errors.push(error.message);
      });

      try {
        await page.goto(BASE + '/link-behavior');
        await waitForHydration(page);
        const heading = await page.textContent('h1');
        await failNextHistoryWrite(page, method);

        await page.click(`[data-testid="${link}"]`);
        await vi.waitFor(() => expect(errors).toContain('History blocked by test'), {
          timeout: 10_000,
        });
        await waitForIdle(page);
        expect(await page.textContent('h1')).toBe(heading);
        expect(page.url()).toBe(BASE + '/link-behavior');

        await page.click(`[data-testid="${link}"]`);
        await page.waitForURL(BASE + '/users');
        await page.waitForFunction(() =>
          document.querySelector('h1')?.textContent?.includes('Users'),
        );
      } finally {
        await page.context().close();
      }
    });
  }
}

describe('react-pages client (dev)', () => {
  let child: ChildProcess | undefined;
  let stderr = '';
  let serverOutput = () => '';
  let originalLayout: string | undefined;
  const coldStartResponses: Array<{ path: string; status: number; body: string }> = [];

  beforeAll(
    async () => {
      originalLayout = readFileSync(REACT_PAGES_LAYOUT, 'utf8');
      installLateWorkerDeps();
      writeFileSync(REACT_PAGES_LAYOUT, lateWorkerDepLayout());

      const serverTimeout = process.platform === 'win32' ? 45_000 : 20_000;
      const server = await startServer((port) => {
        child = spawnFixtureServer(REACT_PAGES_ROOT, 'dev', port);
        stderr = '';
        child.stderr!.on('data', (chunk: Buffer) => {
          stderr += String(chunk);
        });
        return child;
      }, serverTimeout);
      DEV_BASE = server.base;
      serverOutput = server.output;
      const paths = ['/', '/users', '/action-error', '/router-params/alpha', '/visit-await'];
      coldStartResponses.push(
        ...(await Promise.all(
          paths.map(async (path) => {
            const response = await fetch(`${DEV_BASE}${path}`);
            return {
              path,
              status: response.status,
              body: await response.text(),
            };
          }),
        )),
      );

      writeFileSync(REACT_PAGES_LAYOUT, originalLayout);
      originalLayout = undefined;
      await waitForServer(DEV_BASE, 10_000, { rejectBody: 'late-worker-dep-probe' });
    },
    process.platform === 'win32' ? 60_000 : 30_000,
  );

  afterAll(async () => {
    if (originalLayout !== undefined) {
      writeFileSync(REACT_PAGES_LAYOUT, originalLayout);
      originalLayout = undefined;
    }
    if (child) {
      await killChild(child);
    }
    rmSync(LATE_WORKER_DEPS_ROOT, { recursive: true, force: true });
    for (const file of Object.keys(OPTIMIZER_PROBE_FILES)) {
      rmSync(join(REACT_PAGES_ROOT, 'pages', file), { force: true });
    }
    rmSync(join(REACT_PAGES_ROOT, 'pages/optimizer-probe'), { recursive: true, force: true });
  });

  it('dev: prebundles browser roots without scanning server-only dependencies', async () => {
    await vi.waitFor(() => {
      const metadata = JSON.parse(
        readFileSync(join(REACT_PAGES_ROOT, 'node_modules/.vite/deps/_metadata.json'), 'utf8'),
      );
      expect(metadata.optimized).toHaveProperty('@void-repro/browser-only');
      expect(metadata.optimized).toHaveProperty('@void-repro/island-only');
      expect(metadata.optimized).not.toHaveProperty('@void-repro/worker-only');
    });
    expect(stderr).not.toContain('Failed to run dependency scan');
    const response = await fetch(`${DEV_BASE}/optimizer-probe/example`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Browser value');
  });

  it('dev: cold SSR startup does not hit invalid React hook calls', () => {
    expect(coldStartResponses.map(({ path, status }) => ({ path, status }))).toEqual([
      { path: '/', status: 200 },
      { path: '/users', status: 200 },
      { path: '/action-error', status: 200 },
      { path: '/router-params/alpha', status: 200 },
      { path: '/visit-await', status: 200 },
    ]);
    expect(coldStartResponses.find(({ path, body }) => path === '/')?.body).toContain('Welcome');
    expect(coldStartResponses.find(({ path, body }) => path === '/users')?.body).toContain('Alice');
    expect(stderr).not.toContain('Invalid hook call');
    expect(stderr).not.toMatch(/\(void_worker\).*new dependencies optimized: @void-repro/);
  });

  it('dev: client-only shells retain the React preamble and mount loader props', async () => {
    const response = await fetch(`${DEV_BASE}/client-only`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('data-void-ssr="false"');
    expect(html).toContain('__vite_plugin_react_preamble_installed__ = true');
    expect(html).not.toContain('client-only page component rendered on the server');

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${DEV_BASE}/client-only`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await page.textContent('[data-testid="client-only-title"]')).toBe('Client-only Route');
      expect(await page.textContent('[data-testid="client-only-marker"]')).toBe(
        'loader-props-available',
      );
    } finally {
      await context.close();
    }
  });

  registerSharedDevSsrTest({ getBase: () => DEV_BASE, framework: 'React' });

  it('dev: Image renders Next.js markup and one preload link', async () => {
    const response = await fetch(`${DEV_BASE}/image`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(FIXED_IMAGE_HTML);
    expect(html).toContain(PRELOAD_IMAGE_LINK);
    expect(html.match(/<link rel="preload" as="image"/g)).toHaveLength(1);
    expect(html).toContain(
      `<img alt="Void image fill" data-testid="image-fill" loading="lazy" decoding="async" data-nimg="fill" style="position:absolute;height:100%;width:100%;left:0;top:0;right:0;bottom:0;color:transparent" sizes="300px" srcSet="${IMAGE_ENDPOINT}&amp;w=32&amp;q=75 32w,`,
    );
    // `?image` imports carry the file's intrinsic size; dev serves the source path.
    expect(html).toContain(
      '<img alt="Void image static import" data-testid="image-static" loading="lazy" width="48" height="32" decoding="async" data-nimg="1" style="color:transparent" srcSet="/_void/image?url=%2Fsrc%2Fvoid-image-static.png&amp;w=48&amp;q=75 1x, /_void/image?url=%2Fsrc%2Fvoid-image-static.png&amp;w=96&amp;q=75 2x"',
    );
  });

  it('dev: Image endpoint negotiates the format, resizes and validates the width', async () => {
    const webp = await fetch(`${DEV_BASE}${IMAGE_ENDPOINT}&w=640&q=75`, {
      headers: { Accept: 'image/webp,*/*' },
    });
    expect(webp.status).toBe(200);
    expect(webp.headers.get('content-type')).toBe('image/webp');
    expect(webp.headers.get('vary')).toBe('Accept');
    expect(webp.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    await webp.arrayBuffer();

    const png = await fetch(`${DEV_BASE}${IMAGE_ENDPOINT}&w=640&q=75`, {
      headers: { Accept: '*/*' },
    });
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(await pngWidth(png)).toBe(640);

    const invalid = await fetch(`${DEV_BASE}${IMAGE_ENDPOINT}&w=641&q=75`);
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toBe('"w" parameter (width) of 641 is not allowed');
  });

  it('dev: Image hydrates and loads through /_void/image', async () => {
    await expectImagePageHydrates(DEV_BASE);
  });

  it('dev: head tags, pages protocol, form handling, API coexistence', async () => {
    const rootHtml = await (await fetch(`${DEV_BASE}/`)).text();
    expect(rootHtml).toContain('<title>Home | React Pages Demo</title>');
    expect(rootHtml).toContain('<meta charset="utf-8">');
    expect(rootHtml).toContain('<meta name="description" content="React Pages playground home">');
    expect(rootHtml).toContain('<html lang="en"');

    const userHtml = await (await fetch(`${DEV_BASE}/users/1`)).text();
    expect(userHtml).toContain('<title>Alice | React Pages Demo</title>');
    expect(userHtml).toContain('<meta property="og:title" content="Alice">');

    const inertiaRoot = await fetch(`${DEV_BASE}/`, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    expect(inertiaRoot.status).toBe(200);
    expect(inertiaRoot.headers.get('X-VoidPages')).toBe('true');
    const rootPage = decodePageData<{
      component: string;
      props: Record<string, unknown>;
      shared: Record<string, unknown>;
      url: string;
      head: PageHead;
    }>(await inertiaRoot.json());
    expect(rootPage.component).toBe('index');
    expect(rootPage.props).toHaveProperty('title', 'Home');
    expect(rootPage.shared).toHaveProperty('appName', 'React Pages Demo');
    expect(rootPage.url).toBe('/');
    expect(rootPage.head).toBeDefined();
    expect(rootPage.head.title).toBe('Home | React Pages Demo');
    expect(rootPage.head.meta).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'description', content: 'React Pages playground home' }),
      ]),
    );

    const inertiaUsers = await fetch(`${DEV_BASE}/users`, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    expect(inertiaUsers.status).toBe(200);
    const usersPage = decodePageData<{
      component: string;
      props: { users: ReadonlyArray<{ id: number; name: string }> };
    }>(await inertiaUsers.json());
    expect(usersPage.component).toBe('users');
    expect(usersPage.props.users).toHaveLength(2);
    expect(usersPage.props.users[0].name).toBe('Alice');

    const healthRes = await fetch(`${DEV_BASE}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as { status: string };
    expect(healthBody.status).toBe('ok');

    const postValid = await fetch(`${DEV_BASE}/users`, {
      method: 'POST',
      headers: {
        'X-VoidPages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Charlie', email: 'charlie@example.com' }),
    });
    expect(postValid.status).toBe(200);
    const validPage = decodePageData<{
      component: string;
      props: { users: ReadonlyArray<{ id: number; name: string }> };
      errors: Record<string, string> | null;
    }>(await postValid.json());
    expect(validPage.errors).toBeNull();
    expect(validPage.props.users).toHaveLength(3);
    expect(validPage.props.users[2].name).toBe('Charlie');

    const postInvalid = await fetch(`${DEV_BASE}/users`, {
      method: 'POST',
      headers: {
        'X-VoidPages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: '', email: '' }),
    });
    expect(postInvalid.status).toBe(200);
    const invalidPage = decodePageData<{
      component: string;
      props: { users: ReadonlyArray<{ id: number; name: string }> };
      errors: Record<string, string> | null;
    }>(await postInvalid.json());
    expect(invalidPage.errors).not.toBeNull();
    expect(invalidPage.errors!.name).toBe('Name is required');
    expect(invalidPage.errors!.email).toBe('Email is required');
    expect(invalidPage.props.users.length).toBeGreaterThanOrEqual(2);

    const inertiaUser = await fetch(`${DEV_BASE}/users/1`, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    expect(inertiaUser.status).toBe(200);
    const userPage = decodePageData<{
      component: string;
      props: { user: { id: number; name: string; email: string } };
      head: PageHead;
    }>(await inertiaUser.json());
    expect(userPage.component).toBe('users/[id]');
    expect(userPage.props.user.name).toBe('Alice');
    expect(userPage.head.title).toBe('Alice | React Pages Demo');

    const inertiaCharlie = await fetch(`${DEV_BASE}/users/3`, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    expect(inertiaCharlie.status).toBe(200);
    const charliePage = decodePageData<{
      component: string;
      props: { user: { id: number; name: string; email: string } };
    }>(await inertiaCharlie.json());
    expect(charliePage.component).toBe('users/[id]');
    expect(charliePage.props.user.name).toBe('Charlie');
    expect(charliePage.props.user.email).toBe('charlie@example.com');

    const inertiaBlog = await fetch(`${DEV_BASE}/blog`, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    expect(inertiaBlog.status).toBe(200);
    expect(inertiaBlog.headers.get('content-type')).toContain('text/html');
    expect(inertiaBlog.headers.get('X-VoidPages')).toBeNull();
    const inertiaBlogHtml = await inertiaBlog.text();
    expect(inertiaBlogHtml).toContain('data-island=');

    const blogPostInvalid = await fetch(`${DEV_BASE}/blog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '', body: '' }),
    });
    expect(blogPostInvalid.status).toBe(422);
    const invalidBlog = (await blogPostInvalid.json()) as { errors: Record<string, string> };
    expect(invalidBlog.errors.title).toBe('Title is required');
    expect(invalidBlog.errors.body).toBe('Body is required');

    const blogPostValid = await fetch(`${DEV_BASE}/blog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Third Post', body: 'Content here' }),
    });
    expect(blogPostValid.status).toBe(200);
    const validBlog = (await blogPostValid.json()) as { success: boolean };
    expect(validBlog.success).toBe(true);

    const deferredInertia = await fetch(`${DEV_BASE}/deferred`, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    expect(deferredInertia.headers.get('content-type')).toContain('application/x-ndjson');
    const ndjsonText = await deferredInertia.text();
    const ndjsonLines = ndjsonText.trim().split('\n');
    expect(ndjsonLines.length).toBe(2);
    const pageObj = deserializePageData<{
      component: string;
      props: { title: string };
      deferredKeys: Record<string, string>;
      __deferred: string;
      data: unknown;
    }>(ndjsonLines[0]);
    expect(pageObj.component).toBe('deferred');
    expect(pageObj.props.title).toBe('Deferred Page');
    expect(pageObj.deferredKeys).toEqual({ stats: 'stats' });
    const deferredLine = deserializePageData<{
      component: string;
      props: { title: string };
      deferredKeys: Record<string, string>;
      __deferred: string;
      data: unknown;
    }>(ndjsonLines[1]);
    expect(deferredLine.__deferred).toBe('stats');
    expect(deferredLine.data).toEqual({ count: 42, date: new Date('2026-11-08T00:00:00Z') });

    const deferredHtml = await (await fetch(`${DEV_BASE}/deferred`)).text();
    expect(deferredHtml).toContain('Deferred Page');
    expect(deferredHtml).toContain('VOID_DEFERRED_SHELL');
  });

  defineClientTests(() => DEV_BASE, 'smoke');
  defineTransitionAwaitTests(
    () => DEV_BASE,
    () => serverOutput(),
  );
  defineSharedIslandTests(
    () => DEV_BASE,
    () => browser,
    { coverage: 'smoke' },
  );

  it('dev: newly added page route renders after the program reload', { retry: 2 }, async () => {
    const newPageFile = join(REACT_PAGES_ROOT, 'pages/hmr-new-route.tsx');
    rmSync(newPageFile, { force: true });

    try {
      writeFileSync(
        newPageFile,
        `export default function HmrNewRoute() {
  return <h1>HMR New Route</h1>;
}
`,
      );

      const start = Date.now();
      let lastStatus = 0;
      let lastBody = '';
      while (Date.now() - start < 10_000) {
        await new Promise((r) => {
          setTimeout(r, 100);
        });
        const res = await fetch(`${DEV_BASE}/hmr-new-route`);
        lastStatus = res.status;
        lastBody = await res.text();
        expect(lastBody).not.toContain('components[pageObj.component] is not a function');
        if (lastStatus === 200 && lastBody.includes('HMR New Route')) {
          break;
        }
      }

      expect(lastStatus).toBe(200);
      expect(lastBody).toContain('HMR New Route');
    } finally {
      rmSync(newPageFile, { force: true });
      await waitForServer(`${DEV_BASE}/hmr-new-route`, 10_000, { expectStatus: 404 });
    }
  });

  defineSharedIslandHmrTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    counterFile: () => join(REACT_PAGES_ROOT, 'pages/blog/_Counter.tsx'),
    islandFile: () => join(REACT_PAGES_ROOT, 'pages/blog/index.island.tsx'),
    hmrKeepsState: true,
  });
});

describe('react-pages client (preview)', { retry: 2 }, () => {
  let child: ChildProcess | undefined;
  let serverOutput = () => '';

  beforeAll(async () => {
    execFileSync('vp', ['run', 'build'], { cwd: REACT_PAGES_ROOT, stdio: 'pipe' });
    assertPagesClientBuild(REACT_PAGES_ROOT);

    const server = await startServer(
      (port) => (child = spawnFixtureServer(REACT_PAGES_ROOT, 'preview', port)),
      30_000,
    );
    PREVIEW_BASE = server.base;
    serverOutput = server.output;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  defineClientTests(() => PREVIEW_BASE);
  defineTransitionAwaitTests(
    () => PREVIEW_BASE,
    () => serverOutput(),
  );
  defineSharedIslandTests(
    () => PREVIEW_BASE,
    () => browser,
  );

  it('preview: Image uses the Images binding and caches fingerprinted imports', async () => {
    const wranglerConfig = JSON.parse(
      readFileSync(join(REACT_PAGES_ROOT, 'dist/ssr/wrangler.json'), 'utf-8'),
    ) as { images?: unknown };
    expect(wranglerConfig.images).toEqual({ binding: 'IMAGES' });

    const html = await (await fetch(`${PREVIEW_BASE}/image`)).text();
    expect(html).toContain(FIXED_IMAGE_HTML);
    expect(html).toContain(PRELOAD_IMAGE_LINK);

    const publicImage = await fetch(`${PREVIEW_BASE}${IMAGE_ENDPOINT}&w=640&q=75`, {
      headers: { Accept: 'image/webp,*/*' },
    });
    expect(publicImage.status).toBe(200);
    expect(publicImage.headers.get('content-type')).toBe('image/webp');
    expect(publicImage.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    await publicImage.arrayBuffer();

    // Above the 4 KiB inline limit, so the build emits a fingerprinted asset.
    const staticSrc = html.match(
      /data-testid="image-static"[^>]* src="(\/_void\/image\?url=%2Fassets%2Fvoid-image-static-[\w-]+\.png&amp;w=96&amp;q=75)"/,
    )?.[1];
    expect(staticSrc).toBeDefined();
    const staticImage = await fetch(`${PREVIEW_BASE}${staticSrc!.replaceAll('&amp;', '&')}`);
    expect(staticImage.status).toBe(200);
    expect(staticImage.headers.get('content-type')).toBe('image/png');
    expect(staticImage.headers.get('cache-control')).toBe('public, max-age=315360000, immutable');
    await staticImage.arrayBuffer();
  });

  it('preview: Image hydrates and loads through /_void/image', async () => {
    await expectImagePageHydrates(PREVIEW_BASE);
  });
});
