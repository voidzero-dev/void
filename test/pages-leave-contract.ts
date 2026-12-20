import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

type PagesFramework = 'react' | 'vue' | 'svelte' | 'solid';

const LINKS = [
  ['done', '/leave/done'],
  ['slow', '/leave/done?slow'],
  ['other', '/leave/other'],
  ['query', '/leave?tab=b'],
  ['hash', '/leave#notes'],
  ['site', 'https://other.example/'],
] as const;

const FORM_SERVER = `import { defineHandler } from 'void';

export type Props = Readonly<{ load: number }>;
let loads = 0;

// The cookie stands in for a session that ended.
export const loader = defineHandler<Props>(async (c) => {
  const cookie = c.req.header('cookie') ?? '';
  if (cookie.includes('slow=1')) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return cookie.includes('expired=1') ? c.redirect('/leave/other') : { load: ++loads };
});

export const action = defineHandler(async (c) => {
  const cookie = c.req.header('cookie') ?? '';
  if (cookie.includes('saving=1')) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (cookie.includes('staying=1')) {
    return;
  }
  return c.redirect(cookie.includes('back=1') ? '/leave/done?slow' : '/leave/done');
});
`;

const DONE_SERVER = `import { defineHandler } from 'void';

export const loader = defineHandler(async (c) => {
  if (c.req.query('slow') !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  return {};
});

export const action = defineHandler(() => {});
`;

function formPage(framework: PagesFramework): string {
  const vue = framework === 'vue';
  const links = LINKS.map(
    ([id, href]) =>
      `<Link href="${href}" ${vue ? ':prefetch="false"' : 'prefetch={false}'} data-testid="${id}">${id}</Link>`,
  ).join('\n      ');
  const post = `<Link href="/leave/done" method="post" data-testid="post">post</Link>`;
  const button = (id: string, call: string) => {
    const event = { react: 'onClick', vue: '@click', svelte: 'onclick', solid: 'onClick' }[
      framework
    ];
    return `<button type="button" data-testid="${id}" ${event}=${vue ? `"${call}"` : `{() => ${call}}`}>${id}</button>`;
  };
  const setPanel = (open: boolean) =>
    vue || framework === 'svelte' ? `panel = ${open}` : `setPanel(${open})`;
  const buttons = [
    button('saved', `router.visit('/leave/done', { confirmLeave: false })`),
    button('refresh', 'router.refresh()'),
    button('replace', `router.visit('/leave/done?slow', { confirmLeave: false, replace: true })`),
    button('restart', `router.visit('/leave', { preserveState: false })`),
    button('duplicate', `router.visit('/leave?duplicate', { method: 'POST' })`),
    button('panel', `router.visit('/leave?panel', { shallow: true })`),
    button('open-panel', setPanel(true)),
    button('close-panel', setPanel(false)),
    button('act', `action('/leave')`),
    button('visit-site', `router.visit('https://other.example/')`),
  ].join('\n      ');
  // The dialog the guide shows. Escape and its plain button close it, which means staying.
  const dialogForm = `<form method="dialog"><button data-testid="draft-stay">stay</button>${button('draft-leave', 'leaving.leave()')}</form>`;
  const noteAnswers =
    button('note-stay', 'leavingNote.stay()') + button('note-leave', 'leavingNote.leave()');
  const style = vue || framework === 'svelte' ? 'style="height: 3000px"' : '';

  switch (framework) {
    case 'react':
      return `import { Form, Link, action, useConfirmLeave, useForm, useRouter } from '@void/react';
import { useState } from 'react';
import Panel from './_Panel.tsx';
import type { Props } from './index.server.ts';

export default function LeavePage({ load }: Props) {
  const router = useRouter();
  const form = useForm('/leave', { draft: '' });
  const [note, setNote] = useState('');
  const [panel, setPanel] = useState(false);
  const leaving = useConfirmLeave(form.hasChanges);
  const leavingNote = useConfirmLeave(note !== '');
  return (
    <main style={{ height: 3000 }}>
      <p id="load">{load}</p>
      <Form form={form}>
        <input id="draft" value={form.data.draft} onChange={(e) => form.setData('draft', e.target.value)} />
        <button data-testid="save">save</button>
      </Form>
      <input id="note" value={note} onChange={(e) => setNote(e.target.value)} />
      <a href="/leave/done" data-testid="plain">plain</a>
      ${links}
      ${post}
      ${buttons}
      {leaving.asking && (
        <dialog id="question" ref={(dialog) => dialog?.showModal()} onClose={leaving.stay}>${dialogForm}</dialog>
      )}
      {panel && <Panel />}
      {leavingNote.asking && <div id="note-question">${noteAnswers}</div>}
      <p id="notes">notes</p>
    </main>
  );
}
`;
    case 'vue':
      return `<script setup lang="ts">
import { Form, Link, action, useConfirmLeave, useForm, useRouter } from '@void/vue';
import { ref } from 'vue';
import Panel from './_Panel.vue';
defineProps<{ load: number }>();
const router = useRouter();
const form = useForm('/leave', { draft: '' });
const note = ref('');
const panel = ref(false);
const leaving = useConfirmLeave(() => form.hasChanges);
const leavingNote = useConfirmLeave(() => note.value !== '');
</script>
<template>
  <main ${style}>
    <p id="load">{{ load }}</p>
    <Form :form="form"><input id="draft" v-model="form.data.draft" /><button data-testid="save">save</button></Form>
    <input id="note" v-model="note" />
    <a href="/leave/done" data-testid="plain">plain</a>
      ${links}
      ${post}
      ${buttons}
    <dialog v-if="leaving.asking" id="question" :ref="(el) => (el as HTMLDialogElement | null)?.showModal()" @close="leaving.stay">${dialogForm}</dialog>
    <Panel v-if="panel" />
    <div v-if="leavingNote.asking" id="note-question">${noteAnswers}</div>
    <p id="notes">notes</p>
  </main>
</template>
`;
    case 'svelte':
      return `<script lang="ts">
  import { Form, Link, action, useConfirmLeave, useForm, useRouter } from '@void/svelte';
  import Panel from './_Panel.svelte';
  let { load }: { load: number } = $props();
  const router = useRouter();
  const form = useForm('/leave', { draft: '' });
  let note = $state('');
  let panel = $state(false);
  const leaving = useConfirmLeave(() => form.hasChanges);
  const leavingNote = useConfirmLeave(() => note !== '');
</script>
<main ${style}>
  <p id="load">{load}</p>
  <Form {form}><input id="draft" bind:value={form.data.draft} /><button data-testid="save">save</button></Form>
  <input id="note" bind:value={note} />
  <a href="/leave/done" data-testid="plain">plain</a>
      ${links}
      ${post}
      ${buttons}
  {#if leaving.asking}<dialog id="question" {@attach (dialog) => dialog.showModal()} onclose={leaving.stay}>${dialogForm}</dialog>{/if}
  {#if panel}<Panel />{/if}
  {#if leavingNote.asking}<div id="note-question">${noteAnswers}</div>{/if}
  <p id="notes">notes</p>
</main>
`;
    case 'solid':
      return `import { Form, Link, action, useConfirmLeave, useForm, useRouter } from '@void/solid';
import { Show, createSignal } from 'solid-js';
import Panel from './_Panel.tsx';
import type { Props } from './index.server.ts';

export default function LeavePage(props: Props) {
  const router = useRouter();
  const form = useForm('/leave', { draft: '' });
  const [note, setNote] = createSignal('');
  const [panel, setPanel] = createSignal(false);
  const leaving = useConfirmLeave(() => form.hasChanges);
  const leavingNote = useConfirmLeave(() => note() !== '');
  return (
    <main style={{ height: '3000px' }}>
      <p id="load">{props.load}</p>
      <Form form={form}>
        <input id="draft" value={form.data.draft} onInput={(e) => form.setData('draft', e.target.value)} />
        <button data-testid="save">save</button>
      </Form>
      <input id="note" value={note()} onInput={(e) => setNote(e.target.value)} />
      <a href="/leave/done" data-testid="plain">plain</a>
      ${links}
      ${post}
      ${buttons}
      <Show when={leaving.asking}>
        <dialog id="question" ref={(dialog) => queueMicrotask(() => dialog.showModal())} onClose={leaving.stay}>${dialogForm}</dialog>
      </Show>
      <Show when={panel()}><Panel /></Show>
      <Show when={leavingNote.asking}><div id="note-question">${noteAnswers}</div></Show>
      <p id="notes">notes</p>
    </main>
  );
}
`;
  }
}

/** A part of the form page with changes of its own, which the page can close. */
function panelComponent(framework: PagesFramework): string {
  const hook = `import { useConfirmLeave } from '@void/${framework}';`;
  switch (framework) {
    case 'react':
      return `${hook}\n\nexport default function Panel() {\n  const leaving = useConfirmLeave(true);\n  return leaving.asking && <p id="panel-question">Leave?</p>;\n}\n`;
    case 'vue':
      return `<script setup lang="ts">\n${hook}\nconst leaving = useConfirmLeave(() => true);\n</script>\n<template><p v-if="leaving.asking" id="panel-question">Leave?</p></template>\n`;
    case 'svelte':
      return `<script lang="ts">\n  ${hook}\n  const leaving = useConfirmLeave(() => true);\n</script>\n{#if leaving.asking}<p id="panel-question">Leave?</p>{/if}\n`;
    case 'solid':
      return `${hook}\nimport { Show } from 'solid-js';\n\nexport default function Panel() {\n  const leaving = useConfirmLeave(() => true);\n  return <Show when={leaving.asking}><p id="panel-question">Leave?</p></Show>;\n}\n`;
  }
}

function plainPage(framework: PagesFramework, id: string): string {
  const link = (tag = 'Link') => `<${tag} href="/leave" data-testid="form">form</${tag}>`;
  const markup = `<main id="${id}"><p id="notes">${id}</p>${link()}</main>`;
  if (framework === 'vue') {
    return `<script setup lang="ts">\nimport { Link } from '@void/vue';\n</script>\n<template>${markup}</template>\n`;
  }
  if (framework === 'svelte') {
    return `<script lang="ts">\n  import { Link } from '@void/svelte';\n</script>\n${markup}\n`;
  }
  return `import { Link } from '@void/${framework}';\n\nexport default function LeaveTarget() {\n  return ${markup};\n}\n`;
}

/** Write the pages {@link registerConfirmLeaveTests} navigates. */
export async function writeConfirmLeaveFixture(
  root: string,
  framework: PagesFramework,
): Promise<void> {
  const dir = join(root, 'pages/leave');
  const extension = framework === 'react' || framework === 'solid' ? 'tsx' : framework;
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(join(dir, 'index.server.ts'), FORM_SERVER),
    writeFile(join(dir, `index.${extension}`), formPage(framework)),
    writeFile(join(dir, `_Panel.${extension}`), panelComponent(framework)),
    writeFile(join(dir, 'done.server.ts'), DONE_SERVER),
    writeFile(join(dir, `done.${extension}`), plainPage(framework, 'done')),
    writeFile(join(dir, `other.${extension}`), plainPage(framework, 'other')),
  ]);
}

/**
 * `useConfirmLeave()`, the same in every adapter: a visit that would replace the page waits for
 * the app's answer. Staying leaves the URL, history, scroll, focus and text as they were, and
 * leaving completes the visit that was stopped.
 */
export function registerConfirmLeaveTests({
  getBase,
  newPage,
  waitForHydration,
}: {
  getBase: () => string;
  newPage: () => Promise<Page>;
  waitForHydration: (page: Page) => Promise<void>;
}): void {
  describe('confirm leave', () => {
    let BASE: string;
    beforeAll(() => {
      BASE = getBase();
    });

    const question = '#question';
    const removeNavigationApi = () => {
      Object.defineProperty(window, 'navigation', { value: undefined });
    };
    const path = (page: Page) => page.url().slice(BASE.length);

    async function withForm(
      run: (page: Page, seen: { dialogs: Array<string>; requests: Array<string> }) => Promise<void>,
      { from, script }: { from?: string; script?: () => void } = {},
    ): Promise<void> {
      const page = await newPage();
      try {
        const seen = { dialogs: Array<string>(), requests: Array<string>() };
        page.on('dialog', async (dialog) => {
          seen.dialogs.push(dialog.type());
          await dialog.dismiss();
        });
        page.on('request', (request) => {
          seen.requests.push(`${request.method()} ${request.url().slice(BASE.length)}`);
        });
        if (script) {
          await page.addInitScript(script);
        }
        await page.goto(BASE + (from ?? '/leave'));
        await waitForHydration(page);
        if (from) {
          await page.getByTestId('form').click();
        }
        await page.locator('#draft').pressSequentially('hello');
        seen.requests.length = 0;
        await run(page, seen);
      } finally {
        await page.context().close();
      }
    }

    async function setCookie(page: Page, cookie: string): Promise<void> {
      await page.evaluate((value) => {
        document.cookie = value;
      }, cookie);
    }

    /** Refreshes as a timer would, without touching the page, and waits for the new data. */
    async function refreshInBackground(page: Page): Promise<void> {
      const load = await page.locator('#load').textContent();
      await page.getByTestId('refresh').dispatchEvent('click');
      await waitForNewLoad(page, load);
    }

    async function waitForNewLoad(page: Page, load: string | null): Promise<void> {
      await page.waitForFunction(
        (previous) => document.getElementById('load')?.textContent !== previous,
        load,
      );
    }

    async function serveOtherSite(page: Page): Promise<void> {
      await page.route('https://other.example/', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<p id="site">Other site</p>' }),
      );
    }

    async function expectUntouched(page: Page, url = '/leave'): Promise<void> {
      expect(path(page)).toBe(url);
      expect(await page.locator('#draft').inputValue()).toBe('hello');
    }

    it('holds a Link until the visitor answers', async () => {
      await withForm(async (page, { requests }) => {
        await page.getByTestId('done').click();
        await page.waitForSelector(question);
        expect(requests).toEqual([]);
        await page.getByTestId('draft-stay').click();
        await page.waitForSelector(question, { state: 'detached' });
        await expectUntouched(page);

        await page.getByTestId('done').click();
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#done');
        expect(path(page)).toBe('/leave/done');
      });
    });

    it.each([
      ['with the Navigation API', undefined],
      ['without the Navigation API', removeNavigationApi],
    ])('undoes Back, then repeats it when they leave, %s', async (_name, script) => {
      await withForm(
        async (page) => {
          await page.evaluate(() => {
            window.scrollTo(0, 700);
            // App code can replace the state the router keeps in the entry.
            history.replaceState({ app: true }, '');
          });
          await page.goBack();
          await page.waitForSelector(question);
          await expectUntouched(page);
          expect(await page.evaluate(() => window.scrollY)).toBe(700);
          await page.getByTestId('draft-stay').dispatchEvent('click');
          await page.waitForSelector(question, { state: 'detached' });
          // Firefox before 147 has no Navigation API and loses focus on Back past a hash.
          if (!script) {
            expect(await page.evaluate(() => document.activeElement?.id)).toBe('draft');
          }
          expect(await page.evaluate(() => window.scrollY)).toBe(700);

          // Chromium cannot cancel this one: the visitor has not clicked since the last Back.
          await page.goBack();
          await page.waitForSelector(question);
          await expectUntouched(page);
          await page.getByTestId('draft-leave').click();
          await page.waitForSelector('#done');
          expect(path(page)).toBe('/leave/done#notes');

          await page.goForward();
          await page.waitForSelector('#draft');
          expect(path(page)).toBe('/leave');
          expect(await page.locator('#draft').inputValue()).toBe('');
        },
        { from: '/leave/done#notes', script },
      );
    });

    it('repeats a jump over several entries', async () => {
      await withForm(
        async (page) => {
          await page.getByTestId('hash').click();
          await page.evaluate(() => history.go(-2));
          await page.waitForSelector(question);
          await page.waitForURL('**/leave*');
          await page.getByTestId('draft-leave').click();
          await page.waitForSelector('#done');
          await page.goForward();
          await page.waitForSelector('#draft');
          expect(path(page)).toBe('/leave');
        },
        { from: '/leave/done' },
      );
    });

    it('drops a page that Back was still loading', async () => {
      await withForm(
        async (page) => {
          await page.getByTestId('query').click();
          await page.waitForURL('**/leave?tab=b');
          const load = await page.locator('#load').textContent();
          await setCookie(page, 'slow=1');
          await page.goBack();
          await page.goBack();
          await page.waitForSelector(question);
          await page.getByTestId('draft-stay').click();
          await page.waitForTimeout(1500);
          await expectUntouched(page, '/leave?tab=b');
          expect(await page.locator('#load').textContent()).toBe(load);
        },
        { from: '/leave/other' },
      );
    });

    it('leaves after a background refresh ran during the question', async () => {
      await withForm(async (page) => {
        await page.locator('#draft').fill('');
        await page.getByTestId('slow').click();
        await page.locator('#draft').fill('hello');
        await page.waitForSelector(question);
        await refreshInBackground(page);
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#done');
        expect(path(page)).toBe('/leave/done?slow');
      });
    });

    it('never repeats a POST that was already answered', async () => {
      await withForm(async (page, { requests }) => {
        await page.getByTestId('duplicate').click();
        await page.waitForSelector(question);
        await refreshInBackground(page);
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#done');
        expect(path(page)).toBe('/leave/done');
        expect(requests.filter((request) => request.startsWith('POST'))).toHaveLength(1);
      });
    });

    it('keeps a refresh that is loading when they stay', async () => {
      await withForm(async (page) => {
        const load = await page.locator('#load').textContent();
        await setCookie(page, 'slow=1');
        await page.getByTestId('refresh').click();
        await page.getByTestId('done').click();
        await page.waitForSelector(question);
        await page.getByTestId('draft-stay').click();
        await waitForNewLoad(page, load);
        await expectUntouched(page);
      });
    });

    it.each(['stay', 'leave'])('survives a refresh while Back loads, then %s', async (answer) => {
      await withForm(
        async (page) => {
          await page.locator('#draft').fill('');
          await page.goBack();
          await page.locator('#draft').fill('hello');
          await page.getByTestId('refresh').dispatchEvent('click');
          await page.waitForSelector(question);
          await page.getByTestId(`draft-${answer}`).click();
          if (answer === 'stay') {
            await page.waitForURL('**/leave');
            await expectUntouched(page);
            return;
          }
          await page.waitForSelector('#done');
          await page.goForward();
          await page.waitForSelector('#draft');
          expect(path(page)).toBe('/leave');
        },
        { from: '/leave/done?slow' },
      );
    });

    // One rule: after the answer, where the address bar is now decides how the visit ends.
    describe.each([
      ['Back', async () => {}],
      [
        'a refresh of the page Back moved to',
        async (page: Page) => page.getByTestId('refresh').dispatchEvent('click'),
      ],
    ])('when %s asks', (_owner, start) => {
      it.each([
        ['nothing moved the address', '/leave', async () => {}],
        [
          'a refresh ran meanwhile',
          '/leave',
          async (page: Page) => {
            const answered = page.waitForResponse('**/leave/done?slow');
            await page.getByTestId('refresh').dispatchEvent('click');
            await (await answered).finished();
          },
        ],
        [
          'a save moved the address to the form',
          '/leave',
          async (page: Page) => {
            const load = await page.locator('#load').textContent();
            await setCookie(page, 'staying=1');
            await page.getByTestId('save').dispatchEvent('click');
            await waitForNewLoad(page, load);
          },
        ],
        [
          'the app added an entry',
          '/leave?step=2',
          async (page: Page) => page.evaluate(() => history.pushState(null, '', '/leave?step=2')),
        ],
      ])('leaves for the entry Back moved to after %s', async (_name, forward, move) => {
        await withForm(
          async (page) => {
            await page.locator('#draft').fill('');
            await page.goBack();
            await page.locator('#draft').fill('hello');
            await start(page);
            await page.waitForSelector(question);
            await move(page);
            await page.waitForTimeout(300);
            await page.getByTestId('draft-leave').click();
            await page.waitForSelector('#done');
            expect(path(page)).toBe('/leave/done?slow');

            // It went back to that entry, so the one after it is still there.
            await page.goForward();
            await page.waitForSelector('#draft');
            expect(path(page)).toBe(forward);
          },
          { from: '/leave/done?slow' },
        );
      });
    });

    it.each(['save', 'replace'])(
      'shows the page Back was loading when a %s during the question leads there',
      async (id) => {
        await withForm(
          async (page, { requests }) => {
            await page.locator('#draft').fill('');
            await page.goBack();
            await page.locator('#draft').fill('hello');
            await page.waitForSelector(question);
            await setCookie(page, 'back=1');
            requests.length = 0;
            await page.getByTestId(id).dispatchEvent('click');
            await page.waitForSelector('#done');
            await page.waitForTimeout(1000);
            expect(path(page)).toBe('/leave/done?slow');
            expect(await page.locator('#done').count()).toBe(1);
            expect(requests).not.toContain('GET /leave');
          },
          { from: '/leave/done?slow' },
        );
      },
    );

    it('puts the address back when only the part that asked goes away', async () => {
      await withForm(
        async (page) => {
          await page.locator('#draft').fill('');
          await page.goBack();
          await page.getByTestId('open-panel').click();
          await page.waitForSelector('#panel-question');
          await page.getByTestId('close-panel').click();
          await page.waitForURL('**/leave');
          expect(await page.locator('#draft').count()).toBe(1);

          // Nothing is left to ask about, so the next Back goes through.
          await page.goBack();
          await page.waitForSelector('#done');
          expect(path(page)).toBe('/leave/done?slow');
        },
        { from: '/leave/done?slow' },
      );
    });

    it.each(['done', 'refresh'])(
      'stays on a history entry the app added when %s asks',
      async (id) => {
        await withForm(async (page) => {
          await page.evaluate(() => {
            history.pushState(null, '', '/leave?step=2');
            document.cookie = 'expired=1';
            window.addEventListener('popstate', () => {
              document.body.dataset.popped = 'true';
            });
          });
          await page.getByTestId(id).click();
          await page.waitForSelector(question);
          await page.getByTestId('draft-stay').click();
          await page.waitForTimeout(300);
          await expectUntouched(page, '/leave?step=2');
          expect(await page.locator('body').getAttribute('data-popped')).toBeNull();
        });
      },
    );

    it('returns focus to the field they moved to while Back loaded', async () => {
      await withForm(
        async (page) => {
          await page.locator('#draft').fill('');
          await page.locator('#note').focus();
          await page.goBack();
          await page.locator('#draft').fill('hello');
          await page.waitForSelector(question);
          await page.keyboard.press('Escape');
          await page.waitForURL('**/leave');
          expect(await page.evaluate(() => document.activeElement?.id)).toBe('draft');
        },
        { from: '/leave/done?slow' },
      );
    });

    it('still holds Back in older browsers after the app cleared the history state', async () => {
      await withForm(
        async (page) => {
          await page.evaluate(() => history.replaceState(null, '', location.href));
          await refreshInBackground(page);
          await page.getByTestId('query').click();
          await page.waitForURL('**/leave?tab=b');
          await page.evaluate(() => history.go(-2));
          await page.waitForSelector(question);
          await page.getByTestId('draft-stay').click();
          await expectUntouched(page, '/leave?tab=b');
        },
        { from: '/leave/other', script: removeNavigationApi },
      );
    });

    it('forgets a way back that a shallow visit interrupted', async () => {
      await withForm(
        async (page) => {
          // The push lands while the browser is returning to the form, which cancels the return.
          await page.evaluate(() => {
            window.addEventListener(
              'popstate',
              () => document.querySelector<HTMLElement>('[data-testid=panel]')?.click(),
              { once: true },
            );
          });
          await page.goBack();
          await page.waitForURL('**/leave?panel');
          await page.evaluate(() => {
            location.hash = 'later';
          });
          await page.waitForTimeout(500);
          expect(await page.locator(question).count()).toBe(0);
          await expectUntouched(page, '/leave?panel#later');
        },
        { from: '/leave/other', script: removeNavigationApi },
      );
    });

    it('holds Forward', async () => {
      await withForm(async (page) => {
        await page.locator('#draft').fill('');
        await page.getByTestId('other').click();
        await page.waitForSelector('#other');
        await page.goBack();
        await page.locator('#draft').fill('hello');
        await page.goForward();
        await page.waitForSelector(question);
        await expectUntouched(page);
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#other');
      });
    });

    it('lets a save finish when Back is pressed meanwhile', async () => {
      await withForm(
        async (page, { requests }) => {
          await setCookie(page, 'saving=1');
          await page.getByTestId('save').click();
          await page.goBack();
          await page.waitForSelector(question);
          await page.waitForSelector('#done');
          expect(path(page)).toBe('/leave/done');
          expect(requests.filter((request) => request.startsWith('POST'))).toHaveLength(1);
        },
        { from: '/leave/other' },
      );
    });

    it('asks before starting the same page over', async () => {
      await withForm(async (page) => {
        await page.getByTestId('restart').click();
        await page.waitForSelector(question);
        await page.getByTestId('draft-leave').click();
        await page.waitForFunction(
          () => (document.getElementById('draft') as HTMLInputElement | null)?.value === '',
        );
      });
    });

    it('does not ask when the page stays mounted', async () => {
      await withForm(async (page) => {
        const load = await page.locator('#load').textContent();
        await page.getByTestId('query').click();
        await page.waitForURL('**/leave?tab=b');
        await page.waitForFunction(
          (previous) => document.getElementById('load')?.textContent !== previous,
          load,
        );
        await page.getByTestId('hash').click();
        await page.waitForURL('**/leave#notes');
        await page.goBack();
        await page.waitForURL('**/leave?tab=b');
        expect(await page.locator(question).count()).toBe(0);
        await expectUntouched(page, '/leave?tab=b');
      });
    });

    it('does not ask for a save that redirects, or with confirmLeave: false', async () => {
      await withForm(async (page) => {
        await page.getByTestId('save').click();
        await page.waitForSelector('#done');
      });
      for (const id of ['saved', 'act']) {
        await withForm(async (page) => {
          await page.getByTestId(id).click();
          await page.waitForSelector('#done');
        });
      }
    });

    it('asks before a Link sends a POST', async () => {
      await withForm(async (page, { requests }) => {
        await page.getByTestId('post').click();
        await page.waitForSelector(question);
        expect(requests).toEqual([]);
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#done');
        expect(requests).toContain('POST /leave/done');
      });
    });

    it('asks before showing another page than the one requested', async () => {
      await withForm(async (page) => {
        await setCookie(page, 'expired=1');
        await page.getByTestId('refresh').click();
        await page.waitForSelector(question);
        await page.getByTestId('draft-stay').click();
        await expectUntouched(page);
        await page.getByTestId('refresh').click();
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#other');
      });
    });

    it('asks about text typed while the next page loads', async () => {
      await withForm(async (page) => {
        await page.locator('#draft').fill('');
        await page.getByTestId('slow').click();
        await page.locator('#draft').fill('hello');
        await page.waitForSelector(question);
        await page.getByTestId('draft-stay').click();
        await expectUntouched(page);
      });
      // A traversal has already moved the address bar, so staying moves it back.
      await withForm(
        async (page) => {
          await page.locator('#draft').fill('');
          await page.goBack();
          await page.locator('#draft').fill('hello');
          await page.waitForSelector(question);
          await page.getByTestId('draft-stay').click();
          await page.waitForURL('**/leave');
          await expectUntouched(page);
        },
        { from: '/leave/done?slow' },
      );
    });

    it('keeps one question open for the latest destination', async () => {
      await withForm(async (page) => {
        await page.locator('#draft').fill('');
        await page.locator('#note').pressSequentially('note');
        await page.getByTestId('done').click();
        await page.waitForSelector('#note-question');
        await page.getByTestId('other').click();
        expect(await page.locator('#note-question').count()).toBe(1);
        await page.getByTestId('note-leave').click();
        await page.waitForSelector('#other');
        expect(path(page)).toBe('/leave/other');
      });
    });

    it('asks each guard with changes in turn', async () => {
      await withForm(async (page) => {
        await page.locator('#note').pressSequentially('note');
        await page.getByTestId('done').click();
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#note-question');
        expect(await page.locator(question).count()).toBe(0);
        await page.getByTestId('note-stay').click();
        await expectUntouched(page);
        expect(await page.locator('#note-question').count()).toBe(0);
      });
    });

    it("leaves document loads to the browser's prompt while there are changes", async () => {
      await withForm(async (page, { dialogs }) => {
        await Promise.all([page.waitForEvent('dialog'), page.getByTestId('plain').click()]);
        expect(dialogs).toEqual(['beforeunload']);
        await expectUntouched(page);
        await page.locator('#draft').fill('');
        await page.getByTestId('plain').click();
        await page.waitForSelector('#done');
        expect(dialogs).toEqual(['beforeunload']);
      });
    });

    it.each([
      ['a Link', 'site'],
      ['router.visit()', 'visit-site'],
    ])('asks once for %s to another site', async (_name, id) => {
      await withForm(async (page, { dialogs }) => {
        await serveOtherSite(page);
        await page.getByTestId(id).click();
        await page.waitForSelector(question);
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#site');
        expect(dialogs).toEqual([]);
      });
    });
  });
}
