import type { ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { describe, expect, it, beforeAll, afterAll } from 'vite-plus/test';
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

type NavElement = HTMLElement & { __stamp?: number };

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
// Both server groups build and serve one isolated copy of the playground, never its source.
let fixture: IsolatedPlayground;
let DEV_BASE: string;
let PREVIEW_BASE: string;

let browser: Browser;

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/svelte-pages');
  await writeHeadOverrideFixture(fixture.root, 'svelte');
  await writePageIdentityFixture(fixture.root, 'svelte');
  await writeConfirmLeaveFixture(fixture.root, 'svelte');
  await writeFormContractFixtures(fixture.root, 'svelte');
  await writeLiveStatusFixture(fixture.root, 'svelte');
  await writeFile(
    join(fixture.root, 'pages/query-keys.svelte'),
    `<script>
import { usePageQuery, useRouter } from '@void/svelte';

const query = usePageQuery();
const router = useRouter();
</script>

<p id="query-keys">{Object.keys(query).join(',')}:{typeof query.hasOwnProperty}:{query.tag}</p>
<button onclick={() => router.visit('/query-keys?hasOwnProperty=next&tag=new', { preserveState: true })}>Update query</button>`,
  );
  await writeSvelteHeadFixture(fixture.root, 'svelte-head');
  // Here the line break that opens the child's `<svelte:head>` belongs to the child.
  await writeSvelteHeadFixture(
    fixture.root,
    'svelte-head-whitespace',
    '<svelte:options preserveWhitespace={true} />\n',
  );
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  await fixture?.cleanup();
});

/** A page whose `useHead` shares the document head with a child's `<svelte:head>`. */
async function writeSvelteHeadFixture(
  root: string,
  name: string,
  childOptions = '',
): Promise<void> {
  const dir = join(root, 'pages', name);
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(
      join(dir, 'index.server.ts'),
      `import { defineHead } from 'void';
export const head = defineHead(() => ({ meta: [{ name: 'description', content: 'Parent' }] }));
`,
    ),
    writeFile(
      join(dir, '_Child.svelte'),
      `${childOptions}<script lang="ts">
  let { author }: { author?: string } = $props();
</script>
<svelte:head>
  {#if author}<meta name="author" content={author} />{/if}
</svelte:head>
<h1>Child</h1>
`,
    ),
    writeFile(
      join(dir, 'index.svelte'),
      `<script lang="ts">
  import { useHead } from '@void/svelte';
  import Child from './_Child.svelte';
  useHead({ link: [{ rel: 'stylesheet', href: 'data:text/css,' }] });
  let shown = $state(true);
</script>
{#if shown}<Child author="Ada" />{/if}
<button onclick={() => (shown = !shown)}>{shown ? 'Hide' : 'Show'}</button>
`,
    ),
  ]);
}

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
  registerConfirmLeaveTests({ framework: 'svelte', getBase, newPage, waitForHydration });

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

  it.each([
    ['<svelte:head>', '/svelte-head'],
    ['a whitespace-preserving <svelte:head>', '/svelte-head-whitespace'],
  ])('keeps useHead tags when a child with %s unmounts', async (_name, path) => {
    const page = await newPage();
    const stylesheets = page.locator('head link[rel="stylesheet"][href="data:text/css,"]');
    const authors = page.locator('head meta[name="author"]');

    try {
      await page.goto(BASE + path);
      await waitForHydration(page);
      await stylesheets.waitFor({ state: 'attached' });
      expect(await authors.count()).toBe(1);

      await page.getByRole('button', { name: 'Hide', exact: true }).click();
      await page.getByRole('button', { name: 'Show', exact: true }).waitFor();
      expect(await authors.count()).toBe(0);
      expect(await stylesheets.count()).toBe(1);

      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await authors.waitFor({ state: 'attached' });
      expect(await stylesheets.count()).toBe(1);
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
      expect(navText).toContain('Svelte Pages Demo');
    } finally {
      await page.context().close();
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
  registerSharedLiveStatusDevTest({ getBase: () => DEV_BASE, getBrowser: () => browser });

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

  defineSharedClientPropsDevTests({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(fixture.root, 'pages/client-props/[name].svelte'),
  });

  defineSharedPagePrefetchHmrTest({
    getBase: () => DEV_BASE,
    getBrowser: () => browser,
    pageFile: () => join(fixture.root, 'pages/users/[id].svelte'),
  });
});

describe('svelte-pages client (preview)', { retry: 2 }, () => {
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
