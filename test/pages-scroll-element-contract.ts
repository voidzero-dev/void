import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from './child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

type PagesFramework = 'react' | 'vue' | 'svelte' | 'solid';

const EXTENSIONS = { react: 'tsx', vue: 'vue', svelte: 'svelte', solid: 'tsx' } as const;
const PLUGINS = { react: 'voidReact', vue: 'voidVue', svelte: 'voidSvelte', solid: 'voidSolid' };

/** The window scrolls too, so each check compares the elements with it. */
const STYLES = `header { position: sticky; top: 0; }
footer, .tall { height: 3000px; }
#nav, #main { height: 300px; overflow: auto; }
#list { height: 100px; overflow: auto; }
#section { margin-top: 1500px; }
/* Too short to scroll until its content arrives. */
body:has(#loading, #empty) footer { height: 0; }
body:has(#loading, #empty) #main { height: auto; overflow: visible; }
`;

const LIST = `<div id="list" data-void-scroll="list"><div className="tall" /></div>`;
const PAGES = {
  // Its list isn't on `/other`, and `/third` has another with the same name.
  index: `<div id="index" className="tall">${LIST}</div>`,
  other: `<div id="other" className="tall"><h2 id="section">section</h2></div>`,
  third: `<div id="third" className="tall">${LIST}</div>`,
  slow: `<div id="slow" className="tall">${LIST}</div>`,
};

/** Long enough to scroll the page on screen while this one loads. */
const SLOW_LOADER = `import { defineHandler } from 'void';

export const loader = defineHandler(async () => {
  await new Promise((resolve) => setTimeout(resolve, 1200));
  return {};
});
`;

/** The content of the page arrives first, and that of its list after it. */
const LATE_LOADER = `import { defineHandler, defer } from 'void';

const later = (ms: number, height: string) =>
  defer(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { height };
  });

export const loader = defineHandler(() => ({
  rows: later(400, '5000px'),
  items: later(800, '3000px'),
}));
`;

const LATE_PAGES: Record<PagesFramework, string> = {
  react: `import { Suspense, use } from 'react';
function Rows({ rows }) {
  return <div style={{ height: use(rows).height }} />;
}
export default function Late({ rows, items }) {
  return <div id="loading"><Suspense fallback="Loading"><Rows rows={rows} /></Suspense><div id="list" data-void-scroll="list"><Suspense fallback="Loading"><Rows rows={items} /></Suspense></div></div>;
}`,
  vue: `<script setup>defineProps(['rows', 'items']);</script>
<template><div id="loading"><div v-if="rows.value" :style="rows.value" /><div id="list" data-void-scroll="list"><div v-if="items.value" :style="items.value" /></div></div></template>`,
  svelte: `<script>let { rows, items } = $props();</script>
<div id="loading">{#if rows.value}<div style:height={rows.value.height}></div>{/if}<div id="list" data-void-scroll="list">{#if items.value}<div style:height={items.value.height}></div>{/if}</div></div>`,
  solid: `export default function Late(props) {
  return <div id="loading">{props.rows.value && <div style={props.rows.value} />}<div id="list" data-void-scroll="list">{props.items.value && <div style={props.items.value} />}</div></div>;
}`,
};

function component(framework: PagesFramework, script: string, markup: string): string {
  if (framework === 'react') {
    return `${script}\nexport default function Component({ children }: { children?: React.ReactNode }) {\n  return ${markup.replace('CHILDREN', '{children}')};\n}\n`;
  }
  const html = markup.replaceAll('className', 'class').replaceAll(' />', '></div>');
  if (framework === 'solid') {
    return `${script}\nimport type { JSX } from 'solid-js';\nexport default function Component(props: { children?: JSX.Element }) {\n  return ${html.replace('CHILDREN', '{props.children}')};\n}\n`;
  }
  if (framework === 'vue') {
    return `<script setup lang="ts">\n${script}\n</script>\n<template>${html.replace('CHILDREN', '<slot />').replaceAll('preserveScroll', 'preserve-scroll')}</template>\n`;
  }
  const children = markup.includes('CHILDREN') ? 'let { children } = $props();' : '';
  return `<script lang="ts">\n${script}\n${children}\n</script>\n${html.replace('CHILDREN', '{@render children()}')}\n`;
}

function layout(framework: PagesFramework): string {
  const script = `import { Link } from '@void/${framework}';\nimport '../src/scroll.css';`;
  const links = [
    '<Link href="/" data-testid="index-link">index</Link>',
    '<Link href="/other" data-testid="other-link">other</Link>',
    '<Link href="/late" data-testid="late-link">late</Link>',
    '<Link href="/other#section" data-testid="section-link">section</Link>',
    '<Link href="/third" preserveScroll data-testid="third-link">third</Link>',
    '<Link href="/slow" preserveScroll data-testid="slow-link">slow</Link>',
    ...['section', 'late', 'top'].map(
      (hash) => `<a href="#${hash}" data-testid="${hash}-anchor">#${hash}</a>`,
    ),
  ].join(' ');
  return component(
    framework,
    script,
    `<div><header>${links}</header><div id="nav" data-void-scroll="nav"><div className="tall" /></div><main id="main" data-void-scroll="main">CHILDREN</main><footer>footer</footer></div>`,
  );
}

type ScrollOffsets = { window: number; nav: number; main: number; list: number | null };
type PaintedOffsets = ScrollOffsets & { page: string | undefined };

declare global {
  interface Window {
    /** The offsets after each frame, once {@link recordPaints} runs. */
    __paints?: Array<PaintedOffsets>;
    /** Set on the first document, so a full page load loses it. */
    __sameDocument?: boolean;
  }
}

const offsets = (page: Page): Promise<ScrollOffsets> =>
  page.evaluate(() => {
    const top = (id: string) => document.getElementById(id)?.scrollTop ?? null;
    return {
      window: window.scrollY,
      nav: top('nav') as number,
      main: top('main') as number,
      list: top('list'),
    };
  });

const scrollAll = (page: Page, to: ScrollOffsets) =>
  page.evaluate((next) => {
    window.scrollTo(0, next.window);
    for (const id of ['nav', 'main', 'list'] as const) {
      document.getElementById(id)?.scrollTo(0, next[id] ?? 0);
    }
  }, to);

/** How far an element is from the top edge of `main`. */
const topInMain = (page: Page, id: string) =>
  page.evaluate((target) => {
    const top = (element: string) =>
      document.getElementById(element)?.getBoundingClientRect().top ?? Number.NaN;
    return top(target) - top('main');
  }, id);

/** Records what each frame shows. A message sent from an animation frame arrives after it paints. */
const recordPaints = (page: Page) =>
  page.evaluate(() => {
    const paints: Array<PaintedOffsets> = [];
    window.__paints = paints;
    const channel = new MessageChannel();
    channel.port1.addEventListener('message', () => {
      const top = (id: string) => document.getElementById(id)?.scrollTop ?? null;
      paints.push({
        page: ['index', 'other', 'third', 'slow'].find((id) => document.getElementById(id)),
        window: window.scrollY,
        nav: top('nav') as number,
        main: top('main') as number,
        list: top('list'),
      });
    });
    channel.port1.start();
    const frame = () => {
      channel.port2.postMessage(null);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });

/** Adds content to `/empty` or its list, as an app does once it has loaded. */
const fill = (page: Page, id: 'empty' | 'list', height: number) =>
  page.locator(`#${id}`).evaluate((parent, size) => {
    parent.insertAdjacentHTML('beforeend', `<div style="height: ${size}px"></div>`);
  }, height);

/** Waits until the page has had time to scroll. */
const paint = (page: Page) =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 3; frame++) {
      await new Promise(requestAnimationFrame);
    }
  });

async function visit(page: Page, link: string, target: string): Promise<void> {
  await page.getByTestId(`${link}-link`).click();
  await page.locator(`#${target}`).waitFor();
}

const SCROLLED = { window: 700, nav: 200, main: 900, list: 400 };
/** Out of reach on `/late` until its content arrives. */
const SCROLLED_LATE = { window: 4000, nav: 200, main: 0, list: 1500 };

/** Checks `data-void-scroll` in a browser, in `vp preview` and in `vp dev` with view transitions. */
export function definePagesScrollElementContract(framework: PagesFramework): void {
  describe('data-void-scroll', () => {
    let root: string;
    let cleanup: () => Promise<void>;
    let browser: Browser;

    beforeAll(async () => {
      ({ root, cleanup } = await createIsolatedPlayground(
        fileURLToPath(new URL('..', import.meta.url)),
        `playground/${framework}-pages`,
      ));
      await Promise.all(
        ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map(
          async (path) => {
            await rm(join(root, path), { recursive: true, force: true });
          },
        ),
      );
      const extension = EXTENSIONS[framework];
      const files: Record<string, string> = {
        'vite.config.ts': `import { ${PLUGINS[framework]} } from '@void/${framework}/plugin';
import { voidPlugin } from 'void';
export default {
  plugins: [
    voidPlugin(),
    ${PLUGINS[framework]}({ viewTransitions: process.env.TEST_VIEW_TRANSITIONS === '1' }),
  ],
};
`,
        'src/scroll.css': STYLES,
        'pages/slow.server.ts': SLOW_LOADER,
        'pages/late.server.ts': LATE_LOADER,
        [`pages/late.${extension}`]: LATE_PAGES[framework],
        [`pages/layout.${extension}`]: layout(framework),
      };
      const useRouter = `import { useRouter } from '@void/${framework}';`;
      const panel = "router.query.get('panel') ?? 'files'";
      const visitPanel = "router.visit('?panel=billing', { shallow: true })";
      const empty = '<div id="empty"><div id="list" data-void-scroll="list"></div></div>';
      const refresh = "router.refresh().then(() => { document.body.dataset.refreshed = 'true'; })";
      const openTab = "router.visit('?tab=all', { shallow: true, replace: true })";
      files[`pages/empty.${extension}`] = {
        react: `${useRouter}
export default function Empty() {
  const router = useRouter();
  return <div><button onClick={() => ${refresh}}>refresh</button><button onClick={() => ${openTab}}>tab</button>${empty}</div>;
}`,
        vue: `<script setup>${useRouter}
const router = useRouter();
const refresh = () => ${refresh};</script>
<template><div><button @click="refresh">refresh</button><button @click="${openTab}">tab</button>${empty}</div></template>`,
        svelte: `<script>${useRouter}
const router = useRouter();</script>
<button onclick={() => ${refresh}}>refresh</button><button onclick={() => ${openTab}}>tab</button>${empty}`,
        solid: `${useRouter}
export default function Empty() {
  const router = useRouter();
  return <div><button onClick={() => ${refresh}}>refresh</button><button onClick={() => ${openTab}}>tab</button>${empty}</div>;
}`,
      }[framework];
      const list = LIST.replace('className', 'class').replace(' />', '></div>');
      files[`pages/panels.${extension}`] = {
        react: `${useRouter}
export default function Panels() {
  const router = useRouter();
  return <div><button onClick={() => ${visitPanel}}>billing</button><div key={${panel}}>${LIST}</div></div>;
}`,
        vue: `<script setup>${useRouter}
const router = useRouter();</script>
<template><button @click="${visitPanel}">billing</button><div :key="${panel}">${list}</div></template>`,
        svelte: `<script>${useRouter}
const router = useRouter();</script>
<button onclick={() => ${visitPanel}}>billing</button>{#key ${panel}}${list}{/key}`,
        solid: `${useRouter}
import { Show } from 'solid-js';
export default function Panels() {
  const router = useRouter();
  return <div><button onClick={() => ${visitPanel}}>billing</button><Show keyed when={${panel}}>{(_panel) => ${list}}</Show></div>;
}`,
      }[framework];
      for (const [name, markup] of Object.entries(PAGES)) {
        files[`pages/${name}.${extension}`] = component(framework, '', markup);
      }
      await Promise.all(
        Object.entries(files).map(async ([path, contents]) => {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), contents);
        }),
      );
      await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
      browser = await launchPagesBrowser();
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      await cleanup?.();
    });

    describe.each(['preview', 'dev'] as const)('%s', (mode) => {
      let child: ReturnType<typeof spawnFixtureServer> | undefined;
      let base: string;

      beforeAll(async () => {
        ({ base } = await startServer(
          (port) =>
            (child = spawnFixtureServer(root, mode, port, {
              TEST_VIEW_TRANSITIONS: mode === 'dev' ? '1' : '0',
            })),
          60_000,
        ));
        // Loads every page once, so a cold dev server doesn't reload one a test is on.
        const page = await browser.newPage();
        for (const path of ['/', '/other', '/third', '/slow', '/late', '/empty']) {
          await page.goto(base + path, { waitUntil: 'networkidle' });
        }
        await page.close();
      }, 90_000);

      afterAll(async () => {
        if (child) {
          await killChild(child);
        }
      });

      async function openIndex(): Promise<Page> {
        const page = await browser.newPage();
        await page.goto(base, { waitUntil: 'networkidle' });
        await page.evaluate(() => {
          window.__sameDocument = true;
        });
        await scrollAll(page, SCROLLED);
        expect(await offsets(page)).toEqual(SCROLLED);
        return page;
      }

      it('starts a new page at the top and restores Back and Forward with the window', async () => {
        const page = await openIndex();
        await visit(page, 'other', 'other');
        await expect.poll(() => offsets(page)).toEqual({ window: 0, nav: 0, main: 0, list: null });
        const other = { window: 300, nav: 50, main: 1200, list: null };
        await scrollAll(page, other);

        await recordPaints(page);
        await page.goBack();
        await expect.poll(() => offsets(page)).toEqual(SCROLLED);
        await page.goForward();
        await expect.poll(() => offsets(page)).toEqual(other);
        const paints = await page.evaluate(() => window.__paints ?? []);
        // No frame shows the window in place before the elements.
        for (const [id, saved] of Object.entries({ index: SCROLLED, other })) {
          const shown = paints.filter(({ page: painted }) => painted === id);
          expect(shown.length).toBeGreaterThan(0);
          for (const { page: _painted, ...frame } of shown) {
            if (frame.window === saved.window) {
              expect(frame).toEqual(saved);
            }
          }
        }
        expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
        await page.close();
      });

      it('restores replaced panels on shallow Back and Forward', async () => {
        const page = await browser.newPage();
        await page.goto(base + '/panels', { waitUntil: 'networkidle' });
        const list = page.locator('#list');
        await list.evaluate((el) => {
          el.scrollTop = 440;
        });
        await page.getByRole('button', { name: 'billing' }).click();
        await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
        await list.evaluate((el) => {
          el.scrollTop = 120;
        });
        await page.goBack();
        await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(440);
        await page.goForward();
        await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(120);
        await page.close();
      });

      it('restores a reload', async () => {
        const page = await openIndex();
        await page.reload({ waitUntil: 'networkidle' });
        expect(await page.evaluate(() => window.__sameDocument)).toBeUndefined();
        await expect.poll(() => offsets(page)).toEqual(SCROLLED);
        await page.close();
      });

      describe('content that loads late', () => {
        async function openLate(): Promise<Page> {
          const page = await browser.newPage();
          await page.goto(`${base}/late`, { waitUntil: 'networkidle' });
          await expect
            .poll(async () => {
              await scrollAll(page, SCROLLED_LATE);
              return offsets(page);
            })
            .toEqual(SCROLLED_LATE);
          return page;
        }

        it('returns to where the visitor was on Back and Forward', async () => {
          const page = await openLate();
          await visit(page, 'other', 'other');
          await expect.poll(async () => (await offsets(page)).window).toBe(0);
          await page.goBack();
          await expect.poll(() => offsets(page), { timeout: 3000 }).toEqual(SCROLLED_LATE);
          await page.close();
        });

        it('returns to where the visitor was on a reload', async () => {
          const page = await openLate();
          await page.reload({ waitUntil: 'networkidle' });
          await expect.poll(() => offsets(page), { timeout: 3000 }).toEqual(SCROLLED_LATE);
          await page.close();
        });

        /** Goes back to `/empty`, which has only 1000px of content instead of 5000px. */
        async function returnToEmpty(): Promise<Page> {
          const page = await browser.newPage();
          await page.goto(`${base}/empty`, { waitUntil: 'networkidle' });
          await fill(page, 'empty', 5000);
          await fill(page, 'list', 3000);
          await scrollAll(page, SCROLLED_LATE);
          expect(await offsets(page)).toEqual(SCROLLED_LATE);
          await visit(page, 'other', 'other');
          await expect.poll(async () => (await offsets(page)).window).toBe(0);
          await page.goBack();
          await page.locator('#empty').waitFor();
          await fill(page, 'empty', 1000);
          await paint(page);
          return page;
        }

        const end = (page: Page) =>
          page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);

        it.runIf(mode === 'preview')('follows each scroller until it gets there', async () => {
          const page = await returnToEmpty();
          expect(await offsets(page)).toEqual({
            ...SCROLLED_LATE,
            window: await end(page),
            list: 0,
          });
          await fill(page, 'list', 700);
          await paint(page);
          expect((await offsets(page)).list).toBe(600);
          // React hides an element while something in it suspends again.
          await page.locator('#list').evaluate(async (list) => {
            list.style.display = 'none';
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            list.style.display = '';
          });
          await fill(page, 'empty', 4000);
          await paint(page);
          expect(await offsets(page)).toEqual({ ...SCROLLED_LATE, list: 600 });
          // It is where it belongs, so more content doesn't move it.
          await fill(page, 'empty', 4000);
          await fill(page, 'list', 3000);
          await paint(page);
          expect(await offsets(page)).toEqual(SCROLLED_LATE);
          await page.close();
        });

        it.runIf(mode === 'preview')('stays where the visitor or the app scrolls', async () => {
          const page = await returnToEmpty();
          await fill(page, 'list', 700);
          await paint(page);
          // As find in page and `focus()` do. No event tells them apart from Void's own scrolling.
          await page.evaluate(() => {
            window.scrollBy(0, -50);
          });
          const left = (await offsets(page)).window;
          await fill(page, 'empty', 4000);
          await fill(page, 'list', 3000);
          await paint(page);
          expect(await offsets(page)).toEqual({ ...SCROLLED_LATE, window: left });
          await page.close();
        });

        it.runIf(mode === 'preview')('stays at an end that the app scrolls to', async () => {
          const page = await returnToEmpty();
          // A chat that shows its latest message. Void has seen the new height by then.
          await page.locator('#empty').evaluate((empty) => {
            new ResizeObserver(() => {
              window.scrollTo(0, document.documentElement.scrollHeight);
            }).observe(empty);
          });
          await fill(page, 'empty', 9000);
          await paint(page);
          expect((await offsets(page)).window).toBe(await end(page));
          await page.close();
        });

        it.runIf(mode === 'preview')(
          'returns to where the visitor scrolled on a page that stayed short',
          async () => {
            const page = await returnToEmpty();
            await page.keyboard.press('Shift');
            await page.evaluate(() => {
              window.scrollBy(0, -50);
            });
            const left = (await offsets(page)).window;
            await visit(page, 'other', 'other');
            await page.goBack();
            await page.locator('#empty').waitFor();
            await fill(page, 'empty', 5000);
            await paint(page);
            expect((await offsets(page)).window).toBe(left);
            await page.close();
          },
        );

        it.runIf(mode === 'preview')(
          'keeps the rows in place on a page that got narrower',
          async () => {
            const page = await openIndex();
            await page.evaluate(() => {
              document.body.insertAdjacentHTML(
                'beforeend',
                '<div id="wide" style="width: 3000px; height: 1px"></div>',
              );
              window.scrollTo(120, 700);
            });
            // A click from code, because Playwright scrolls the link into view for its own.
            await page.getByTestId('other-link').evaluate((link: HTMLElement) => link.click());
            await page.locator('#other').waitFor();
            await page.evaluate(() => document.getElementById('wide')?.remove());
            await page.goBack();
            await expect.poll(async () => (await offsets(page)).window).toBe(700);
            // The browser's scroll anchoring makes up for a banner above.
            await page.evaluate(() => {
              document.body.insertAdjacentHTML('afterbegin', '<div style="height: 400px"></div>');
            });
            await paint(page);
            expect((await offsets(page)).window).toBe(1100);
            await page.close();
          },
        );

        it.runIf(mode === 'preview')(
          'does not scroll to a late hash target once the page has moved',
          async () => {
            const page = await browser.newPage();
            await page.goto(`${base}/empty#late`, { waitUntil: 'networkidle' });
            await fill(page, 'empty', 5000);
            const response = page.waitForResponse(/\/empty/);
            await page
              .getByRole('button', { name: 'refresh' })
              .evaluate((button: HTMLElement) => button.click());
            await response;
            await page.evaluate(() => {
              window.scrollTo(0, 1200);
            });
            await paint(page);
            await page.locator('#empty').evaluate((empty) => {
              empty.insertAdjacentHTML('beforeend', '<h2 id="late">late</h2>');
            });
            await paint(page);
            expect((await offsets(page)).window).toBe(1200);
            await page.close();
          },
        );

        it.runIf(mode === 'preview')(
          'waits for a hash target while the page scrolls smoothly to the top',
          async () => {
            const page = await browser.newPage();
            await page.goto(`${base}/empty`, { waitUntil: 'networkidle' });
            await fill(page, 'empty', 5000);
            await scrollAll(page, { window: 3000, nav: 0, main: 0, list: 0 });
            await page.addStyleTag({ content: 'html { scroll-behavior: smooth; }' });
            await page.getByTestId('late-anchor').click();
            await expect.poll(async () => (await offsets(page)).window).toBe(0);
            await page.locator('#empty').evaluate((empty) => {
              empty.insertAdjacentHTML('beforeend', '<h2 id="late">late</h2>');
            });
            await expect.poll(async () => (await offsets(page)).window).toBeGreaterThan(4500);
            await page.close();
          },
        );

        it.runIf(mode === 'preview')('stays put once the visitor presses a key', async () => {
          const page = await returnToEmpty();
          const before = await offsets(page);
          await page.keyboard.press('Shift');
          await fill(page, 'empty', 4000);
          await fill(page, 'list', 3000);
          await paint(page);
          expect(await offsets(page)).toEqual(before);
          await page.close();
        });

        it.runIf(mode === 'preview')(
          'keeps the place when the page is left too early',
          async () => {
            const page = await returnToEmpty();
            await visit(page, 'other', 'other');
            await page.goBack();
            await page.locator('#empty').waitFor();
            await paint(page);
            await page.reload({ waitUntil: 'networkidle' });
            await fill(page, 'empty', 5000);
            await fill(page, 'list', 3000);
            await expect.poll(() => offsets(page)).toEqual(SCROLLED_LATE);
            await page.close();
          },
        );

        it.runIf(mode === 'preview')('goes on when content above it changes size', async () => {
          const page = await returnToEmpty();
          await page.locator('#empty').evaluate((empty) => {
            empty.insertAdjacentHTML(
              'afterbegin',
              '<div id="placeholder" style="height: 300px"></div>',
            );
            empty.insertAdjacentHTML(
              'beforeend',
              '<p>visible</p><div style="height: 300px"></div>',
            );
          });
          await paint(page);
          expect((await offsets(page)).window).toBe(await end(page));
          // A placeholder makes way for something shorter in the same frame as the content.
          await page.locator('#empty').evaluate((empty) => {
            empty.querySelector('#placeholder')?.remove();
            empty.insertAdjacentHTML('beforeend', '<div style="height: 5000px"></div>');
          });
          await fill(page, 'list', 3000);
          await paint(page);
          expect(await offsets(page)).toEqual(SCROLLED_LATE);
          await page.close();
        });

        it.runIf(mode === 'preview')(
          'lets a list load more at its end until it is long enough',
          async () => {
            const page = await returnToEmpty();
            await page.locator('#empty').evaluate((empty) => {
              const end = document.createElement('p');
              empty.insertAdjacentElement('beforeend', end);
              new IntersectionObserver((entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                  setTimeout(() => {
                    end.insertAdjacentHTML(
                      'beforebegin',
                      '<div class="more" style="height: 900px"></div>',
                    );
                  }, 20);
                }
              }).observe(end);
            });
            await expect.poll(async () => (await offsets(page)).window).toBe(SCROLLED_LATE.window);
            expect(await page.locator('.more').count()).toBe(4);
            await page.close();
          },
        );

        it.runIf(mode === 'preview')('finds an element that renders late', async () => {
          const page = await returnToEmpty();
          await fill(page, 'list', 700);
          await paint(page);
          await page.locator('#list').evaluate((list) => {
            // A refresh gives a new element the position of the one it replaces.
            const { scrollTop } = list;
            const next = list.cloneNode(true);
            list.insertAdjacentElement('afterend', next as Element);
            list.remove();
            (next as Element).scrollTop = scrollTop;
          });
          await fill(page, 'list', 200);
          await paint(page);
          expect((await offsets(page)).list).toBe(800);
          await page.locator('#list').evaluate((list) => {
            list.remove();
          });
          await paint(page);
          await page.locator('#empty').evaluate((empty) => {
            empty.insertAdjacentHTML(
              'beforeend',
              '<div id="list" data-void-scroll="list"><div style="height: 3000px"></div></div>',
            );
          });
          await fill(page, 'empty', 4000);
          await expect.poll(() => offsets(page)).toEqual(SCROLLED_LATE);
          await page.close();
        });

        it.runIf(mode === 'preview')('goes on after refreshing a shallow visit', async () => {
          const page = await returnToEmpty();
          // A click from code, because the visitor's own click stops it.
          const click = (name: string) =>
            page.getByRole('button', { name }).evaluate((button: HTMLElement) => button.click());
          await click('tab');
          await expect.poll(() => page.url()).toContain('?tab=all');
          // Wait for the refresh to commit before the rest of the content arrives.
          await click('refresh');
          await page.locator('body[data-refreshed]').waitFor();
          await fill(page, 'empty', 4000);
          await fill(page, 'list', 3000);
          await expect.poll(() => offsets(page)).toEqual(SCROLLED_LATE);
          await page.close();
        });
      });

      it('keeps an element for preserveScroll, also when the next page renders its own', async () => {
        const page = await openIndex();
        await visit(page, 'third', 'third');
        await expect.poll(() => offsets(page)).toEqual(SCROLLED);
        await page.close();
      });

      it('keeps where an element was scrolled to while a preserveScroll page loaded', async () => {
        const page = await openIndex();
        await page.getByTestId('slow-link').click();
        const later = { window: 1100, nav: 300, main: 1300, list: 1500 };
        await scrollAll(page, later);
        expect(await page.locator('#index').count()).toBe(1);
        await page.locator('#slow').waitFor();
        await expect.poll(() => offsets(page)).toEqual(later);
        await page.close();
      });

      it('leaves elements that share a name where they are when the page keeps them', async () => {
        const page = await openIndex();
        await page.locator('#nav').evaluate((nav) => {
          nav.setAttribute('data-void-scroll', 'main');
        });
        await visit(page, 'third', 'third');
        await expect.poll(() => offsets(page)).toEqual(SCROLLED);
        await page.close();
      });

      it('restores without animating when the app scrolls smoothly', async () => {
        const page = await openIndex();
        await visit(page, 'other', 'other');
        await expect.poll(() => offsets(page)).toEqual({ window: 0, nav: 0, main: 0, list: null });
        await page.addStyleTag({ content: '* { scroll-behavior: smooth; }' });
        await recordPaints(page);
        await page.goBack();
        await expect.poll(() => offsets(page)).toEqual(SCROLLED);
        const paints = await page.evaluate(() => window.__paints ?? []);
        for (const { page: painted, window: top, main } of paints) {
          if (painted === 'index') {
            expect([0, SCROLLED.window]).toContain(top);
            expect([0, SCROLLED.main]).toContain(main);
          }
        }
        await page.close();
      });

      it('scrolls to a hash target inside an element', async () => {
        const page = await openIndex();
        const sectionTop = () => topInMain(page, 'section');
        await visit(page, 'section', 'other');
        await expect.poll(sectionTop).toBeCloseTo(0, 0);
        // A new page starts the other elements at the top. A link on the same page leaves them.
        expect((await offsets(page)).nav).toBe(0);
        await scrollAll(page, { window: 0, nav: 150, main: 0, list: null });
        await page.getByTestId('section-link').click();
        await expect.poll(sectionTop).toBeCloseTo(0, 0);
        expect((await offsets(page)).nav).toBe(150);
        await page.close();
      });

      it('scrolls to the hash in the address bar again without loading the page', async () => {
        const page = await browser.newPage();
        await page.goto(`${base}/other`, { waitUntil: 'networkidle' });
        await page.getByTestId('section-anchor').click();
        await expect.poll(() => topInMain(page, 'section')).toBeCloseTo(0, 0);
        const requests: Array<string> = [];
        page.on('request', (request) => requests.push(request.url()));
        await scrollAll(page, { window: 0, nav: 150, main: 0, list: null });
        await page.getByTestId('section-anchor').click();
        await expect.poll(() => topInMain(page, 'section')).toBeCloseTo(0, 0);
        await page.waitForLoadState('networkidle');
        expect((await offsets(page)).nav).toBe(150);
        expect(requests).toEqual([]);

        // An entry the app added at the same address still loads the page.
        await page.evaluate(() => {
          history.pushState(null, '', location.href);
        });
        await page.goBack();
        await page.waitForLoadState('networkidle');
        expect(requests).toEqual([]);
        await page.goForward();
        await expect.poll(() => requests.length).toBe(1);
        await page.close();
      });

      it('leaves the elements until a hash target on the same page appears', async () => {
        const page = await browser.newPage();
        await page.goto(`${base}/other`, { waitUntil: 'networkidle' });
        const scrolled = { window: 0, nav: 150, main: 900, list: null };
        await scrollAll(page, scrolled);
        await page.getByTestId('late-anchor').click();
        await expect.poll(() => page.url()).toContain('#late');
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              requestAnimationFrame(resolve);
            }),
        );
        expect(await offsets(page)).toEqual(scrolled);
        await page.locator('#other').evaluate((other) => {
          other.insertAdjacentHTML('beforeend', '<h2 id="late">late</h2>');
        });
        await expect.poll(() => topInMain(page, 'late')).toBeCloseTo(0, 0);
        expect((await offsets(page)).nav).toBe(150);

        await page.getByTestId('top-anchor').click();
        await expect.poll(() => offsets(page)).toEqual({ window: 0, nav: 0, main: 0, list: null });
        await page.close();
      });
    });
  });
}
