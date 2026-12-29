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

const HELD_SERVER = `import { defineHandler } from 'void';

// The cookie stands in for a session that ended, so a refresh leads to another page.
export const loader = defineHandler((c) =>
  c.req.header('cookie')?.includes('gone=1') ? c.redirect('/held/next') : {},
);
`;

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

declare global {
  interface Window {
    /** While set, `/held/next` waits for it before it can show. */
    __nextGate?: Promise<void> | undefined;
    __openNextGate?: () => void;
    /** `/held/next` started to render. */
    __nextStarted?: boolean;
    /** Visits and refreshes started by the held form's buttons use a view transition. */
    __animated?: boolean;
    /** Lets the browser run a view transition's update. It waits for this in these tests. */
    __runTransition?: () => void;
  }
}

/**
 * Pages for the time between a page's data arriving and the page replacing the one on screen.
 * `/held/next` waits while it renders, which the layout's Suspense shows in each framework's way.
 */
function heldPages(framework: PagesFramework, asyncMode: boolean): Record<string, string> {
  const dialog = (stay: string, leave: string) =>
    `<div id="question"><button type="button" data-testid="stay" ${stay}>stay</button><button type="button" data-testid="leave" ${leave}>leave</button></div>`;
  const noteDialog = (stay: string, leave: string) =>
    dialog(stay, leave)
      .replace('"question"', '"note-question"')
      .replace('"stay"', '"note-stay"')
      .replace('"leave"', '"note-leave"');
  const click = { react: 'onClick', vue: '@click', svelte: 'onclick', solid: 'onClick' }[framework];
  const call = (name: string) => (framework === 'vue' ? `"${name}()"` : `{${name}}`);
  const ways = `<button type="button" data-testid="visit" ${click}=${call('visit')}>visit</button> <button type="button" data-testid="refresh" ${click}=${call('refresh')}>refresh</button>`;
  const functions = `const visit = () => void router.visit('/held/next', { viewTransition: window.__animated });
  const refresh = () => void router.refresh({ viewTransition: window.__animated });`;
  const links = `<Link href="/held/next" data-testid="next">next</Link> <Link href="/held/next" ${framework === 'vue' ? ':view-transition="true"' : 'viewTransition'} data-testid="animated">animated</Link> ${ways}`;
  switch (framework) {
    case 'react':
      return {
        'layout.tsx': `export default function HeldLayout({ children }: { children: React.ReactNode }) {\n  return <section>{children}</section>;\n}\n`,
        'index.tsx': `import { Link, useConfirmLeave, useRouter } from '@void/react';
import { useState } from 'react';
export default function HeldForm() {
  const router = useRouter();
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');
  const leaving = useConfirmLeave(draft !== '');
  const leavingNote = useConfirmLeave(note !== '');
  ${functions}
  return <main id="form"><input id="draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
    <input id="note" value={note} onChange={(e) => setNote(e.target.value)} />${links}
    {leaving.asking && ${dialog('onClick={leaving.stay}', 'onClick={leaving.leave}')}}
    {leavingNote.asking && ${noteDialog('onClick={leavingNote.stay}', 'onClick={leavingNote.leave}')}}</main>;
}\n`,
        'next.tsx': `import { Link } from '@void/react';
import { use } from 'react';
export default function HeldNext() {
  if (typeof window !== 'undefined') {
    window.__nextStarted = true;
    if (window.__nextGate) use(window.__nextGate);
  }
  return <main id="next"><Link href="/held" data-testid="form">form</Link></main>;
}\n`,
      };
    case 'vue':
      return {
        'layout.vue': `<script setup lang="ts">
import { useRouter } from '@void/vue';
const router = useRouter();
</script>
<template><Suspense><section :key="router.path"><slot /></section></Suspense></template>\n`,
        'index.vue': `<script setup lang="ts">
import { Link, useConfirmLeave, useRouter } from '@void/vue';
import { ref } from 'vue';
const router = useRouter();
const draft = ref('');
const note = ref('');
const leaving = useConfirmLeave(() => draft.value !== '');
const leavingNote = useConfirmLeave(() => note.value !== '');
${functions}
</script>
<template><main id="form"><input id="draft" v-model="draft" /><input id="note" v-model="note" />${links}
  <template v-if="leaving.asking">${dialog('@click="leaving.stay"', '@click="leaving.leave"')}</template>
  <template v-if="leavingNote.asking">${noteDialog('@click="leavingNote.stay"', '@click="leavingNote.leave"')}</template></main></template>\n`,
        'next.vue': `<script setup lang="ts">
import { Link } from '@void/vue';
if (typeof window !== 'undefined') window.__nextStarted = true;
await (typeof window === 'undefined' ? undefined : window.__nextGate);
</script>
<template><main id="next"><Link href="/held" data-testid="form">form</Link></main></template>\n`,
      };
    case 'svelte':
      return {
        'layout.svelte': `<script lang="ts">\n  let { children } = $props();\n</script>\n<section>{@render children()}</section>\n`,
        'index.svelte': `<script lang="ts">
  import { Link, useConfirmLeave, useRouter } from '@void/svelte';
  const router = useRouter();
  let draft = $state('');
  let note = $state('');
  const leaving = useConfirmLeave(() => draft !== '');
  const leavingNote = useConfirmLeave(() => note !== '');
  ${functions}
</script>
<main id="form"><input id="draft" bind:value={draft} /><input id="note" bind:value={note} />${links}
  {#if leaving.asking}${dialog('onclick={leaving.stay}', 'onclick={leaving.leave}')}{/if}
  {#if leavingNote.asking}${noteDialog('onclick={leavingNote.stay}', 'onclick={leavingNote.leave}')}{/if}</main>\n`,
        'next.svelte': `<script lang="ts">
  import { Link } from '@void/svelte';
  const gate = typeof window === 'undefined' ? undefined : window.__nextGate;
  if (typeof window !== 'undefined') window.__nextStarted = true;
</script>
${
  asyncMode
    ? '{await gate}<main id="next"><Link href="/held" data-testid="form">form</Link></main>'
    : '{#await gate}<p>loading</p>{:then}<main id="next"><Link href="/held" data-testid="form">form</Link></main>{/await}'
}\n`,
      };
    case 'solid':
      return {
        'layout.tsx': `import { Suspense } from 'solid-js';
import type { JSX } from 'solid-js';
export default function HeldLayout(props: { children: JSX.Element }) {
  return <Suspense fallback={<p>loading</p>}>{props.children}</Suspense>;
}\n`,
        'index.tsx': `import { Link, useConfirmLeave, useRouter } from '@void/solid';
import { Show, createSignal } from 'solid-js';
export default function HeldForm() {
  const router = useRouter();
  const [draft, setDraft] = createSignal('');
  const [note, setNote] = createSignal('');
  const leaving = useConfirmLeave(() => draft() !== '');
  const leavingNote = useConfirmLeave(() => note() !== '');
  ${functions}
  return <main id="form"><input id="draft" value={draft()} onInput={(e) => setDraft(e.target.value)} />
    <input id="note" value={note()} onInput={(e) => setNote(e.target.value)} />${links}
    <Show when={leaving.asking}>${dialog('onClick={leaving.stay}', 'onClick={leaving.leave}')}</Show>
    <Show when={leavingNote.asking}>${noteDialog('onClick={leavingNote.stay}', 'onClick={leavingNote.leave}')}</Show></main>;
}\n`,
        'next.tsx': `import { Link } from '@void/solid';
import { createResource } from 'solid-js';
export default function HeldNext() {
  if (typeof window !== 'undefined') window.__nextStarted = true;
  const [ready] = createResource(async () => {
    if (typeof window !== 'undefined') await window.__nextGate;
    return 'next';
  });
  return <main id={ready()}><Link href="/held" data-testid="form">form</Link></main>;
}\n`,
      };
  }
}

/** Write the pages {@link registerConfirmLeaveTests} navigates. */
export async function writeConfirmLeaveFixture(
  root: string,
  framework: PagesFramework,
  { svelteAsyncMode = false }: { svelteAsyncMode?: boolean } = {},
): Promise<void> {
  const dir = join(root, 'pages/leave');
  const extension = framework === 'react' || framework === 'solid' ? 'tsx' : framework;
  const heldDir = join(root, 'pages/held');
  await mkdir(dir, { recursive: true });
  await mkdir(heldDir, { recursive: true });
  await Promise.all([
    writeFile(join(heldDir, 'index.server.ts'), HELD_SERVER),
    ...Object.entries(heldPages(framework, svelteAsyncMode)).map(([name, source]) =>
      writeFile(join(heldDir, name), source),
    ),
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
  framework,
  getBase,
  newPage,
  waitForHydration,
}: {
  framework: PagesFramework;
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
      {
        from,
        script,
        prepare,
      }: { from?: string; script?: () => void; prepare?: (page: Page) => Promise<void> } = {},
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
        if (prepare) {
          await prepare(page);
          await waitForHydration(page);
        }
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
          await page.getByTestId('open-panel').dispatchEvent('click');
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

    it('puts the address back past an entry from an older release', async () => {
      await withForm(
        async (page) => {
          await page.locator('#draft').fill('');
          await page.getByTestId('done').click();
          await page.getByTestId('form').click();
          await page.locator('#draft').fill('hello');
          await page.goBack();
          await page.waitForSelector(question);
          await page.getByTestId('draft-stay').click();
          await page.waitForSelector(question, { state: 'detached' });
          await expectUntouched(page);
        },
        {
          from: '/leave/other',
          script: removeNavigationApi,
          // Releases before this one stored only a scroll key.
          prepare: async (page) => {
            await page.evaluate(() => history.replaceState({ __voidScrollKey: 'old' }, ''));
            await page.reload();
          },
        },
      );
    });

    it('never moves the wrong way between entries it numbered apart', async () => {
      await withForm(
        async (page) => {
          // /leave/other, /leave, /leave/done, then an entry the app adds. Reloaded there, the
          // router can't know how far the entries before it are.
          await page.locator('#draft').fill('');
          await page.getByTestId('done').click();
          await page.waitForSelector('#done');
          await page.evaluate(() => history.pushState(null, '', '/leave/other'));
          await page.reload();
          await waitForHydration(page);
          await page.getByTestId('form').click();
          await page.locator('#draft').fill('hello');
          await page.evaluate(() => history.go(-2));
          await page.waitForSelector(question);
          await page.getByTestId('draft-stay').click();
          await page.waitForTimeout(500);
          // The guide names this gap: the draft stays, and so does the address.
          await expectUntouched(page, '/leave/done');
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
        // The router can't tell which form a save covers, so it doesn't ask about this one.
        await page.locator('#note').fill('note');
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

    registerPageReplacementTests({
      // React transitions and Vue's Suspense keep the page on screen while the next one waits.
      keepsPage: framework === 'react' || framework === 'vue',
      getBase,
      newPage,
      waitForHydration,
    });

    it.each([
      ['a Link', 'site'],
      ['router.visit()', 'visit-site'],
    ])('drops a confirmed visit that was loading when %s asks again', async (_name, id) => {
      await withForm(async (page) => {
        await page.getByTestId('slow').click();
        await page.getByTestId('draft-leave').click();
        await page.locator('#draft').fill('a new draft');
        await page.getByTestId(id).click();
        await page.waitForSelector(question);
        await page.getByTestId('draft-stay').click();
        await page.waitForTimeout(3000);
        expect(path(page)).toBe('/leave');
        expect(await page.locator('#draft').inputValue()).toBe('a new draft');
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

/** The browser runs a view transition's update some frames after it was asked to. */
function holdTransitions(): void {
  const start = document.startViewTransition.bind(document);
  document.startViewTransition = ((update: () => Promise<void>) => {
    let settle!: () => void;
    const updateCallbackDone = new Promise<void>((resolve) => {
      settle = resolve;
    });
    window.__runTransition = () => void start(update).updateCallbackDone.then(settle);
    document.body.dataset.capturing = 'true';
    return { updateCallbackDone, skipTransition() {} };
  }) as unknown as typeof document.startViewTransition;
}

/**
 * The page on screen asks about anything typed until the next page replaces it, also when that
 * page's data has arrived and it is only waiting to render.
 */
export function registerPageReplacementTests({
  keepsPage,
  getBase,
  newPage,
  waitForHydration,
}: {
  /** Whether the framework keeps the page on screen while the next one waits to render. */
  keepsPage: boolean;
  getBase: () => string;
  newPage: () => Promise<Page>;
  waitForHydration: (page: Page) => Promise<void>;
}): void {
  describe('until the next page replaces it', () => {
    let BASE: string;
    beforeAll(() => {
      BASE = getBase();
    });
    const question = '#question';
    const path = (page: Page) => page.url().slice(BASE.length);

    async function onHeldForm(
      run: (page: Page) => Promise<void>,
      { fromNext = false, script }: { fromNext?: boolean; script?: () => void } = {},
    ): Promise<void> {
      const page = await newPage();
      try {
        if (script) {
          await page.addInitScript(script);
        }
        await page.goto(BASE + '/held');
        await waitForHydration(page);
        if (fromNext) {
          await page.getByTestId('next').click();
          await page.getByTestId('form').click();
        }
        await page.waitForSelector('#form');
        await page.evaluate(() => {
          window.__nextStarted = false;
          window.__nextGate = new Promise((resolve) => {
            window.__openNextGate = resolve;
          });
        });
        await run(page);
      } finally {
        await page.context().close();
      }
    }

    it.each([
      ['a Link', false, (page: Page) => page.getByTestId('next').click()],
      ['Back', true, (page: Page) => page.goBack()],
    ])('asks about text typed while the page from %s waits', async (_name, fromNext, go) => {
      await onHeldForm(
        async (page) => {
          await go(page);
          await page.waitForFunction(() => window.__nextStarted);
          if (!keepsPage) {
            // The form is gone as soon as the next page starts, so nothing more can be typed.
            await page.waitForSelector('#form', { state: 'detached' });
            return;
          }
          await page.locator('#draft').fill('hello');
          await page.waitForSelector(question);
          await page.getByTestId('stay').click();
          await page.waitForSelector(question, { state: 'detached' });
          await page.evaluate(() => window.__openNextGate?.());
          await page.waitForTimeout(500);
          expect(path(page)).toBe('/held');
          expect(await page.locator('#draft').inputValue()).toBe('hello');

          await page.getByTestId('next').click();
          await page.getByTestId('leave').click();
          await page.waitForSelector('#next');
          await page.waitForURL(BASE + '/held/next');
        },
        { fromNext },
      );
    });

    it('leaves for a page that was waiting when they typed', async () => {
      if (!keepsPage) {
        return;
      }
      await onHeldForm(async (page) => {
        await page.getByTestId('next').click();
        await page.waitForFunction(() => window.__nextStarted);
        await page.locator('#draft').fill('hello');
        await page.getByTestId('leave').click();
        await page.evaluate(() => window.__openNextGate?.());
        await page.waitForSelector('#next');
        await page.waitForURL(BASE + '/held/next');
      });
    });

    it('asks about text typed before a view transition updates the page', async () => {
      await onHeldForm(
        async (page) => {
          await page.evaluate(() => window.__openNextGate?.());
          await page.getByTestId('animated').click();
          await page.waitForFunction(() => document.body.dataset.capturing === 'true');
          await page.locator('#draft').fill('hello');
          await page.evaluate(() => window.__runTransition?.());
          await page.waitForSelector(question);
          await page.getByTestId('stay').click();
          await page.waitForTimeout(500);
          expect(path(page)).toBe('/held');
          expect(await page.locator('#draft').inputValue()).toBe('hello');
        },
        { script: holdTransitions },
      );
    });

    // Leave speaks for the changes someone was asked about, not for the whole visit.
    const ways = [
      ['a Link', { asksFirst: true, start: (page: Page) => page.getByTestId('next').click() }],
      [
        'router.visit()',
        { asksFirst: true, start: (page: Page) => page.getByTestId('visit').click() },
      ],
      ['Back', { asksFirst: true, start: (page: Page) => page.goBack() }],
      // A refresh asks once its answer turns out to be another page.
      [
        'a refresh',
        { asksFirst: false, start: (page: Page) => page.getByTestId('refresh').click() },
      ],
    ] as const;
    // Back can't ask for a view transition, only the app's config can. A page that never waits
    // on screen has no time to be edited.
    const moments = ['its data loads', 'it waits to render', 'a view transition starts'] as const;
    const cells = ways.flatMap(([way, options]) =>
      moments.flatMap((moment) =>
        (moment === 'it waits to render' && !keepsPage) ||
        (moment === 'a view transition starts' && way === 'Back')
          ? []
          : [[way, moment, options] as const],
      ),
    );

    describe.each(cells)('after Leave for %s, while %s', (way, moment, { asksFirst, start }) => {
      const loading = moment === 'its data loads';
      const animated = moment === 'a view transition starts';

      /** Leaves with a changed draft, and calls `edit` while the page is still on screen. */
      async function leaveAndEdit(
        edit: (page: Page) => Promise<void>,
        then: (page: Page) => Promise<void>,
        { draftIsAsked = true }: { draftIsAsked?: boolean } = {},
      ): Promise<void> {
        await onHeldForm(
          async (page) => {
            let openData = () => {};
            let requested = () => {};
            const dataGate = new Promise<void>((resolve) => {
              openData = resolve;
            });
            const dataRequested = new Promise<void>((resolve) => {
              requested = resolve;
            });
            if (loading) {
              await page.route(
                (url) => url.pathname.startsWith('/held'),
                async (route) => {
                  requested();
                  await dataGate;
                  await route.continue();
                },
              );
            }
            await page.evaluate((viewTransition) => {
              window.__animated = viewTransition;
            }, animated);
            if (moment !== 'it waits to render') {
              await page.evaluate(() => window.__openNextGate?.());
            }
            if (!asksFirst) {
              await page.evaluate(() => {
                document.cookie = 'gone=1';
              });
            }
            const leaveDraft = () => page.getByTestId('leave').click();

            await page.locator('#draft').fill('first');
            await (animated && way === 'a Link'
              ? page.getByTestId('animated').click()
              : start(page));
            if (asksFirst || !loading) {
              await leaveDraft();
            }
            if (loading) {
              await dataRequested;
            } else if (animated) {
              await page.waitForFunction(() => document.body.dataset.capturing === 'true');
            } else {
              await page.waitForFunction(() => window.__nextStarted);
            }
            await edit(page);
            openData();
            await page.evaluate(() => window.__runTransition?.());
            if (!asksFirst && loading && draftIsAsked) {
              await leaveDraft();
            }
            await then(page);
          },
          { fromNext: way === 'Back', script: animated ? holdTransitions : undefined },
        );
      }

      const finish = async (page: Page) => {
        await page.evaluate(() => {
          window.__openNextGate?.();
          window.__runTransition?.();
        });
        await page.waitForSelector('#next');
        await page.waitForURL(BASE + '/held/next');
      };

      it('asks about a second form', async () => {
        await leaveAndEdit(
          (page) => page.locator('#note').fill('second'),
          async (page) => {
            await page.waitForSelector('#note-question');
            expect(await page.locator(question).count()).toBe(0);
            await page.getByTestId('note-stay').click();
            await page.waitForTimeout(300);
            expect(path(page)).toBe('/held');
            expect(await page.locator('#draft').inputValue()).toBe('first');
            expect(await page.locator('#note').inputValue()).toBe('second');
          },
        );
      });

      it('asks again about a form that was cleared and edited', async () => {
        await leaveAndEdit(
          async (page) => {
            await page.locator('#draft').fill('');
            await page.locator('#draft').fill('again');
          },
          async (page) => {
            await page.waitForSelector(question);
            await page.getByTestId('leave').click();
            // A transition the edit stopped starts over.
            await page.waitForTimeout(100);
            await finish(page);
          },
          { draftIsAsked: false },
        );
      });

      it('does not ask again about more typing in the same form', async () => {
        await leaveAndEdit((page) => page.locator('#draft').fill('first and more'), finish);
      });
    });

    it('asks again about a form cleared and edited while the second question is open', async () => {
      await onHeldForm(async (page) => {
        await page.evaluate(() => window.__openNextGate?.());
        await page.locator('#draft').fill('first');
        await page.locator('#note').fill('second');
        await page.getByTestId('next').click();
        await page.getByTestId('leave').click();
        await page.waitForSelector('#note-question');
        await page.locator('#draft').fill('');
        await page.locator('#draft').fill('again');
        await page.getByTestId('note-leave').click();
        await page.waitForSelector(question);
        await page.getByTestId('leave').click();
        await page.waitForSelector('#next');
      });
    });
  });
}
