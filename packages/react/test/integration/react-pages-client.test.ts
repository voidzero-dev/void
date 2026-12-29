import type { ChildProcess } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { describe, expect, it, beforeAll, afterAll, vi } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import { execFileAsync } from '../../../../test/child-process.ts';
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
  writeHeadOverrideFixture,
} from '../../../../test/pages-client-contract.ts';
import {
  registerSharedFormTests,
  writeFormContractFixtures,
} from '../../../../test/pages-form-contract.ts';
import {
  registerPageIdentityTests,
  writePageIdentityFixture,
} from '../../../../test/pages-identity-contract.ts';
import {
  defineSharedIslandHmrTests,
  defineSharedClientPropsDevTests,
  defineSharedPagePrefetchHmrTest,
  defineSharedIslandTests,
} from '../../../../test/pages-island-contract.ts';
import {
  registerConfirmLeaveTests,
  writeConfirmLeaveFixture,
} from '../../../../test/pages-leave-contract.ts';
import {
  registerSharedLiveStatusDevTest,
  writeLiveStatusFixture,
} from '../../../../test/pages-live-contract.ts';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { decodePageData, deserializePageData } from '../../../void/src/pages/serialize.ts';

declare global {
  interface Window {
    __VOID_HOT_PAGES__?: { files: Set<string> };
    __getReactRefreshIgnoredExports?: (options: { id: string }) => Array<string>;
    __SPA_MARKER?: boolean;
    __visitAwaitObserved?: string | null;
    __visitAwaitRenders?: number;
    __hashNavigationReady?: boolean;
    __shallowRequests?: Array<string>;
    __shallowPostError?: string;
    __shallowRouter?: {
      url: URL;
      query: URLSearchParams;
      visit(url: string, options?: Record<string, unknown>): Promise<void>;
    };
    __scrollCalls?: Array<Array<number>>;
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
let DEV_BASE: string;
let PREVIEW_BASE: string;

let browser: Browser;

async function writeLateWorkerDep(
  name: string,
  source: string,
  exports: string | Record<string, string> = './index.js',
) {
  const packageDir = join(LATE_WORKER_DEPS_ROOT, name);
  await mkdir(packageDir, { recursive: true });
  await writeFile(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: `@void-repro/${name}`,
      version: '1.0.0',
      type: 'module',
      exports,
    }),
  );
  await writeFile(join(packageDir, 'index.js'), source);
}

async function installLateWorkerDeps() {
  await rm(LATE_WORKER_DEPS_ROOT, { recursive: true, force: true });
  await writeLateWorkerDep('worker-only', 'export const value = "Worker value";', {
    workerd: './index.js',
  });
  await writeLateWorkerDep('browser-only', 'export const value = "Browser value";');
  await writeLateWorkerDep('island-only', 'export const value = "Island value";');
  await Promise.all(
    Object.entries(OPTIMIZER_PROBE_FILES).map(async ([file, source]) => {
      const path = join(REACT_PAGES_ROOT, 'pages', file);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, source);
    }),
  );
  await writeLateWorkerDep(
    'boundary',
    `import React from 'react';
export function Boundary({ children }) {
  return React.createElement(React.Fragment, null, children);
}
`,
  );
  await writeLateWorkerDep(
    'cva',
    `export function cva(base) {
  return () => base;
}
`,
  );
  await writeLateWorkerDep(
    'merge',
    `export function merge(...values) {
  return values.filter(Boolean).join(' ');
}
`,
  );
  await writeLateWorkerDep(
    'slot',
    `import React from 'react';
export function Slot({ children }) {
  return React.Children.only(children);
}
`,
  );
  await writeLateWorkerDep(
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
  fixture = await createIsolatedPlayground(ROOT, 'playground/react-pages');
  REACT_PAGES_ROOT = fixture.root;
  REACT_PAGES_LAYOUT = join(REACT_PAGES_ROOT, 'pages/layout.tsx');
  LATE_WORKER_DEPS_ROOT = join(REACT_PAGES_ROOT, 'node_modules/@void-repro');
  const statusFixture = join(REACT_PAGES_ROOT, 'pages/navigation-status');
  await mkdir(statusFixture);
  // Both resolutions of "next" must match a route to detect a wrong prefetch.
  await writeFile(
    join(REACT_PAGES_ROOT, 'pages/next.tsx'),
    'export default function Page() { return null; }',
  );
  await writeFile(
    join(statusFixture, 'index.tsx'),
    `import { Link } from '@void/react';
export default function Page() { return <Link href="next" prefetch>Relative next</Link>; }`,
  );
  await writeFile(
    join(statusFixture, 'next.tsx'),
    'export default function Page() { return <h1>Arrived</h1>; }',
  );
  await writeFile(
    join(statusFixture, 'layout.tsx'),
    `
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, NavigationContext, useLinkStatus, useNavigation, useRouter } from '@void/react';
const href = '/navigation-status/next';
function Completion({ clicked, pending, onDone }: { clicked: boolean; pending: boolean; onDone: () => void }) {
  useEffect(() => {
    if (clicked && !pending) onDone();
  }, [clicked, pending, onDone]);
  return null;
}
function Reader({ id }: { id: string }) {
  const { state } = useNavigation();
  const { pending } = useLinkStatus(href);
  const commits = useRef<HTMLOutputElement>(null);
  const done = useRef<HTMLElement>(null);
  const [clicked, setClicked] = useState(false);
  const onDone = useCallback(() => {
    done.current!.textContent += location.pathname + ' ';
  }, []);
  useLayoutEffect(() => {
    commits.current!.textContent += state + '/' + pending + ' ';
  }, [state, pending]);
  return <section id={id}><output ref={commits} /><mark ref={done} />
    <Link href={href} prefetch={false} onNavigate={() => setClicked(true)}>
      {({ pending }) => <><Completion clicked={clicked} pending={pending} onDone={onDone} />{pending ? 'pending' : 'idle'}</>}
    </Link></section>;
}
function ContextReader() {
  const { state } = useContext(NavigationContext);
  const commits = useRef<HTMLOutputElement>(null);
  useLayoutEffect(() => {
    commits.current!.textContent += state + ' ';
  }, [state]);
  return <p id="context"><span>{state}</span><output ref={commits} /></p>;
}
export default function Layout({ children }: { children: React.ReactNode }) {
  const url = useRouter().url;
  return <><Reader id="outer" /><NavigationContext.Provider
    value={{ state: 'loading', method: 'GET', location: new URL(href, url) }}>
    <Reader id="scoped" />
  </NavigationContext.Provider><ContextReader />{children}</>;
}`,
  );
  await writeHeadOverrideFixture(REACT_PAGES_ROOT, 'react');
  await writePageIdentityFixture(REACT_PAGES_ROOT, 'react');
  await writeConfirmLeaveFixture(REACT_PAGES_ROOT, 'react');
  await writeFormContractFixtures(REACT_PAGES_ROOT, 'react');
  await writeLiveStatusFixture(REACT_PAGES_ROOT, 'react');
  await mkdir(join(REACT_PAGES_ROOT, 'pages/query-updater'));
  await writeFile(
    join(REACT_PAGES_ROOT, 'pages/query-updater/[id].tsx'),
    `
import { useRouter } from '@void/react';

export default function QueryUpdaterPage() {
  const router = useRouter();
  const route = { pathname: '/query-updater/[id]', params: { id: router.params.id } };
  async function update() {
    await router.visit({ ...route, query: (previous) => ({ ...previous, sort: 'newest' }) });
    await router.visit({ ...route, query: (previous) => ({ ...previous, tag: 'music' }) });
  }
  return <button id="update-query" onClick={update}>Update</button>;
}
`,
  );
  await writeFile(
    join(REACT_PAGES_ROOT, 'pages/shallow.server.ts'),
    `
import { object, string } from 'valibot';
import { defineHandler } from 'void';

export type Props = Readonly<{ renderedAt: string }>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export const loader = defineHandler<Props>(async (c) => {
  if (c.req.query('delay')) {
    await sleep(1500);
  }
  return { renderedAt: new Date().toISOString() };
});

export const action = defineHandler.withValidator({ body: object({ panel: string() }) })(() => {
  throw new Error('shallow action failed');
});
`,
  );
  await writeFile(
    join(REACT_PAGES_ROOT, 'pages/shallow2.server.ts'),
    `
import { defineHandler } from 'void';

export type Props = Readonly<{ renderedAt: string }>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export const loader = defineHandler<Props>(async (c) => {
  if (c.req.query('delay')) {
    await sleep(1500);
  }
  return { renderedAt: new Date().toISOString() };
});
`,
  );
  await writeFile(
    join(REACT_PAGES_ROOT, 'pages/shallow2.tsx'),
    `
import type { Props } from './shallow2.server.ts';

export default function ShallowTwoPage({ renderedAt }: Props) {
  return <p id="shallow2-rendered-at">{renderedAt}</p>;
}
`,
  );
  await writeFile(
    join(REACT_PAGES_ROOT, 'pages/shallow.tsx'),
    `
import { useNavigation, useRouter } from '@void/react';
import { useEffect, useState } from 'react';
import type { Props } from './shallow.server.ts';

type ShallowWindow = Window & { __shallowRouter?: unknown };

export default function ShallowPage({ renderedAt }: Props) {
  const router = useRouter();
  const navigation = useNavigation();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    (window as ShallowWindow).__shallowRouter = router;
  });
  return (
    <section>
      <p id="shallow-url" style={{ whiteSpace: 'nowrap' }}>{router.url.pathname + router.url.search}</p>
      <p id="shallow-panel">{router.query.get('panel') ?? ''}</p>
      <p id="shallow-rendered-at">{renderedAt}</p>
      <p id="shallow-nav">{navigation.state}</p>
      <button id="shallow-a" type="button" onClick={() => void router.visit('?panel=a', { shallow: true })}>a</button>
      <button id="shallow-files" type="button" onClick={() => void router.visit('?panel=files', { shallow: true, replace: true })}>files</button>
      <button id="shallow-b" type="button" onClick={() => void router.visit('?panel=b', { shallow: true })}>b</button>
      <button id="shallow-reset" type="button" onClick={() => void router.visit('?panel=reset', { shallow: true, preserveScroll: false })}>reset</button>
      <button id="shallow-tick" type="button" onClick={() => setTick((value) => value + 1)}>{tick}</button>
      <button id="shallow-fail" type="button" onClick={() => {
        void router.visit('', { method: 'POST', data: { panel: 'boom' } }).catch((error: unknown) => {
          (window as ShallowWindow).__shallowPostError = String(error);
        });
      }}>fail</button>
      <div style={{ height: '2000px' }} />
    </section>
  );
}
`,
  );
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  await fixture?.cleanup();
});

function defineClientTests(getBase: () => string, coverage: 'smoke' | 'full' = 'full') {
  // Cold dev clients each load the unbundled module graph. Keep that smoke
  // group serial; the full production contract still runs concurrently.
  const clientSuite = coverage === 'smoke' ? describe : describe.concurrent;
  clientSuite('shared client behavior', () => registerClientTests(getBase, coverage));
  describe.concurrent('deferred hydration', () => defineDeferredHydrationTests(getBase));
  describe.concurrent('shallow visits', () => defineShallowVisitTests(getBase));
}

/** A shallow visit moves the URL of the page on screen without fetching or rendering it again. */
function defineShallowVisitTests(getBase: () => string) {
  const clickShallowButton = (page: Page, id: string) =>
    // A pointer click scrolls the target into view first; the scroll assertions need the
    // document to stay where the test put it.
    page.evaluate((buttonId) => document.getElementById(buttonId)?.click(), id);

  it('moves only the URL, and Back and Forward across its entries stay on the page', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(getBase() + '/shallow');
      await page.waitForSelector('#app[data-hydrated="true"]');
      const renderedAt = await page.textContent('#shallow-rendered-at');
      await page.evaluate(() => {
        window.__shallowRequests = [];
        window.__scrollCalls = [];
        const fetchOriginal = window.fetch.bind(window);
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          window.__shallowRequests?.push(String(input instanceof Request ? input.url : input));
          return fetchOriginal(input, init);
        };
        const scrollOriginal = window.scrollTo.bind(window);
        window.scrollTo = ((x: number | ScrollToOptions, y?: number) => {
          window.__scrollCalls?.push(typeof x === 'number' ? [x, y ?? 0] : [x.top ?? 0, 0]);
          if (typeof x === 'number') {
            scrollOriginal(x, y ?? 0);
          } else {
            scrollOriginal(x);
          }
        }) as typeof window.scrollTo;
      });

      await page.evaluate(() => window.scrollTo(0, 400));
      await page.evaluate(() => {
        window.__scrollCalls = [];
      });
      await clickShallowButton(page, 'shallow-a');
      await page.waitForFunction(() => location.search === '?panel=a');

      expect(await page.textContent('#shallow-url')).toBe('/shallow?panel=a');
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.__scrollCalls)).toEqual([]);

      const entries = await page.evaluate(() => history.length);
      await clickShallowButton(page, 'shallow-b');
      await page.waitForFunction(() => location.search === '?panel=b');
      await clickShallowButton(page, 'shallow-files');
      await page.waitForFunction(() => location.search === '?panel=files');
      // Replacing leaves the entries alone; the entry it replaces is the one for panel b.
      expect(await page.evaluate(() => history.length)).toBe(entries + 1);

      await page.evaluate(() => history.back());
      await page.waitForFunction(() => location.search === '?panel=a');
      await page.evaluate(() => history.forward());
      await page.waitForFunction(() => location.search === '?panel=files');

      expect(await page.textContent('#shallow-url')).toBe('/shallow?panel=files');
      expect(await page.textContent('#shallow-panel')).toBe('files');
      expect(await page.textContent('#shallow-rendered-at')).toBe(renderedAt);
      expect(await page.evaluate(() => window.__shallowRequests)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('resets scroll on a shallow visit with preserveScroll false', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(getBase() + '/shallow');
      await page.waitForSelector('#app[data-hydrated="true"]');

      await page.evaluate(() => window.scrollTo(0, 400));
      await clickShallowButton(page, 'shallow-reset');
      await page.waitForFunction(() => location.search === '?panel=reset');

      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await page.textContent('#shallow-url')).toBe('/shallow?panel=reset');
    } finally {
      await page.context().close();
    }
  });

  it('leaves a pending visit alone when a shallow update is valid', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(getBase() + '/shallow');
      await page.waitForSelector('#app[data-hydrated="true"]');
      const outcome = await page.evaluate(async () => {
        const router = window.__shallowRouter;
        if (!router) {
          return { pending: 'no-router', shallow: '', href: '' };
        }
        const pending = router.visit('/shallow?delay=1&panel=served').then(
          () => 'resolved',
          (error: unknown) => 'rejected: ' + String(error),
        );
        let shallow = 'ok';
        try {
          await router.visit('?panel=b', { shallow: true });
        } catch (error) {
          shallow = 'rejected: ' + String(error);
        }
        const pendingOutcome = await Promise.race([
          pending,
          new Promise((resolve) => {
            setTimeout(() => resolve('timeout'), 8000);
          }),
        ]);
        return {
          pending: pendingOutcome,
          shallow,
          href: location.pathname + location.search,
        };
      });

      expect(outcome).toEqual({
        pending: 'resolved',
        shallow: 'ok',
        href: '/shallow?delay=1&panel=served',
      });
      expect(await page.textContent('#shallow-panel')).toBe('served');
    } finally {
      await page.context().close();
    }
  });

  it('renders a pending page after a shallow visit is rejected', async () => {
    const page = await browser.newPage();
    try {
      // The loaded entry carries the delay, so going Back to it fetches slowly.
      await page.goto(getBase() + '/shallow?delay=1');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.evaluate(async () => {
        await window.__shallowRouter?.visit('/shallow2');
      });
      await page.waitForFunction(() => location.pathname === '/shallow2');
      const outcome = await page.evaluate(async () => {
        const router = window.__shallowRouter;
        if (!router) {
          return { shallow: 'no-router', href: '', rendered: false };
        }
        history.back();
        // Let popstate move the bar before the shallow visit resolves against it.
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
        let shallow = 'ok';
        try {
          await router.visit('?panel=stale', { shallow: true });
        } catch (error) {
          shallow = String(error);
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 2500);
        });
        return {
          shallow,
          href: location.pathname + location.search,
          rendered: Boolean(document.getElementById('shallow-rendered-at')),
        };
      });

      expect(outcome.shallow).toContain('only change the query and hash');
      expect(outcome.href).toBe('/shallow?delay=1');
      expect(outcome.rendered).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  for (const fragment of ['', '#top']) {
    it(`shows the arriving entry when Back shares its URL with a shallow entry${fragment ? ' with a fragment' : ''}`, async () => {
      const page = await browser.newPage();
      try {
        await page.goto(getBase() + '/shallow?panel=a' + fragment);
        await page.waitForSelector('#app[data-hydrated="true"]');
        const outcome = await page.evaluate(async () => {
          const router = window.__shallowRouter;
          if (!router) {
            return null;
          }
          const stamp = () => document.getElementById('shallow-rendered-at')?.textContent ?? '';
          const requests: Array<string> = [];
          const original = window.fetch.bind(window);
          window.fetch = (input, init) => {
            requests.push(String(input instanceof Request ? input.url : input));
            return original(input, init);
          };

          // A full visit renders ?panel=b, then a shallow replace reuses its entry with ?panel=a.
          await router.visit('/shallow?panel=b');
          await new Promise((resolve) => {
            setTimeout(resolve, 200);
          });
          const bStamp = stamp();
          await router.visit('?panel=a', { shallow: true, replace: true });
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });

          const beforeBack = requests.length;
          history.back();
          await new Promise((resolve) => {
            setTimeout(resolve, 2000);
          });

          return {
            bStamp,
            afterBackUrl: location.pathname + location.search + location.hash,
            afterBackStamp: stamp(),
            fetchesOnBack: requests.length - beforeBack,
          };
        });

        expect(outcome).not.toBeNull();
        // Back returns to the entry the document loaded with: the URL matches, the entry does not,
        // so the page swaps to that entry's loader data instead of keeping ?panel=b on screen.
        expect(outcome?.afterBackUrl).toBe('/shallow?panel=a' + fragment);
        expect(outcome?.afterBackStamp).not.toBe(outcome?.bStamp);
        expect(outcome?.fetchesOnBack).toBe(1);
      } finally {
        await page.context().close();
      }
    });
  }

  it('keeps the loading state of a slow visit while shallow visits come and go', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(getBase() + '/shallow');
      await page.waitForSelector('#app[data-hydrated="true"]');
      const outcome = await page.evaluate(async () => {
        const router = window.__shallowRouter;
        if (!router) {
          return { during: '', afterRejected: '', afterValid: '', url: '', shallow: '' };
        }
        const state = () => document.getElementById('shallow-nav')?.textContent ?? '';
        const url = () => document.getElementById('shallow-url')?.textContent ?? '';
        const slow = router.visit('/shallow?delay=1&panel=served').then(
          () => 'resolved',
          () => 'rejected',
        );
        await new Promise((resolve) => {
          setTimeout(resolve, 60);
        });
        const during = state();

        let shallow = 'ok';
        try {
          // A page that is not on screen cannot be made shallow.
          await router.visit('/shallow2', { shallow: true });
        } catch (error) {
          shallow = String(error);
        }
        const afterRejected = state();

        await router.visit('?panel=b', { shallow: true });
        // React commits the URL update a frame later than the history write.
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
        const afterValid = state();
        const shallowUrl = url();

        await Promise.race([
          slow,
          new Promise((resolve) => {
            setTimeout(() => resolve('timeout'), 8000);
          }),
        ]);
        return { during, afterRejected, afterValid, url: shallowUrl, shallow };
      });

      expect(outcome.during).toBe('loading');
      expect(outcome.afterRejected).toBe('loading');
      expect(outcome.afterValid).toBe('loading');
      expect(outcome.url).toBe('/shallow?panel=b');
      expect(outcome.shallow).toContain('only change the query and hash');
    } finally {
      await page.context().close();
    }
  });

  it('keeps the shallow query after a failed action falls back to the page', async () => {
    const page = await browser.newPage();
    try {
      // The page data carries its own query, so the fallback cannot borrow the bar's.
      await page.goto(getBase() + '/shallow?panel=a');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await clickShallowButton(page, 'shallow-b');
      await page.waitForFunction(() => location.search === '?panel=b');
      // The page router is read after the failure, so a stale DOM cannot pass the check.
      const readRouter = () =>
        page.evaluate(() => {
          const router = window.__shallowRouter;
          return {
            url: router ? router.url.pathname + router.url.search : null,
            panel: router ? router.query.get('panel') : null,
            renderedAt: document.getElementById('shallow-rendered-at')?.textContent ?? null,
          };
        });
      const before = await readRouter();

      await page.evaluate(() => document.getElementById('shallow-fail')?.click());
      await page.waitForFunction(() => Boolean(window.__shallowPostError), undefined, {
        timeout: 15_000,
      });
      await page.waitForTimeout(200);

      // The address bar still holds ?panel=b, so the page router keeps reporting it after the
      // failed action fell back to the page the shallow visit belongs to. Re-rendering the page
      // makes the DOM show what the router reports now, not what it reported before the failure.
      await page.evaluate(() => document.getElementById('shallow-tick')?.click());
      await page.waitForTimeout(100);
      expect(await readRouter()).toEqual(before);
      expect(await page.textContent('#shallow-panel')).toBe('b');
    } finally {
      await page.context().close();
    }
  });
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
  registerPageIdentityTests({ getBase, newPage, waitForHydration });
  registerConfirmLeaveTests({ framework: 'react', getBase, newPage, waitForHydration });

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

  it.each(['hydration', 'replaceState'])(
    'prefetches the clicked relative URL at a trailing slash after %s',
    async (when) => {
      const page = await newPage();
      try {
        // A static host can serve the canonical page at either spelling.
        const canonical = BASE + '/navigation-status';
        await page.route(canonical + '/', async (route) => {
          await route.fulfill({ response: await route.fetch({ url: canonical }) });
        });
        await page.goto(when === 'hydration' ? canonical + '/' : canonical);
        await waitForHydration(page);
        if (when === 'replaceState') {
          await page.evaluate(() =>
            history.replaceState(history.state, '', location.pathname + '/'),
          );
        }
        const link = page.getByRole('link', { name: 'Relative next' });
        const target = await link.evaluate((a: HTMLAnchorElement) => a.href);
        const prefetched = page.waitForResponse(
          (response) => response.request().headers().purpose === 'prefetch',
        );
        await link.hover();
        const response = await prefetched;
        expect(response.url()).toBe(target);
        await response.finished();
        await link.click();
        await page.waitForURL(target);
        await page.getByRole('heading', { name: 'Arrived' }).waitFor();
      } finally {
        await page.context().close();
      }
    },
  );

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

  it('hydrates NavigationContext readers and scoped Links, and commits Link pending status with navigation', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text());
      }
    });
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
      expect(await page.locator('#outer a').textContent()).toBe('idle');
      expect(await page.locator('#scoped output').textContent()).toBe('loading/true ');
      expect(await page.locator('#scoped a').textContent()).toBe('pending');
      expect(await page.locator('#context span').textContent()).toBe('idle');
      expect(errors).toEqual([]);
      await page.click('#outer a');
      await page.waitForSelector('#outer a[data-void-pending]');
      const commits = await page.locator('#outer output').textContent();
      expect(commits).toContain('loading/true');
      expect(commits).not.toContain('loading/false');
      expect(await page.locator('#context span').textContent()).toBe('loading');
      expect(await page.locator('#outer mark').textContent()).toBe('');
      release();
      await page.waitForURL('**/navigation-status/next');
      await page.waitForSelector('#outer a:not([data-void-pending])');
      expect(await page.locator('#outer output').textContent()).not.toContain('idle/true');
      await page.waitForSelector('#context span:text-is("idle")');
      expect(await page.locator('#context output').textContent()).toBe('idle loading idle ');
      expect(await page.locator('#outer mark').textContent()).toBe('/navigation-status/next ');
      expect(errors).toEqual([]);
    } finally {
      release();
      await page.context().close();
    }
  });

  it.each([
    ['a plain path', '/query-updater/alice'],
    ['an escaped path', '/query-updater/a%5Cb'],
  ])('starts each query update from the page on screen at %s', async (_name, pathname) => {
    const page = await newPage();
    try {
      await page.goto(BASE + pathname + '?sort=popular&tag=books');
      await waitForHydration(page);

      await page.click('#update-query');
      await page.waitForURL((url) => url.searchParams.get('tag') === 'music');

      expect(page.url()).toBe(BASE + pathname + '?sort=newest&tag=music');
    } finally {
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
      expect(await page.getByTestId('navigation-location').getAttribute('data-same-page')).toBe(
        'true',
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
      originalLayout = await readFile(REACT_PAGES_LAYOUT, 'utf8');
      await installLateWorkerDeps();
      await writeFile(REACT_PAGES_LAYOUT, lateWorkerDepLayout());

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

      await writeFile(REACT_PAGES_LAYOUT, originalLayout);
      originalLayout = undefined;
      await waitForServer(DEV_BASE, 10_000, { rejectBody: 'late-worker-dep-probe' });
    },
    process.platform === 'win32' ? 60_000 : 30_000,
  );

  afterAll(async () => {
    if (originalLayout !== undefined) {
      await writeFile(REACT_PAGES_LAYOUT, originalLayout);
      originalLayout = undefined;
    }
    if (child) {
      await killChild(child);
    }
    await rm(LATE_WORKER_DEPS_ROOT, { recursive: true, force: true });
    await Promise.all(
      Object.keys(OPTIMIZER_PROBE_FILES).map(async (file) => {
        await rm(join(REACT_PAGES_ROOT, 'pages', file), { force: true });
      }),
    );
    await rm(join(REACT_PAGES_ROOT, 'pages/optimizer-probe'), { recursive: true, force: true });
  });

  it('dev: prebundles browser roots without scanning server-only dependencies', async () => {
    await vi.waitFor(async () => {
      const metadata = JSON.parse(
        await readFile(join(REACT_PAGES_ROOT, 'node_modules/.vite/deps/_metadata.json'), 'utf8'),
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

  it('keeps React Refresh exports ignored by other integrations', async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => {
        window.__getReactRefreshIgnoredExports = ({ id }) => [`meta:${id}`];
      });
      await page.goto(`${DEV_BASE}/users/1`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      const ignored = await page.evaluate(() => {
        const file = Array.from(window.__VOID_HOT_PAGES__?.files ?? []).find((id) =>
          id.endsWith('/pages/users/[id].tsx'),
        );
        if (!file) {
          throw new Error('The users page was not registered for hot updates.');
        }
        return {
          component: window.__getReactRefreshIgnoredExports?.({ id: '/Widget.tsx' }),
          page: window.__getReactRefreshIgnoredExports?.({ id: file }),
          file,
        };
      });
      expect(ignored.component).toEqual(['meta:/Widget.tsx']);
      expect(ignored.page).toEqual(expect.arrayContaining([`meta:${ignored.file}`, 'prefetch']));
    } finally {
      await page.close();
    }
  });

  registerSharedDevSsrTest({ getBase: () => DEV_BASE, framework: 'React' });
  registerSharedLiveStatusDevTest({ getBase: () => DEV_BASE, getBrowser: () => browser });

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
    await rm(newPageFile, { force: true });

    try {
      await writeFile(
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
      await rm(newPageFile, { force: true });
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

  defineSharedClientPropsDevTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(REACT_PAGES_ROOT, 'pages/client-props/[name].tsx'),
  });

  defineSharedPagePrefetchHmrTest({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(REACT_PAGES_ROOT, 'pages/users/[id].tsx'),
  });
});

describe('react-pages client (preview)', { retry: 2 }, () => {
  let child: ChildProcess | undefined;
  let serverOutput = () => '';

  beforeAll(async () => {
    await execFileAsync('vp', ['run', 'build'], { cwd: REACT_PAGES_ROOT, stdio: 'pipe' });
    await assertPagesClientBuild(REACT_PAGES_ROOT);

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
  describe.concurrent('shared form behavior', () =>
    registerSharedFormTests({ getBase: () => PREVIEW_BASE, getBrowser: () => browser }));
  defineTransitionAwaitTests(
    () => PREVIEW_BASE,
    () => serverOutput(),
  );
  defineSharedIslandTests(
    () => PREVIEW_BASE,
    () => browser,
  );
});
