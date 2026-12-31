import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Browser, Locator, Page } from 'playwright';
import { assert, beforeAll, it } from 'vite-plus/test';
import { waitForIslandsHydrated } from './browser-helpers.ts';
import type { PagesFramework } from './pages-client-contract.ts';

/**
 * `useForm()` and `useIslandForm()` behavior every adapter shares. The pages are written into
 * an isolated playground copy by {@link writeFormContractFixtures}.
 */
export function registerSharedFormTests({
  getBase,
  getBrowser,
}: {
  getBase: () => string;
  getBrowser: () => Browser;
}): void {
  let BASE: string;
  beforeAll(() => {
    BASE = getBase();
  });

  async function newPage(): Promise<Page> {
    const context = await getBrowser().newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    return page;
  }

  /** The loader's per-response stamp on the errors page, which changes when a response commits. */
  function renderedOn(page: Page): () => Promise<string | null> {
    return () => page.getByTestId('rendered-at').textContent();
  }

  async function readJson(locator: Locator): Promise<unknown> {
    const value = await locator.textContent();
    assert(value !== null, 'Expected serialized JSON text.');
    return JSON.parse(value);
  }

  it('useForm shows the page-level validation errors of a page rendered by a native form post', async ({
    expect,
  }) => {
    const page = await newPage();
    const rendered = renderedOn(page);
    try {
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      // A form posted before hydration, or without JavaScript, gets the page back with errors.
      await Promise.all([
        page.waitForEvent('load'),
        page.evaluate(() => {
          document.body.insertAdjacentHTML(
            'beforeend',
            '<form method="post" name="native-post"><input name="title" value=""></form>',
          );
          document.forms.namedItem('native-post')?.submit();
        }),
      ]);
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await readJson(page.getByTestId('errors'))).toEqual({ title: 'Title is required' });

      // A refresh answers without errors, so it leaves the native errors in place.
      const native = await rendered();
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect.poll(rendered).not.toBe(native);
      expect(await readJson(page.getByTestId('errors'))).toEqual({ title: 'Title is required' });
      expect(await readJson(page.getByTestId('other-errors'))).toEqual({
        title: 'Title is required',
      });

      // A page-level error belongs to its field like any other: editing the field clears it.
      await page.getByLabel('Title', { exact: true }).fill('Draft');
      await expect.poll(() => readJson(page.getByTestId('errors'))).toEqual({});

      // A client retry gets its own validation result. The other form keeps the native errors:
      // the retry's response judged only the submitting form, and errors stay until edited.
      await page.getByLabel('Title', { exact: true }).fill('');
      const beforeRetry = await rendered();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      // The retry's response renders the page again with a new loader result.
      await expect.poll(rendered).not.toBe(beforeRetry);
      await expect.poll(() => page.getByTestId('pending').textContent()).toBe('false');
      expect(await readJson(page.getByTestId('errors'))).toEqual({ title: 'Title is required' });
      expect(await readJson(page.getByTestId('other-errors'))).toEqual({
        title: 'Title is required',
      });
    } finally {
      await page.context().close();
    }
  });

  it('shows validation on the destination when submitting from another page', async ({
    expect,
  }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/form-contract/start');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.waitForURL(BASE + '/form-contract/errors');
      expect(await readJson(page.getByTestId('errors'))).toEqual({ title: 'Title is required' });
    } finally {
      await page.context().close();
    }
  });

  it('keeps validation errors on the submitting form when the action renders the page', async ({
    expect,
  }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect
        .poll(() => readJson(page.getByTestId('errors')))
        .toEqual({ title: 'Title is required' });
      await expect.poll(() => page.getByTestId('pending').textContent()).toBe('false');
      expect(await readJson(page.getByTestId('other-errors'))).toEqual({});
    } finally {
      await page.context().close();
    }
  });

  it('useForm submits on a page whose loader sets an error status', async ({ expect }) => {
    const page = await newPage();
    const errors = () => readJson(page.getByTestId('errors'));
    const rendered = renderedOn(page);
    try {
      await page.context().addCookies([{ name: 'page-status', value: '503', url: BASE }]);
      const document = await page.goto(BASE + '/form-contract/errors');
      expect(document?.status()).toBe(503);
      await page.waitForSelector('#app[data-hydrated="true"]');

      // The status is the page's, so it doesn't replace what the action answers.
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(errors).toEqual({ title: 'Title is required' });
      await expect.poll(() => page.getByTestId('pending').textContent()).toBe('false');

      const invalid = await rendered();
      await page.getByLabel('Title', { exact: true }).fill('Draft');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(rendered).not.toBe(invalid);
      await expect.poll(() => page.getByTestId('pending').textContent()).toBe('false');
      expect(await errors()).toEqual({});
    } finally {
      await page.context().close();
    }
  });

  it('useForm follows a redirect status that the loader sets after the action', async ({
    expect,
  }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.context().addCookies([{ name: 'page-status', value: '303', url: BASE }]);
      await page.getByLabel('Title', { exact: true }).fill('Draft');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.waitForURL(BASE + '/form-contract/fields');
      await page.getByTestId('checked-errors').waitFor();
    } finally {
      await page.context().close();
    }
  });

  it('reset clears errors only for fields whose values change', async ({ expect }) => {
    const page = await newPage();
    try {
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      const title = page.getByLabel('Title', { exact: true });
      await title.fill('Draft');
      await page.getByRole('button', { name: 'Set title error' }).click();
      await page.getByRole('button', { name: 'Set note error' }).click();
      expect(await readJson(page.getByTestId('errors'))).toEqual({
        title: 'Invalid',
        note: 'Set while saving',
      });
      await page.getByRole('button', { name: 'Reset' }).click();
      expect(await title.inputValue()).toBe('');
      expect(await readJson(page.getByTestId('errors'))).toEqual({ note: 'Set while saving' });
    } finally {
      await page.context().close();
    }
  });

  it('useForm shows the errors of each page action posted without it, after an edit too', async ({
    expect,
  }) => {
    const page = await newPage();
    const errors = () => readJson(page.getByTestId('errors'));
    try {
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      // A page action that no form submitted answers the whole page, so every form shows it.
      await page.getByRole('button', { name: 'Post without form', exact: true }).click();
      await expect.poll(errors).toEqual({ title: 'Title is required' });
      expect(await readJson(page.getByTestId('other-errors'))).toEqual({
        title: 'Title is required',
      });
      await page.getByLabel('Title', { exact: true }).fill('Draft');
      await expect.poll(errors).toEqual({});
      // The next response repeats the message; it is a new response, so the form shows it.
      await page.getByRole('button', { name: 'Post without form', exact: true }).click();
      await expect.poll(errors).toEqual({ title: 'Title is required' });
    } finally {
      await page.context().close();
    }
  });

  it('useForm replaces errors set during a submit with the validation errors it answers with', async ({
    expect,
  }) => {
    const page = await newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await page.route('**/form-contract/errors', async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        await held;
        await route.fulfill({
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({ errors: { title: 'Title is taken' } }),
        });
      });
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(() => page.getByTestId('pending').textContent()).toBe('true');
      await page.getByRole('button', { name: 'Set note error', exact: true }).click();
      release();
      await expect.poll(() => page.getByTestId('pending').textContent()).toBe('false');
      expect(await readJson(page.getByTestId('errors'))).toEqual({ title: 'Title is taken' });
    } finally {
      release();
      await page.context().close();
    }
  });

  it('useForm reruns a reader of one flag only when that flag changes', async ({ expect }) => {
    const page = await newPage();
    const runs = () => page.evaluate(() => document.body.dataset.flagRuns);
    try {
      await page.goto(BASE + '/form-contract/errors');
      await page.waitForSelector('#app[data-hydrated="true"]');
      const before = await runs();
      expect(before).toBeDefined();
      // Errors change; wasSuccessful does not, so its reader stays idle.
      await page.getByRole('button', { name: 'Set note error', exact: true }).click();
      await expect
        .poll(() => readJson(page.getByTestId('errors')))
        .toEqual({ note: 'Set while saving' });
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(resolve);
          }),
      );
      expect(await runs()).toBe(before);
    } finally {
      await page.context().close();
    }
  });

  it('useForm reruns a field validator only when its own field changes', async ({ expect }) => {
    const page = await newPage();
    const errors = () => readJson(page.getByTestId('checked-errors'));
    try {
      await page.goto(BASE + '/form-contract/fields');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await expect.poll(errors).toEqual({ title: 'Required', note: 'Required' });

      // The title validator reads only the title, so a note edit leaves it idle.
      await page.getByRole('button', { name: 'Clear title error', exact: true }).click();
      await expect.poll(errors).toEqual({ note: 'Required' });
      await page.getByLabel('Checked note', { exact: true }).fill('Hello');
      await expect.poll(errors).toEqual({});

      // The note validator, which assigns its error in Vue and Svelte, ignores title edits.
      await page.getByLabel('Checked note', { exact: true }).fill('');
      await expect.poll(errors).toEqual({ note: 'Required' });
      await page.getByRole('button', { name: 'Clear note error', exact: true }).click();
      await expect.poll(errors).toEqual({});
      await page.getByLabel('Checked title', { exact: true }).fill('Draft');
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(resolve);
          }),
      );
      expect(await errors()).toEqual({});

      // A reset that empties the note runs its validator, whose error describes the reset value.
      await page.getByLabel('Checked note', { exact: true }).fill('Hello');
      await page.getByRole('button', { name: 'Reset checked note', exact: true }).click();
      await expect.poll(errors).toEqual({ note: 'Required' });
    } finally {
      await page.context().close();
    }
  });

  it('useIslandForm resets nested defaults after a nested edit', async ({ expect }) => {
    const page = await newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const state = async () => ({
      data: await readJson(page.getByTestId('island-values')),
      dirty: await page.getByTestId('island-dirty').textContent(),
    });
    try {
      await page.goto(BASE + '/form-contract/island');
      await waitForIslandsHydrated(page, 1);
      for (let attempt = 0; attempt < 2; attempt++) {
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        await expect.poll(state).toEqual({ data: { profile: { name: 'Grace' } }, dirty: 'true' });
        await page.getByRole('button', { name: 'Reset', exact: true }).click();
        await expect.poll(state).toEqual({ data: { profile: { name: 'Ada' } }, dirty: 'false' });
      }
      expect(errors).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
}

const ERRORS_SERVER = `import { object, optional, pipe, string, minLength } from 'valibot';
import { defineHandler } from 'void';

export const loader = defineHandler((c) => {
  const cookie = c.req.header('Cookie');
  if (cookie?.includes('page-status=503')) c.status(503);
  if (cookie?.includes('page-status=303')) {
    c.status(303);
    c.header('Location', '/form-contract/fields');
  }
  return { renderedAt: crypto.randomUUID() };
});
export const action = defineHandler.withValidator({
  body: object({
    title: pipe(string(), minLength(1, 'Title is required')),
    note: optional(string()),
  }),
})(() => {});
`;

const FORM_CONTRACT_PAGES: Record<PagesFramework, Record<string, string>> = {
  react: {
    'errors.tsx': `import { useEffect } from 'react';
import { Form, useForm, useRouter } from '@void/react';

export default function FormContractErrors(props: { renderedAt?: string }) {
  const router = useRouter();
  const form = useForm('/form-contract/errors', { title: '', note: '' }, { throwOnError: false });
  const other = useForm('/form-contract/errors', { title: '', note: '' });
  useEffect(() => {
    document.body.dataset.flagRuns = String(Number(document.body.dataset.flagRuns ?? 0) + 1);
  }, [form.wasSuccessful]);
  return (
    <Form form={form}>
      <output data-testid="errors">{JSON.stringify(form.errors)}</output>
      <output data-testid="other-errors">{JSON.stringify(other.errors)}</output>
      <output data-testid="pending">{String(form.pending)}</output>
      <output data-testid="rendered-at">{props.renderedAt}</output>
      <label>
        Title
        <input value={form.data.title} onChange={(event) => form.setData('title', event.currentTarget.value)} />
      </label>
      <button type="button" onClick={() => form.setError('title', 'Invalid')}>Set title error</button>
      <button type="button" onClick={() => form.setError('note', 'Set while saving')}>Set note error</button>
      <button type="button" onClick={() => form.reset()}>Reset</button>
      <button type="button" onClick={() => void router.refresh()}>Refresh</button>
      <button type="button" onClick={() => void router.visit('/form-contract/errors', { method: 'POST', data: { title: '' } }).catch(() => {})}>Post without form</button>
      <button type="submit">Save</button>
    </Form>
  );
}
`,
    'fields.tsx': `import { useEffect } from 'react';
import { useForm } from '@void/react';

export default function FormContractFields() {
  const checked = useForm('/form-contract/errors', { title: '', note: '' });
  useEffect(() => {
    if (!checked.data.title) checked.setError('title', 'Required');
  }, [checked.data.title]);
  useEffect(() => {
    if (!checked.data.note) checked.setError('note', 'Required');
  }, [checked.data.note]);
  return (
    <div>
      <output data-testid="checked-errors">{JSON.stringify(checked.errors)}</output>
      <label>
        Checked title
        <input value={checked.data.title} onChange={(event) => checked.setData('title', event.currentTarget.value)} />
      </label>
      <label>
        Checked note
        <input value={checked.data.note} onChange={(event) => checked.setData('note', event.currentTarget.value)} />
      </label>
      <button type="button" onClick={() => checked.clearErrors('title')}>Clear title error</button>
      <button type="button" onClick={() => checked.clearErrors('note')}>Clear note error</button>
      <button type="button" onClick={() => checked.reset('note')}>Reset checked note</button>
    </div>
  );
}
`,
    'island.island.tsx': `import NestedIslandForm from './_NestedIslandForm.tsx' with { island: 'load' };

export default function FormContractIsland() {
  return <NestedIslandForm />;
}
`,
    '_NestedIslandForm.tsx': `import { useIslandForm } from '@void/react';

export default function NestedIslandForm() {
  const form = useIslandForm({ profile: { name: 'Ada' } });
  return (
    <div>
      <output data-testid="island-values">{JSON.stringify(form.data)}</output>
      <output data-testid="island-dirty">{String(form.hasChanges)}</output>
      <button type="button" onClick={() => form.setData('profile', { name: 'Grace' })}>Edit</button>
      <button type="button" onClick={() => form.reset()}>Reset</button>
    </div>
  );
}
`,
  },
  vue: {
    'errors.vue': `<script setup lang="ts">
import { onMounted, watchEffect } from 'vue';
import { Form, useForm, useRouter } from '@void/vue';
defineProps<{ renderedAt?: string }>();
const router = useRouter();
function postWithoutForm() {
  void router.visit('/form-contract/errors', { method: 'POST', data: { title: '' } }).catch(() => {});
}
const form = useForm('/form-contract/errors', { title: '', note: '' }, { throwOnError: false });
const other = useForm('/form-contract/errors', { title: '', note: '' });
// Vue runs a watchEffect once during the server render, where there is no document.
onMounted(() => {
  watchEffect(() => {
    void form.wasSuccessful;
    document.body.dataset.flagRuns = String(Number(document.body.dataset.flagRuns ?? 0) + 1);
  });
});
</script>

<template>
  <Form :form="form">
    <output data-testid="errors">{{ JSON.stringify(form.errors) }}</output>
    <output data-testid="other-errors">{{ JSON.stringify(other.errors) }}</output>
    <output data-testid="pending">{{ String(form.pending) }}</output>
    <output data-testid="rendered-at">{{ renderedAt }}</output>
    <label>Title<input v-model="form.data.title" /></label>
    <button type="button" @click="form.setError('title', 'Invalid')">Set title error</button>
    <button type="button" @click="form.setError('note', 'Set while saving')">Set note error</button>
    <button type="button" @click="form.reset()">Reset</button>
    <button type="button" @click="router.refresh()">Refresh</button>
    <button type="button" @click="postWithoutForm">Post without form</button>
    <button type="submit">Save</button>
  </Form>
</template>
`,
    'fields.vue': `<script setup lang="ts">
import { onMounted, watchEffect } from 'vue';
import { useForm } from '@void/vue';
const checked = useForm('/form-contract/errors', { title: '', note: '' });
onMounted(() => {
  watchEffect(() => {
    if (!checked.data.title) checked.setError('title', 'Required');
  });
  watchEffect(() => {
    if (!checked.data.note) checked.errors.note = 'Required';
  });
});
</script>

<template>
  <div>
    <output data-testid="checked-errors">{{ JSON.stringify(checked.errors) }}</output>
    <label>Checked title<input v-model="checked.data.title" /></label>
    <label>Checked note<input v-model="checked.data.note" /></label>
    <button type="button" @click="checked.clearErrors('title')">Clear title error</button>
    <button type="button" @click="checked.clearErrors('note')">Clear note error</button>
    <button type="button" @click="checked.reset('note')">Reset checked note</button>
  </div>
</template>
`,
    'island.island.vue': `<script setup lang="ts">
import NestedIslandForm from './_NestedIslandForm.vue' with { island: 'load' };
</script>

<template>
  <NestedIslandForm />
</template>
`,
    '_NestedIslandForm.vue': `<script setup lang="ts">
import { useIslandForm } from '@void/vue';
const form = useIslandForm({ profile: { name: 'Ada' } });
</script>

<template>
  <div>
    <output data-testid="island-values">{{ JSON.stringify(form.data) }}</output>
    <output data-testid="island-dirty">{{ String(form.hasChanges) }}</output>
    <button type="button" @click="form.data.profile.name = 'Grace'">Edit</button>
    <button type="button" @click="form.reset()">Reset</button>
  </div>
</template>
`,
  },
  svelte: {
    'errors.svelte': `<script lang="ts">
  import { Form, useForm, useRouter } from '@void/svelte';
  let { renderedAt }: { renderedAt?: string } = $props();
  const router = useRouter();
  const form = useForm('/form-contract/errors', { title: '', note: '' }, { throwOnError: false });
  const other = useForm('/form-contract/errors', { title: '', note: '' });
  $effect(() => {
    void form.wasSuccessful;
    document.body.dataset.flagRuns = String(Number(document.body.dataset.flagRuns ?? 0) + 1);
  });
</script>

<Form {form}>
  <output data-testid="errors">{JSON.stringify(form.errors)}</output>
  <output data-testid="other-errors">{JSON.stringify(other.errors)}</output>
  <output data-testid="pending">{String(form.pending)}</output>
  <output data-testid="rendered-at">{renderedAt}</output>
  <label>Title<input bind:value={form.data.title} /></label>
  <button type="button" onclick={() => form.setError('title', 'Invalid')}>Set title error</button>
  <button type="button" onclick={() => form.setError('note', 'Set while saving')}>Set note error</button>
  <button type="button" onclick={() => form.reset()}>Reset</button>
  <button type="button" onclick={() => void router.refresh()}>Refresh</button>
  <button type="button" onclick={() => void router.visit('/form-contract/errors', { method: 'POST', data: { title: '' } }).catch(() => {})}>Post without form</button>
  <button type="submit">Save</button>
</Form>
`,
    'fields.svelte': `<script lang="ts">
  import { useForm } from '@void/svelte';
  const checked = useForm('/form-contract/errors', { title: '', note: '' });
  $effect(() => {
    if (!checked.data.title) checked.setError('title', 'Required');
  });
  $effect(() => {
    if (!checked.data.note) checked.errors.note = 'Required';
  });
</script>

<div>
  <output data-testid="checked-errors">{JSON.stringify(checked.errors)}</output>
  <label>Checked title<input bind:value={checked.data.title} /></label>
  <label>Checked note<input bind:value={checked.data.note} /></label>
  <button type="button" onclick={() => checked.clearErrors('title')}>Clear title error</button>
  <button type="button" onclick={() => checked.clearErrors('note')}>Clear note error</button>
  <button type="button" onclick={() => checked.reset('note')}>Reset checked note</button>
</div>
`,
    'island.island.svelte': `<script lang="ts">
  import NestedIslandForm from './_NestedIslandForm.svelte' with { island: 'load' };
</script>

<NestedIslandForm />
`,
    '_NestedIslandForm.svelte': `<script lang="ts">
  import { useIslandForm } from '@void/svelte';
  const form = useIslandForm({ profile: { name: 'Ada' } });
</script>

<div>
  <output data-testid="island-values">{JSON.stringify(form.data)}</output>
  <output data-testid="island-dirty">{String(form.hasChanges)}</output>
  <button type="button" onclick={() => (form.data.profile.name = 'Grace')}>Edit</button>
  <button type="button" onclick={() => form.reset()}>Reset</button>
</div>
`,
  },
  solid: {
    'errors.tsx': `import { createEffect } from 'solid-js';
import { Form, useForm, useRouter } from '@void/solid';

export default function FormContractErrors(props: { renderedAt?: string }) {
  const router = useRouter();
  const form = useForm('/form-contract/errors', { title: '', note: '' }, { throwOnError: false });
  const other = useForm('/form-contract/errors', { title: '', note: '' });
  createEffect(() => {
    void form.wasSuccessful;
    document.body.dataset.flagRuns = String(Number(document.body.dataset.flagRuns ?? 0) + 1);
  });
  return (
    <Form form={form}>
      <output data-testid="errors">{JSON.stringify(form.errors)}</output>
      <output data-testid="other-errors">{JSON.stringify(other.errors)}</output>
      <output data-testid="pending">{String(form.pending)}</output>
      <output data-testid="rendered-at">{props.renderedAt}</output>
      <label>
        Title
        <input value={form.data.title} onInput={(event) => form.setData('title', event.currentTarget.value)} />
      </label>
      <button type="button" onClick={() => form.setError('title', 'Invalid')}>Set title error</button>
      <button type="button" onClick={() => form.setError('note', 'Set while saving')}>Set note error</button>
      <button type="button" onClick={() => form.reset()}>Reset</button>
      <button type="button" onClick={() => void router.refresh()}>Refresh</button>
      <button type="button" onClick={() => void router.visit('/form-contract/errors', { method: 'POST', data: { title: '' } }).catch(() => {})}>Post without form</button>
      <button type="submit">Save</button>
    </Form>
  );
}
`,
    'fields.tsx': `import { createEffect } from 'solid-js';
import { useForm } from '@void/solid';

export default function FormContractFields() {
  const checked = useForm('/form-contract/errors', { title: '', note: '' });
  createEffect(() => {
    if (!checked.data.title) checked.setError('title', 'Required');
  });
  createEffect(() => {
    if (!checked.data.note) checked.setError('note', 'Required');
  });
  return (
    <div>
      <output data-testid="checked-errors">{JSON.stringify(checked.errors)}</output>
      <label>
        Checked title
        <input value={checked.data.title} onInput={(event) => checked.setData('title', event.currentTarget.value)} />
      </label>
      <label>
        Checked note
        <input value={checked.data.note} onInput={(event) => checked.setData('note', event.currentTarget.value)} />
      </label>
      <button type="button" onClick={() => checked.clearErrors('title')}>Clear title error</button>
      <button type="button" onClick={() => checked.clearErrors('note')}>Clear note error</button>
      <button type="button" onClick={() => checked.reset('note')}>Reset checked note</button>
    </div>
  );
}
`,
    'island.island.tsx': `import NestedIslandForm from './_NestedIslandForm.tsx' with { island: 'load' };

export default function FormContractIsland() {
  return <NestedIslandForm />;
}
`,
    '_NestedIslandForm.tsx': `import { useIslandForm } from '@void/solid';

export default function NestedIslandForm() {
  const form = useIslandForm({ profile: { name: 'Ada' } });
  return (
    <div>
      <output data-testid="island-values">{JSON.stringify(form.data)}</output>
      <output data-testid="island-dirty">{String(form.hasChanges)}</output>
      <button type="button" onClick={() => form.setData('profile', { name: 'Grace' })}>Edit</button>
      <button type="button" onClick={() => form.reset()}>Reset</button>
    </div>
  );
}
`,
  },
};

/** Write the `/form-contract/*` pages that {@link registerSharedFormTests} uses. */
export async function writeFormContractFixtures(
  root: string,
  framework: PagesFramework,
): Promise<void> {
  const files = { 'errors.server.ts': ERRORS_SERVER, ...FORM_CONTRACT_PAGES[framework] };
  for (const [file, source] of Object.entries(files)) {
    const path = join(root, 'pages/form-contract', file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source);
    // Two pages with the same form, both submitting to the validation action on /errors.
    if (file.startsWith('errors.') && file !== 'errors.server.ts') {
      await writeFile(join(dirname(path), file.replace('errors.', 'start.')), source);
    }
  }
}
