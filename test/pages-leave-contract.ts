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

export const action = defineHandler((c) => c.redirect('/leave/done'));
`;

const DONE_SERVER = `import { defineHandler } from 'void';

export const loader = defineHandler(async (c) => {
  if (c.req.query('slow') !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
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
  const buttons = [
    button('saved', `router.visit('/leave/done', { confirmLeave: false })`),
    button('refresh', 'router.refresh()'),
  ].join('\n      ');
  // The dialog the guide shows. Escape and its plain button close it, which means staying.
  const dialogForm = `<form method="dialog"><button data-testid="draft-stay">stay</button>${button('draft-leave', 'leaving.leave()')}</form>`;
  const noteAnswers =
    button('note-stay', 'leavingNote.stay()') + button('note-leave', 'leavingNote.leave()');
  const style = vue || framework === 'svelte' ? 'style="height: 3000px"' : '';

  switch (framework) {
    case 'react':
      return `import { Form, Link, useConfirmLeave, useForm, useRouter } from '@void/react';
import { useState } from 'react';
import type { Props } from './index.server.ts';

export default function LeavePage({ load }: Props) {
  const router = useRouter();
  const form = useForm('/leave', { draft: '' });
  const [note, setNote] = useState('');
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
      {leavingNote.asking && <div id="note-question">${noteAnswers}</div>}
      <p id="notes">notes</p>
    </main>
  );
}
`;
    case 'vue':
      return `<script setup lang="ts">
import { Form, Link, useConfirmLeave, useForm, useRouter } from '@void/vue';
import { ref } from 'vue';
defineProps<{ load: number }>();
const router = useRouter();
const form = useForm('/leave', { draft: '' });
const note = ref('');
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
    <div v-if="leavingNote.asking" id="note-question">${noteAnswers}</div>
    <p id="notes">notes</p>
  </main>
</template>
`;
    case 'svelte':
      return `<script lang="ts">
  import { Form, Link, useConfirmLeave, useForm, useRouter } from '@void/svelte';
  let { load }: { load: number } = $props();
  const router = useRouter();
  const form = useForm('/leave', { draft: '' });
  let note = $state('');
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
  {#if leavingNote.asking}<div id="note-question">${noteAnswers}</div>{/if}
  <p id="notes">notes</p>
</main>
`;
    case 'solid':
      return `import { Form, Link, useConfirmLeave, useForm, useRouter } from '@void/solid';
import { Show, createSignal } from 'solid-js';
import type { Props } from './index.server.ts';

export default function LeavePage(props: Props) {
  const router = useRouter();
  const form = useForm('/leave', { draft: '' });
  const [note, setNote] = createSignal('');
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
      <Show when={leavingNote.asking}><div id="note-question">${noteAnswers}</div></Show>
      <p id="notes">notes</p>
    </main>
  );
}
`;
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
      [
        'without the Navigation API',
        () => {
          Object.defineProperty(window, 'navigation', { value: undefined });
        },
      ],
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
          await page.evaluate(() => {
            document.cookie = 'slow=1';
          });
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
        await page.locator('#draft').pressSequentially('hello');
        await page.waitForSelector(question);
        const load = await page.locator('#load').textContent();
        await page.getByTestId('refresh').dispatchEvent('click');
        await page.waitForFunction(
          (previous) => document.getElementById('load')?.textContent !== previous,
          load,
        );
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#done');
        expect(path(page)).toBe('/leave/done?slow');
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
      await withForm(async (page) => {
        await page.getByTestId('saved').click();
        await page.waitForSelector('#done');
      });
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
        await page.evaluate(() => {
          document.cookie = 'expired=1';
        });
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
        await page.locator('#draft').pressSequentially('hello');
        await page.waitForSelector(question);
        await page.getByTestId('draft-stay').click();
        await expectUntouched(page);
      });
      // A traversal has already moved the address bar, so staying moves it back.
      await withForm(
        async (page) => {
          await page.locator('#draft').fill('');
          await page.goBack();
          await page.locator('#draft').pressSequentially('hello');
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

    it('asks once for a Link to another site', async () => {
      await withForm(async (page, { dialogs }) => {
        await page.route('https://other.example/', (route) =>
          route.fulfill({ contentType: 'text/html', body: '<p id="site">Other site</p>' }),
        );
        await page.getByTestId('site').click();
        await page.waitForSelector(question);
        await page.getByTestId('draft-leave').click();
        await page.waitForSelector('#site');
        expect(dialogs).toEqual([]);
      });
    });
  });
}
