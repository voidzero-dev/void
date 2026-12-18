import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

type PagesFramework = 'react' | 'vue' | 'svelte' | 'solid';

/**
 * Links on the identity page, by test id: each case clicks one and checks whether the page
 * component kept its instance. Every adapter renders the same Links with its own syntax.
 */
const IDENTITY_LINKS = [
  ['other-params', '/identity/2', undefined],
  ['query', '/identity/1?tab=b', undefined],
  ['same-url', '/identity/1', undefined],
  ['keep-params', '/identity/2', true],
  ['remount-same', '/identity/1', false],
  ['remount-hash', '/identity/1#top', false],
] as const;

function linkMarkup(framework: PagesFramework): string {
  let markup = '';
  for (const [id, href, preserveState] of IDENTITY_LINKS) {
    const attribute =
      preserveState === undefined
        ? ''
        : framework === 'vue'
          ? ` :preserve-state="${preserveState}"`
          : ` preserveState={${preserveState}}`;
    const prefetch = framework === 'vue' ? ':prefetch="false"' : 'prefetch={false}';
    markup += `\n    <Link href="${href}" ${prefetch}${attribute} data-testid="${id}">${id}</Link>`;
  }
  return markup;
}

const IDENTITY_SERVER = `import { defineHandler } from 'void';

let loads = 0;

export type Props = Readonly<{ load: number }>;

// Every page response carries a new number, so a test can tell when the page re-rendered.
export const loader = defineHandler<Props>(() => ({ load: ++loads }));
`;

function identityPage(framework: PagesFramework): string {
  const links = linkMarkup(framework);
  switch (framework) {
    case 'react':
      return `import { Link, usePageQuery, useParams, useRouter } from '@void/react';
import { useEffect } from 'react';
import type { Props } from './index.server.ts';

export default function IdentityPage({ load }: Props) {
  const params = useParams();
  const router = useRouter();
  const query = usePageQuery();
  useEffect(() => { document.body.dataset.mountedTab = router.query.get('tab') ?? ''; }, []);
  return (
    <main id="identity-page">
      <p id="identity-params">{params.id}</p>
      <p id="identity-query">{router.query.get('tab') ?? ''}</p>
      <p id="identity-page-query">{String(query.tab ?? '')}</p>
      <p id="identity-load">{load}</p>${links}
    </main>
  );
}
`;
    case 'vue':
      return `<script setup lang="ts">
import { Link, usePageQuery, useParams, useRouter } from '@void/vue';
import { onMounted } from 'vue';
defineProps<{ load: number }>();
const params = useParams();
const router = useRouter();
const query = usePageQuery();
onMounted(() => { document.body.dataset.mountedTab = router.query.get('tab') ?? ''; });
</script>
<template>
  <main id="identity-page">
    <p id="identity-params">{{ params.id }}</p>
    <p id="identity-query">{{ router.query.get('tab') ?? '' }}</p>
    <p id="identity-page-query">{{ String(query.tab ?? '') }}</p>
    <p id="identity-load">{{ load }}</p>${links}
  </main>
</template>
`;
    case 'svelte':
      return `<script lang="ts">
  import { Link, usePageQuery, useParams, useRouter } from '@void/svelte';
  import { onMount } from 'svelte';
  let { load }: { load: number } = $props();
  const params = useParams();
  const router = useRouter();
  const query = usePageQuery();
  onMount(() => { document.body.dataset.mountedTab = router.query.get('tab') ?? ''; });
</script>
<main id="identity-page">
  <p id="identity-params">{params.id}</p>
  <p id="identity-query">{router.query.get('tab') ?? ''}</p>
  <p id="identity-page-query">{String(query.tab ?? '')}</p>
  <p id="identity-load">{load}</p>${links}
</main>
`;
    case 'solid':
      return `import { Link, usePageQuery, useParams, useRouter } from '@void/solid';
import { onMount } from 'solid-js';
import type { Props } from './index.server.ts';

export default function IdentityPage(props: Props) {
  const params = useParams();
  const router = useRouter();
  const query = usePageQuery();
  onMount(() => { document.body.dataset.mountedTab = router.query.get('tab') ?? ''; });
  return (
    <main id="identity-page">
      <p id="identity-params">{params.id}</p>
      <p id="identity-query">{router.query.get('tab') ?? ''}</p>
      <p id="identity-page-query">{String(query.tab ?? '')}</p>
      <p id="identity-load">{props.load}</p>${links}
    </main>
  );
}
`;
  }
}

const PAGE_FILE: Record<PagesFramework, string> = {
  react: 'index.tsx',
  vue: 'index.vue',
  svelte: 'index.svelte',
  solid: 'index.tsx',
};

/** Write the `/identity/[id]` page that {@link registerPageIdentityTests} navigates. */
export async function writePageIdentityFixture(
  root: string,
  framework: PagesFramework,
): Promise<void> {
  const dir = join(root, 'pages/identity/[id]');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.server.ts'), IDENTITY_SERVER);
  await writeFile(join(dir, PAGE_FILE[framework]), identityPage(framework));
}

declare global {
  interface Window {
    /** The page element when the test last looked; a remounted page renders a new one. */
    __identityPage?: Element | null;
  }
}

async function stampPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__identityPage = document.getElementById('identity-page');
  });
}

async function keptInstance(page: Page): Promise<boolean> {
  return page.evaluate(() => document.getElementById('identity-page') === window.__identityPage);
}

async function readText(page: Page, selector: string): Promise<string> {
  return (await page.locator(selector).textContent()) ?? '';
}

/**
 * The page-identity rule, the same in every adapter: a page's identity is its page component
 * plus its route params. Unset `preserveState` keeps the instance for the same identity and
 * mounts a new one for another; `true` keeps it across params; `false` always remounts. The
 * page's params and query stay current while the instance stays mounted.
 */
export function registerPageIdentityTests({
  getBase,
  newPage,
  waitForHydration,
}: {
  getBase: () => string;
  newPage: () => Promise<Page>;
  waitForHydration: (page: Page) => Promise<void>;
}): void {
  describe('page identity', () => {
    let BASE: string;
    beforeAll(() => {
      BASE = getBase();
    });

    async function open(path = '/identity/1'): Promise<Page> {
      const page = await newPage();
      await page.goto(BASE + path);
      await waitForHydration(page);
      await stampPage(page);
      return page;
    }

    /** Clicks a Link and waits until the page rendered the response it fetched. */
    async function follow(page: Page, testId: string): Promise<void> {
      const load = await readText(page, '#identity-load');
      await page.getByTestId(testId).click();
      await page.waitForFunction(
        (previous) => document.getElementById('identity-load')?.textContent !== previous,
        load,
      );
    }

    it("reads the visitor's query on mount when the HTML was prerendered without it", async () => {
      const page = await newPage();
      try {
        const mismatches: Array<string> = [];
        page.on('console', (message) => {
          if (/hydration|hydrated/i.test(message.text())) {
            mismatches.push(message.text());
          }
        });
        // Like a static host, serve the same HTML for every query.
        await page.route('**/identity/1?tab=team', async (route) => {
          const response = await route.fetch({ url: BASE + '/identity/1' });
          await route.fulfill({ response });
        });
        await page.goto(BASE + '/identity/1?tab=team');
        await waitForHydration(page);
        await page.waitForFunction(() => document.body.dataset.mountedTab !== undefined);
        expect(await page.getAttribute('body', 'data-mounted-tab')).toBe('team');
        expect(await readText(page, '#identity-query')).toBe('team');
        expect(mismatches).toEqual([]);
      } finally {
        await page.context().close();
      }
    });

    it('mounts a new page for a Link to other params', async () => {
      const page = await open();
      try {
        await follow(page, 'other-params');
        expect(await readText(page, '#identity-params')).toBe('2');
        expect(await keptInstance(page)).toBe(false);
      } finally {
        await page.context().close();
      }
    });

    it('mounts a new page when Back returns to other params', async () => {
      const page = await open();
      try {
        await follow(page, 'other-params');
        await stampPage(page);
        await page.goBack();
        await page.waitForFunction(
          () => document.getElementById('identity-params')?.textContent === '1',
        );
        expect(await keptInstance(page)).toBe(false);
      } finally {
        await page.context().close();
      }
    });

    it('keeps the page for a query-only Link, with the query current', async () => {
      const page = await open();
      try {
        await follow(page, 'query');
        expect(await readText(page, '#identity-query')).toBe('b');
        expect(await readText(page, '#identity-page-query')).toBe('b');
        expect(await keptInstance(page)).toBe(true);

        await page.goBack();
        await page.waitForFunction(
          () => document.getElementById('identity-query')?.textContent === '',
        );
        expect(await readText(page, '#identity-page-query')).toBe('');
        expect(await keptInstance(page)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('keeps the page for a Link to the same URL', async () => {
      const page = await open();
      try {
        await follow(page, 'same-url');
        expect(await keptInstance(page)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('keeps the page across params with preserveState, with the params current', async () => {
      const page = await open();
      try {
        await follow(page, 'keep-params');
        expect(await readText(page, '#identity-params')).toBe('2');
        expect(await keptInstance(page)).toBe(true);
      } finally {
        await page.context().close();
      }
    });

    it('remounts for a hash link with preserveState: false', async () => {
      const page = await open();
      try {
        await follow(page, 'remount-hash');
        await page.waitForURL('**/identity/1#top');
        expect(await keptInstance(page)).toBe(false);
      } finally {
        await page.context().close();
      }
    });

    it('mounts a new page for the same identity with preserveState: false', async () => {
      const page = await open();
      try {
        await follow(page, 'remount-same');
        expect(await keptInstance(page)).toBe(false);
      } finally {
        await page.context().close();
      }
    });
  });
}
