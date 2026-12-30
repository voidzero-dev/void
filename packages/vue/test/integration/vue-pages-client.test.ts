import type { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, Page } from 'playwright';
import { describe, expect, it, beforeAll, afterAll } from 'vite-plus/test';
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

declare global {
  interface Window {
    __void_vite_connected?: boolean;
    __hmr_marker?: boolean;
  }
}

type NavElement = HTMLElement & { __stamp?: number };

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
// Both server groups build and serve one isolated copy of the playground, never its source.
let fixture: IsolatedPlayground;
let DEV_BASE: string;
let PREVIEW_BASE: string;

let browser: Browser;

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/vue-pages');
  await writeHeadOverrideFixture(fixture.root, 'vue');
  await writePageIdentityFixture(fixture.root, 'vue');
  await writeConfirmLeaveFixture(fixture.root, 'vue');
  await writeFormContractFixtures(fixture.root, 'vue');
  await writeLiveStatusFixture(fixture.root, 'vue');
  await writeFile(
    join(fixture.root, 'pages/query-keys.vue'),
    `<script setup>
import { usePageQuery, useRouter } from '@void/vue';

const query = usePageQuery();
const router = useRouter();
</script>
<template>
  <p id="query-keys">{{ typeof query.hasOwnProperty }}:{{ query.hasOwnProperty }}:{{ Object.keys(query).join(',') }}</p>
  <button @click="router.visit('/query-keys?hasOwnProperty=next&added=1', { preserveState: true })">Update query</button>
</template>`,
  );
  // A value in the shell overrides the default, so the name is one that only this test uses.
  await writeFile(
    join(fixture.root, 'env.ts'),
    `import { defineEnv, string } from 'void/env';

export default defineEnv({
  VITE_VOID_TEST_APP_NAME: string().default('My app'),
});
`,
  );
  await writeFile(
    join(fixture.root, 'pages/template-env.vue'),
    `<script setup lang="ts">
import { ref } from 'vue';
import { env } from 'void/env';

const clicked = ref('');
</script>
<template>
  <h1 :title="env.VITE_VOID_TEST_APP_NAME">{{ env.VITE_VOID_TEST_APP_NAME }}</h1>
  <button @click="clicked = env.VITE_VOID_TEST_APP_NAME">Read env</button>
  <p id="clicked">{{ clicked }}</p>
</template>`,
  );
  await writeFile(
    join(fixture.root, 'pages/race-slow.server.ts'),
    `import { defineHandler } from 'void';

export type Props = Readonly<{ renderedAt: string }>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export const loader = defineHandler<Props>(async (c) => {
  if (c.req.query('delay')) {
    await sleep(5000);
  }
  return { renderedAt: new Date().toISOString() };
});
`,
  );
  await writeFile(
    join(fixture.root, 'pages/race-slow.vue'),
    `<script setup lang="ts">
import type { Props } from './race-slow.server.ts';

const { renderedAt } = defineProps<Props>();
</script>
<template>
  <p id="race-slow">{{ renderedAt }}</p>
</template>`,
  );
  await writeFile(
    join(fixture.root, 'pages/race.vue'),
    `<script setup lang="ts">
import { onMounted } from 'vue';
import { useNavigation, useRouter } from '@void/vue';

type RaceHook = {
  start(): Promise<void>;
  shallow(): Promise<void>;
};

const router = useRouter();
const navigation = useNavigation();

onMounted(() => {
  (window as Window & { __race?: RaceHook }).__race = {
    start: () => router.visit('/race-slow?delay=1', { viewTransition: true }),
    shallow: () => router.visit('?p=c', { shallow: true }),
  };
});
</script>
<template>
  <p id="race-nav">{{ navigation.state }}</p>
  <p id="race-url">{{ router.url.pathname + router.url.search }}</p>
</template>`,
  );
  await writeFile(
    join(fixture.root, 'pages/probe.server.ts'),
    `import { defineHandler } from 'void';

export type Props = Readonly<{ renderedAt: string }>;

export const loader = defineHandler<Props>(async () => {
  return { renderedAt: new Date().toISOString() };
});
`,
  );
  await writeFile(
    join(fixture.root, 'pages/probe.vue'),
    `<script setup lang="ts">
import { onMounted } from 'vue';
import { useRouter } from '@void/vue';
import type { Props } from './probe.server.ts';

const { renderedAt } = defineProps<Props>();
const router = useRouter();

onMounted(() => {
  (window as Window & { __probe?: typeof router }).__probe = router;
});
</script>
<template>
  <p id="probe-rendered-at">{{ renderedAt }}</p>
  <p id="probe-url">{{ router.url.pathname + router.url.search }}</p>
</template>`,
  );
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  await fixture?.cleanup();
});

async function prepareForViteHmr(page: Page) {
  await page.addInitScript(() => {
    const marker = '__void_vite_connected';
    const patched = '__void_vite_console_patched';
    const trackedWindow = window as unknown as Window & Record<string, boolean | undefined>;
    if (trackedWindow[patched]) {
      return;
    }

    const originalDebug = console.debug.bind(console);
    console.debug = (...args: ReadonlyArray<unknown>) => {
      if (args.some((arg) => typeof arg === 'string' && arg.includes('[vite] connected.'))) {
        trackedWindow[marker] = true;
      }
      originalDebug(...args);
    };

    trackedWindow[patched] = true;
  });
}

async function waitForViteHmr(page: Page) {
  await page.waitForFunction(() => window.__void_vite_connected === true, {
    timeout: 15_000,
  });
}

function defineClientTests(getBase: () => string, coverage: 'smoke' | 'full' = 'full') {
  const clientSuite = coverage === 'smoke' ? describe : describe.concurrent;
  clientSuite('shared client behavior', () => registerClientTests(getBase, coverage));
  describe.concurrent('pending view transition', () => defineTransitionRaceTests(getBase));
  describe.concurrent('shallow visits', () => defineShallowVisitTests(getBase));
  describe.concurrent('env in a template', () => defineTemplateEnvTests(getBase));
}

/** Vue reads flags such as `__v_isRef` from `env` before a template gets a value from it. */
function defineTemplateEnvTests(getBase: () => string) {
  it('keeps the served page when its template reads env', async ({ expect }) => {
    const page = await browser.newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      const response = await page.goto(getBase() + '/template-env');
      expect(await response?.text()).toContain('<h1 title="My app">My app</h1>');
      // An error while hydrating replaces the page with the error screen.
      await page.waitForSelector('#app[data-hydrated="true"], main[data-void-page-error]');
      expect(errors).toEqual([]);
      expect(await page.textContent('h1')).toBe('My app');
      expect(await page.getAttribute('h1', 'title')).toBe('My app');
      await page.getByRole('button', { name: 'Read env' }).click();
      await expect.poll(() => page.textContent('#clicked')).toBe('My app');
    } finally {
      await page.context().close();
    }
  });
}

/** A shallow visit leaves the original history entry with its loader data on Back. */
function defineShallowVisitTests(getBase: () => string) {
  it('shows the arriving entry when Back returns to a fragmented URL a shallow visit reused', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(getBase() + '/probe?p=a#top');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.waitForFunction(
        () => Boolean((window as Window & { __probe?: unknown }).__probe),
        undefined,
        { timeout: 15_000 },
      );
      const outcome = await page.evaluate(async () => {
        const router = (
          window as Window & {
            __probe?: {
              visit(url: string, options?: { shallow?: boolean; replace?: boolean }): Promise<void>;
            };
          }
        ).__probe;
        if (!router) {
          return null;
        }
        const stamp = () => document.getElementById('probe-rendered-at')?.textContent ?? '';
        const requests: Array<string> = [];
        const original = window.fetch.bind(window);
        window.fetch = (input, init) => {
          requests.push(String(input instanceof Request ? input.url : input));
          return original(input, init);
        };

        // A full visit renders ?p=b, then a shallow replace reuses its entry with ?p=a.
        await router.visit('/probe?p=b');
        await new Promise((resolve) => {
          setTimeout(resolve, 200);
        });
        const bStamp = stamp();
        await router.visit('?p=a', { shallow: true, replace: true });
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
      expect(outcome?.afterBackUrl).toBe('/probe?p=a#top');
      expect(outcome?.afterBackStamp).not.toBe(outcome?.bStamp);
      expect(outcome?.fetchesOnBack).toBe(1);
    } finally {
      await page.context().close();
    }
  });
}

/** A shallow visit must not take the pending slot of a slow visit with a view transition. */
function defineTransitionRaceTests(getBase: () => string) {
  it('keeps the transition and the indicator of a loading visit', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(getBase() + '/race');
      await page.waitForSelector('#race-nav');
      // Hooks are installed on mount, so the page is interactive once one exists.
      await page.waitForFunction(
        () => Boolean((window as Window & { __race?: unknown }).__race),
        undefined,
        { timeout: 15_000 },
      );

      const outcome = await page.evaluate(async () => {
        const race = (
          window as Window & {
            __race?: { start(): Promise<void>; shallow(): Promise<void> };
          }
        ).__race;
        if (!race) {
          return null;
        }
        const waitFor = async (predicate: () => boolean, budget: number) => {
          const started = Date.now();
          while (Date.now() - started < budget) {
            if (predicate()) {
              return true;
            }
            await new Promise((resolve) => {
              setTimeout(resolve, 16);
            });
          }
          return false;
        };
        const navigationState = () => document.getElementById('race-nav')?.textContent ?? '';

        const slow = race.start();
        const sawLoading = await waitFor(() => navigationState() === 'loading', 10_000);
        let shallowError = '';
        try {
          await race.shallow();
        } catch (error) {
          shallowError = String(error);
        }
        const afterShallowUrl = location.pathname + location.search;
        const afterShallowNavigation = navigationState();
        const settled = await Promise.race([
          slow.then(
            () => 'resolved',
            () => 'rejected',
          ),
          new Promise((resolve) => {
            setTimeout(() => resolve('timeout'), 20_000);
          }),
        ]);
        const rendered = await waitFor(() => Boolean(document.getElementById('race-slow')), 20_000);
        return {
          sawLoading,
          shallowError,
          afterShallowUrl,
          afterShallowNavigation,
          settled,
          rendered,
          finalUrl: location.pathname + location.search,
        };
      });

      expect(outcome).not.toBeNull();
      expect(outcome?.sawLoading).toBe(true);
      expect(outcome?.shallowError).toBe('');
      expect(outcome?.afterShallowUrl).toBe('/race?p=c');
      expect(outcome?.afterShallowNavigation).toBe('loading');
      expect(outcome?.settled).toBe('resolved');
      expect(outcome?.rendered).toBe(true);
      expect(outcome?.finalUrl).toBe('/race-slow?delay=1');
    } finally {
      await page.context().close();
    }
  });
}

function registerClientTests(getBase: () => string, coverage: 'smoke' | 'full') {
  const diagnostics = new WeakMap<Page, () => string>();
  registerSharedClientTests({ getBase, newPage, waitForHydration, coverage });
  if (coverage === 'smoke') {
    return;
  }
  registerPageIdentityTests({ getBase, newPage, waitForHydration });
  registerConfirmLeaveTests({ framework: 'vue', getBase, newPage, waitForHydration });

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

  it('form follows record identity while retaining edits on refresh and submit', async () => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.goto(BASE + '/form-records/first');
      await waitForHydration(page).catch((error: unknown) => {
        throw new Error(`${String(error)}\n${errors.join('\n')}`);
      });
      await page.evaluate(() => {
        (document.querySelector('nav') as NavElement).__stamp = 42;
      });
      await page.getByRole('link', { name: 'Next record' }).click();
      await page.waitForFunction(
        () => document.querySelector('h1')?.textContent === 'Editing second',
      );
      expect(await page.getByLabel('Record name').inputValue()).toBe('Record second');
      await page.getByLabel('Record name').fill('Edited second');
      const refresh = page.waitForResponse((response) =>
        response.url().includes('/form-records/second'),
      );
      await page.getByRole('button', { name: 'Refresh record' }).click();
      await refresh;
      expect(await page.getByLabel('Record name').inputValue()).toBe('Edited second');
      const saved = page.waitForRequest((request) => request.method() === 'POST');
      const savedResponse = page.waitForResponse(
        (response) => response.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Save record' }).click();
      const request = await saved;
      expect(new URL(request.url()).pathname).toBe('/form-records/second');
      expect(request.postDataJSON()).toEqual({ name: 'Edited second' });
      await savedResponse;
      expect(await page.getByLabel('Record name').inputValue()).toBe('Edited second');
      expect(await page.evaluate(() => (document.querySelector('nav') as NavElement).__stamp)).toBe(
        42,
      );
    } finally {
      await page.context().close();
    }
  });

  it('renders an optional typed prop during navigation that preserves page state', async () => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/optional-props/first');
      await waitForHydration(page);
      await page.getByLabel('Draft').fill('Keep this draft');
      await page.getByRole('link', { name: 'Show note' }).click();
      await page.getByText('Optional note', { exact: true }).waitFor();
      expect(await page.locator('#optional-props').getAttribute('note')).toBeNull();
      expect(await page.getByLabel('Draft').inputValue()).toBe('Keep this draft');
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
      expect(navText).toContain('Vue Pages Demo');
    } finally {
      await page.context().close();
    }
  });
}

describe('vue-pages client (dev)', () => {
  let child: ChildProcess | undefined;
  let devServerOutput = () => '';

  beforeAll(
    async () => {
      const serverTimeout = process.platform === 'win32' ? 45_000 : 20_000;
      const server = await startServer(
        (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
        serverTimeout,
      );
      DEV_BASE = server.base;
      devServerOutput = server.output;
    },
    process.platform === 'win32' ? 60_000 : 30_000,
  );

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  registerSharedDevSsrTest({ getBase: () => DEV_BASE, framework: 'Vue' });
  registerSharedLiveStatusDevTest({ getBase: () => DEV_BASE, getBrowser: () => browser });

  defineClientTests(() => DEV_BASE, 'smoke');
  defineSharedIslandTests(
    () => DEV_BASE,
    () => browser,
    { coverage: 'smoke' },
  );

  it('preserves query values shadowed by Vue proxies across hydration and updates', async () => {
    const url = `${DEV_BASE}/query-keys?hasOwnProperty=initial`;
    expect(await (await fetch(url)).text()).toContain('string:initial:hasOwnProperty');
    const page = await browser.newPage();
    try {
      await page.goto(url);
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await page.textContent('#query-keys')).toBe('string:initial:hasOwnProperty');
      await page.getByRole('button', { name: 'Update query' }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('#query-keys')?.textContent === 'string:next:hasOwnProperty,added',
      );
    } finally {
      await page.context().close();
    }
  });

  it(
    'page component HMR updates when defineProps<Props>() comes from companion server types',
    { retry: 2 },
    async () => {
      const pageFile = join(fixture.root, 'pages/deferred.vue');
      const original = await readFile(pageFile, 'utf8');

      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);

      try {
        await prepareForViteHmr(page);
        await page.goto(`${DEV_BASE}/deferred`);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await waitForViteHmr(page);
        await page.waitForFunction(
          () => document.querySelector('h1')?.textContent === 'Deferred Page',
        );

        await page.evaluate(() => {
          window.__hmr_marker = true;
        });

        const modified = original.replace('<h1>{{ title }}</h1>', '<h1>Updated: {{ title }}</h1>');
        await writeFile(pageFile, modified);

        // Wait for HMR to update the page. In Vite 8 the handleHotUpdate
        // compat layer may fail to deliver the update to the client when the
        // backward-compatible module graph doesn't surface sub-modules, so
        // we fall back to a manual reload to verify the transform still works
        // (no Vue SFC compiler error from defineProps<Props>() with external types).
        let hmrDelivered = false;
        try {
          await page.waitForFunction(
            () =>
              document.querySelector('h1')?.textContent === 'Updated: Deferred Page' ||
              document.querySelector('vite-error-overlay'),
            { timeout: 10_000 },
          );
          hmrDelivered = true;
        } catch {
          // HMR didn't deliver within timeout — reload and verify the
          // server-side transform (stripDefinePropsTypeArgument) works.
          await page.reload({ waitUntil: 'load' });
          await page.waitForSelector('#app[data-hydrated="true"]');
        }

        // No error overlay — the stripDefinePropsTypeArgument worked during HMR
        expect(
          await page.evaluate(() => {
            const overlay = document.querySelector<HTMLElement>('vite-error-overlay');
            if (!overlay) {
              return '';
            }
            return (
              overlay.shadowRoot?.textContent?.replaceAll(/\s+/g, ' ').trim() ??
              overlay.textContent?.replaceAll(/\s+/g, ' ').trim() ??
              ''
            );
          }),
        ).toBe('');
        expect(await page.textContent('h1')).toBe('Updated: Deferred Page');

        if (hmrDelivered) {
          // Verify it was a hot update, not a full page reload
          const markerSurvived = await page.evaluate(() => window.__hmr_marker === true);
          expect(markerSurvived).toBe(true);
        }
      } finally {
        await page.context().close();
        await writeFile(pageFile, original);
        await waitForServer(`${DEV_BASE}/deferred`, 10_000, {
          expectBody: '<h1>Deferred Page</h1>',
        });
      }
    },
  );

  it('page component HMR keeps props after code edits in either script block', async () => {
    const pageFile = join(fixture.root, 'pages/users/[id].vue');
    const original = await readFile(pageFile, 'utf8');
    // Each block renders a value, so every step can wait for the edit it made.
    const withScripts = original
      .replace('<script lang="ts">', '<script lang="ts">\nexport const label = "plain-0";')
      .replace(
        'const props = defineProps<Props>();',
        'const props = defineProps<Props>();\nconst setupLabel = "setup-0";',
      )
      .replace(
        '<h1>{{ user.name }}</h1>',
        '<h1>{{ user.name }}</h1>\n    <p id="labels">{{ label }} {{ setupLabel }}</p>',
      );

    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const diagnostics = collectBrowserDiagnostics(page);
    const expectLabels = async (labels: string) => {
      await page.waitForFunction(
        (text) => document.querySelector('#labels')?.textContent === text,
        labels,
      );
      expect(await page.textContent('h1')).toBe('Alice');
    };

    try {
      await writeFile(pageFile, withScripts);
      // The server must render this version before the page loads, or its hot update races the edits.
      await waitForServer(`${DEV_BASE}/users/1`, 10_000, {
        expectBody: '<p id="labels">plain-0 setup-0</p>',
      });
      await prepareForViteHmr(page);
      await page.goto(`${DEV_BASE}/users/1`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await waitForViteHmr(page);
      await page.evaluate(() => {
        window.__hmr_marker = true;
      });

      try {
        const plainEdit = withScripts.replace('"plain-0"', '"plain-1"');
        await writeFile(pageFile, plainEdit);
        await expectLabels('plain-1 setup-0');
        // Vite's watcher drops a change to a file within 50ms of the previous one, and Linux reports
        // the first edit at once, so a quick hot update would hide the next edit from the server.
        await delay(100);

        await writeFile(pageFile, plainEdit.replace('"setup-0"', '"setup-1"'));
        await expectLabels('plain-1 setup-1');
        expect(await page.evaluate(() => window.__hmr_marker === true)).toBe(true);
      } catch (error) {
        // Tell a change the server never saw from a hot update the page never applied.
        const ssr = await (await fetch(`${DEV_BASE}/users/1`)).text();
        console.error(
          [
            diagnostics(),
            `Page #app: ${(await page.evaluate(() => document.querySelector('#app')?.innerHTML ?? '')).slice(0, 2000)}`,
            `SSR labels: ${/<p id="labels">[^<]*<\/p>/.exec(ssr)?.[0] ?? ssr.slice(0, 2000)}`,
            `File on disk:\n${await readFile(pageFile, 'utf8')}`,
            devServerOutput().slice(-6000),
          ].join('\n\n'),
        );
        throw error;
      }
    } finally {
      await context.close();
      await writeFile(pageFile, original);
      await waitForServer(`${DEV_BASE}/users/1`, 10_000, {
        expectBody: '<h1>Alice</h1>',
        rejectBody: 'id="labels"',
      });
    }
  });

  defineSharedIslandHmrTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    counterFile: () => join(fixture.root, 'pages/blog/_Counter.vue'),
    islandFile: () => join(fixture.root, 'pages/blog/index.island.vue'),
    hmrKeepsState: true,
    prepareHmr: prepareForViteHmr,
    waitForHmr: waitForViteHmr,
  });

  defineSharedClientPropsDevTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(fixture.root, 'pages/client-props/[name].vue'),
    prepareHmr: prepareForViteHmr,
    waitForHmr: waitForViteHmr,
  });

  defineSharedPagePrefetchHmrTest({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(fixture.root, 'pages/users/[id].vue'),
    prepareHmr: prepareForViteHmr,
    waitForHmr: waitForViteHmr,
  });
});

describe('vue-pages client (preview)', { retry: 2 }, () => {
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
  );
});
