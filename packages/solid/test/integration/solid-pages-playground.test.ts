import type { ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import { execFileAsync } from '../../../../test/child-process.ts';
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
import { pathExists } from '../../../../test/path-exists.ts';

declare global {
  interface Window {
    __boundClickData?: string;
    __boundClickEventType?: string;
    __formResultReads?: Array<unknown>;
    __dirtyStates?: Array<boolean>;
  }
}

type StampedElement = HTMLElement & { __stamp?: number };

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/**
 * A page whose form submits to a `reload: false` action, for the ordering of the result and the
 * success flags. Written into the isolated copy: the playground source stays what users run.
 */
const FORM_RESULT_PAGE = {
  'index.server.ts': `import { object, string } from 'valibot';
import { defineHandler, definePageAction } from 'void';

export const loader = defineHandler(() => ({}));

export const actions = {
  report: definePageAction(
    defineHandler.withValidator({ body: object({ reason: string() }) })((_c, { body }) => ({
      remaining: 2,
      reason: body.reason,
    })),
    { reload: false },
  ),
};
`,
  'index.tsx': `import { createEffect, createMemo } from 'solid-js';
import { Form, useForm } from '@void/solid';

declare global {
  interface Window {
    __formResultReads?: Array<unknown>;
    __dirtyStates?: Array<boolean>;
  }
}

export default function FormResultPage() {
  const current = createMemo(() => useForm('/form-result?report', { reason: 'spam' }));
  const form = current();

  createEffect(() => {
    window.__dirtyStates = [...(window.__dirtyStates ?? []), form.hasChanges];
  });

  // Whatever a reader of the success flag sees is what the router published for this submit.
  createEffect(() => {
    if (form.wasSuccessful) {
      window.__formResultReads = [...(window.__formResultReads ?? []), form.result];
    }
  });

  return (
    <Form form={form}>
      <output data-testid="current-reason">{current().data.reason}</output>
      <input aria-label="Reason" value={form.data.reason} onInput={event => form.setData('reason', event.currentTarget.value)} />
      <output data-testid="form-result">{JSON.stringify(form.result)}</output>
      <button type="submit" disabled={form.pending}>
        Report
      </button>
    </Form>
  );
}
`,
};

async function writeFormResultFixture(root: string): Promise<void> {
  const dir = join(root, 'pages/form-result');
  await mkdir(dir);
  await Promise.all(
    Object.entries(FORM_RESULT_PAGE).map(async ([file, source]) => {
      await writeFile(join(dir, file), source);
    }),
  );
}
// Both server groups build and serve one isolated copy of the playground, never its source.
let fixture: IsolatedPlayground;
let DEV_BASE: string;
let PREVIEW_BASE: string;

let browser: Browser;

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/solid-pages');
  await writeHeadOverrideFixture(fixture.root, 'solid');
  await writePageIdentityFixture(fixture.root, 'solid');
  await writeConfirmLeaveFixture(fixture.root, 'solid');
  await writeFormContractFixtures(fixture.root, 'solid');
  await writeLiveStatusFixture(fixture.root, 'solid');
  await writeFormResultFixture(fixture.root);
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  await fixture?.cleanup();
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
  registerPageIdentityTests({ getBase, newPage, waitForHydration });
  registerConfirmLeaveTests({ framework: 'solid', getBase, newPage, waitForHydration });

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

  it('layout and page state persist across navigation and validation errors', async () => {
    const page = await newPage();
    const stampOf = (selector: string) =>
      page.evaluate((s) => document.querySelector<StampedElement>(s)?.__stamp, selector);
    try {
      await page.goto(BASE + '/');
      await waitForHydration(page);
      await page.evaluate(() => {
        document.querySelector<StampedElement>('nav')!.__stamp = 1;
      });

      await page.click('nav a[href="/users"]');
      await page.waitForFunction(() =>
        document.querySelector('h1')?.textContent?.includes('Users'),
      );
      expect(await stampOf('nav')).toBe(1);

      await page.evaluate(() => {
        document.querySelector<StampedElement>('h1')!.__stamp = 1;
      });
      await page.locator('form input').nth(0).fill('Typed Name');
      await page.click('button[type="submit"]');
      await page.waitForFunction(() => document.body?.textContent?.includes('Email is required'));

      expect(await page.locator('form input').nth(0).inputValue()).toBe('Typed Name');
      expect(await stampOf('h1')).toBe(1);
    } finally {
      await page.context().close();
    }
  });

  it('back/forward to another record of the same page re-creates the page', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/users/1');
      await waitForHydration(page);
      await page.evaluate(() => {
        document.querySelector<StampedElement>('h1')!.__stamp = 1;
        history.pushState(null, '', '/users/2');
        history.pushState(null, '', '/users');
        history.back();
      });
      await page.waitForFunction(() => document.querySelector('h1')?.textContent?.includes('Bob'));

      expect(
        await page.evaluate(() => document.querySelector<StampedElement>('h1')?.__stamp),
      ).toBeUndefined();
    } finally {
      await page.context().close();
    }
  });

  it('back/forward to another route that shares the page component re-creates the page', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/twins/a');
      await waitForHydration(page);
      await page.evaluate(() => {
        document.querySelector<StampedElement>('h1')!.__stamp = 1;
        history.pushState(null, '', '/twins/b');
        history.pushState(null, '', '/');
        history.back();
      });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="twin-path"]')?.textContent === '/twins/b',
      );

      expect(
        await page.evaluate(() => document.querySelector<StampedElement>('h1')?.__stamp),
      ).toBeUndefined();
    } finally {
      await page.context().close();
    }
  });

  it('Link preserves Solid bound onClick handler arguments', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await page.click('[data-testid="bound-click-link"]');
      await page.waitForFunction(() => window.__boundClickData === 'bound-data');

      expect(await page.evaluate(() => window.__boundClickData)).toBe('bound-data');
      expect(await page.evaluate(() => window.__boundClickEventType)).toBe('click');
      expect(page.url()).toBe(BASE + '/link-behavior');
    } finally {
      await page.context().close();
    }
  });

  it('Link rejects dynamic mutation props with prefetch or reloadDocument', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/link-behavior');
      await waitForHydration(page);

      await page.click('[data-testid="toggle-prefetch-method"]');
      await page.waitForSelector('[data-testid="reactive-prefetch-error"]');
      expect(await page.textContent('[data-testid="reactive-prefetch-error"]')).toMatch(
        /(?:Link:|Void Link) prefetch only supports GET links/,
      );

      await page.click('[data-testid="toggle-reload-method"]');
      await page.waitForSelector('[data-testid="reactive-reload-error"]');
      expect(await page.textContent('[data-testid="reactive-reload-error"]')).toMatch(
        /(?:Link:|Void Link) reloadDocument only supports GET links/,
      );
    } finally {
      await page.context().close();
    }
  });

  it('reruns a hasChanges effect only when the dirty flag changes', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/form-result');
      await waitForHydration(page);
      const input = page.getByLabel('Reason');
      await input.fill('a');
      await input.fill('ab');
      expect(await page.getByTestId('current-reason').textContent()).toBe('ab');
      await input.fill('spam');
      expect(await page.evaluate(() => window.__dirtyStates)).toEqual([false, true, false]);
    } finally {
      await page.context().close();
    }
  });

  it('publishes a page action result before the success flags flip', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/form-result');
      await waitForHydration(page);
      await page.click('button[type="submit"]');
      await page.waitForFunction(() => (window.__formResultReads?.length ?? 0) > 0);

      expect(await page.evaluate(() => window.__formResultReads)).toEqual([
        { remaining: 2, reason: 'spam' },
      ]);
    } finally {
      await page.context().close();
    }
  });
}

describe('solid-pages client (dev)', () => {
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    const server = await startServer(
      (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
      45_000,
      { expectStatus: 200, expectBody: '__VOID_PAGE_DATA__' },
    );
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  it('dev: does not prebundle @void/solid in the worker environment', async () => {
    const workerDepsDir = join(fixture.root, 'node_modules/.vite/deps_void_worker');
    const metadataPath = join(workerDepsDir, '_metadata.json');

    expect(await pathExists(metadataPath)).toBe(true);
    const metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as {
      optimized?: Record<string, unknown>;
    };

    expect(metadata.optimized).not.toHaveProperty('@void/solid');
    expect(await pathExists(join(workerDepsDir, '@void_solid.js'))).toBe(false);
  });

  registerSharedDevSsrTest({ getBase: () => DEV_BASE, framework: 'Solid' });
  registerSharedLiveStatusDevTest({ getBase: () => DEV_BASE, getBrowser: () => browser });

  defineClientTests(() => DEV_BASE, 'smoke');
  defineSharedIslandTests(
    () => DEV_BASE,
    () => browser,
    {
      waitForValidation: (page) => page.getByText('Title is required').waitFor({ timeout: 20_000 }),
      coverage: 'smoke',
    },
  );

  defineSharedIslandHmrTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    counterFile: () => join(fixture.root, 'pages/blog/_Counter.tsx'),
    islandFile: () => join(fixture.root, 'pages/blog/index.island.tsx'),
    hmrKeepsState: false,
  });

  defineSharedClientPropsDevTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(fixture.root, 'pages/client-props/[name].tsx'),
  });

  defineSharedPagePrefetchHmrTest({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(fixture.root, 'pages/users/[id].tsx'),
  });
});

describe('solid-pages client (preview)', { retry: 2 }, () => {
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
    await assertPagesClientBuild(fixture.root);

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
  describe.concurrent('shared form behavior', () =>
    registerSharedFormTests({ getBase: () => PREVIEW_BASE, getBrowser: () => browser }));
  defineSharedIslandTests(
    () => PREVIEW_BASE,
    () => browser,
    {
      waitForValidation: (page) => page.getByText('Title is required').waitFor({ timeout: 20_000 }),
    },
  );
});
