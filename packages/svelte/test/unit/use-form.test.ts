// @vitest-environment happy-dom

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Component } from 'svelte';
import { compile, compileModule } from 'svelte/compiler';
import { transformWithOxc } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import type { VoidRouter } from 'void/pages-client';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';

type TestForm = {
  readonly data: Record<string, unknown>;
  readonly errors: Record<string, string>;
  readonly hasChanges: boolean;
  readonly pending: boolean;
  readonly wasSuccessful: boolean;
  readonly result: unknown;
  setError(field: string, message: string): void;
  clearErrors(...fields: Array<string>): void;
  reset(): void;
  post(options?: { data?: Record<string, unknown> | undefined }): Promise<void>;
};

type TestIslandForm = {
  readonly data: Record<string, unknown>;
  readonly errors: Record<string, string>;
  readonly pending: boolean;
  readonly wasSuccessful: boolean;
  reset(): void;
  post(url: string): Promise<void>;
};

// The unit project has no Svelte plugin and resolves `svelte` to its server entry, so compile
// the rune module and a host component here and point them at Svelte's browser entries.
const TMP = await packageFixturePath(import.meta.dirname, '.tmp-use-form');
const require = createRequire(import.meta.url);
const svelteDir = dirname(require.resolve('svelte/package.json'));
const svelteExports: Record<string, string | { browser?: string; default: string }> =
  require('svelte/package.json').exports;

function svelteBrowserUrl(specifier: string): string {
  const entry = svelteExports['.' + specifier.slice('svelte'.length)];
  const file = typeof entry === 'string' ? entry : (entry.browser ?? entry.default);
  return pathToFileURL(join(svelteDir, file)).href;
}

async function writeCompiled(file: string, code: string): Promise<void> {
  await writeFile(
    join(TMP, file),
    code
      .replaceAll(
        /(from |import )['"](svelte(?:\/[^'"]*)?)['"]/g,
        (_, keyword: string, specifier: string) => `${keyword}'${svelteBrowserUrl(specifier)}'`,
      )
      .replaceAll(/(from ['"]\.\/[^'"]+\.svelte)\.ts(['"])/g, '$1.js$2'),
  );
}

let svelte: typeof import('svelte');
let Host: Component<{
  defaults: Record<string, unknown>;
  options?: { resetOnSuccess?: boolean };
  onform: (form: TestForm) => void;
}>;
let IslandHost: Component<{
  defaults: Record<string, unknown>;
  onform: (form: TestIslandForm) => void;
}>;
const mounted: Array<ReturnType<typeof import('svelte').mount>> = [];

beforeAll(async () => {
  svelte = await import(/* @vite-ignore */ svelteBrowserUrl('svelte'));
  await mkdir(TMP, { recursive: true });
  for (const name of ['form-binding', 'use-form', 'use-island-form']) {
    const source = join(import.meta.dirname, `../../src/runtime/${name}.svelte.ts`);
    const { code } = await transformWithOxc(await readFile(source, 'utf8'), source);
    await writeCompiled(
      `${name}.svelte.js`,
      compileModule(code, { filename: source, generate: 'client' }).js.code,
    );
  }
  const host = `<script>
  import { useForm } from './use-form.svelte.js';
  let { defaults, options, onform } = $props();
  onform(useForm('/notes?create', defaults, options));
</script>`;
  await writeCompiled(
    'Host.js',
    compile(host, { filename: 'Host.svelte', generate: 'client' }).js.code,
  );
  Host = (await import(pathToFileURL(join(TMP, 'Host.js')).href)).default;
  const islandHost = `<script>
  import { useIslandForm } from './use-island-form.svelte.js';
  let { defaults, onform } = $props();
  onform(useIslandForm(defaults));
</script>`;
  await writeCompiled(
    'IslandHost.js',
    compile(islandHost, { filename: 'IslandHost.svelte', generate: 'client' }).js.code,
  );
  IslandHost = (await import(pathToFileURL(join(TMP, 'IslandHost.js')).href)).default;
});

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true });
});

afterEach(() => {
  for (const component of mounted.splice(0)) {
    void svelte.unmount(component);
  }
});

function useIslandForm(defaults: Record<string, unknown>): TestIslandForm {
  let form!: TestIslandForm;
  mounted.push(
    svelte.mount(IslandHost, {
      target: document.createElement('div'),
      props: { defaults, onform: (value) => (form = value) },
    }),
  );
  svelte.flushSync();
  return form;
}

function mountForm(
  defaults: Record<string, unknown>,
  router = { visit: async () => ({}) } as unknown as VoidRouter,
  options?: { resetOnSuccess?: boolean },
): TestForm {
  let form!: TestForm;
  mounted.push(
    svelte.mount(Host, {
      target: document.createElement('div'),
      props: { defaults, options, onform: (value) => (form = value) },
      context: new Map([['__void_router', router]]),
    }),
  );
  svelte.flushSync();
  return form;
}

describe('useForm field errors', () => {
  it('keeps an error written directly in the handler that edits the field', () => {
    const form = mountForm({ email: '', name: '' });

    form.data.email = 'i';
    form.errors.email = 'Client email invalid';
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ email: 'Client email invalid' });

    // The next keystroke writes the same message again.
    form.data.email = 'in';
    form.errors.email = 'Client email invalid';
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ email: 'Client email invalid' });
  });

  it('keeps an error set with setError in the handler that edits the field', () => {
    const form = mountForm({ email: '' });

    form.data.email = 'invalid';
    form.setError('email', 'Client email invalid');
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ email: 'Client email invalid' });
  });

  it('clears only the stale error of an edited field', () => {
    const form = mountForm({ email: '', name: '', profile: { name: '' } });
    form.errors.email = 'Email invalid';
    form.errors.name = 'Name invalid';
    form.errors.profile = 'Profile invalid';
    svelte.flushSync();

    form.data.email = 'alice@example.com';
    (form.data.profile as { name: string }).name = 'Alice';
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ name: 'Name invalid' });
  });

  it('clears only the errors of the fields a change touched', () => {
    const form = mountForm({
      profile: { name: '', email: '' },
      contacts: [{ email: '' }, { email: '' }],
    });
    form.setError('profile.name', 'Required name');
    form.setError('profile.email', 'Required email');
    form.setError('contacts.0.email', 'First email');
    form.setError('contacts.1.email', 'Second email');
    form.setError('name', 'Unrelated');
    svelte.flushSync();

    form.data.profile = { name: 'Alex', email: '' };
    svelte.flushSync();
    expect(form.errors['profile.name']).toBeUndefined();
    expect(form.errors['profile.email']).toBe('Required email');

    form.data.contacts = [{ email: '' }, { email: 'alex@example.com' }];
    svelte.flushSync();
    expect(form.errors['contacts.0.email']).toBe('First email');
    expect(form.errors['contacts.1.email']).toBeUndefined();

    form.clearErrors('profile');
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ 'contacts.0.email': 'First email', name: 'Unrelated' });

    form.clearErrors('contacts');
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ name: 'Unrelated' });
  });

  it('keeps an error set for a field whose name contains a dot', () => {
    const form = mountForm({ 'email.work': '' });

    form.data['email.work'] = 'alice@example.com';
    form.setError('email.work', 'Invalid email');
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({ 'email.work': 'Invalid email' });
  });

  it('clears an error written before the field edit in the same handler', () => {
    const form = mountForm({ email: '' });

    form.errors.email = 'Email invalid';
    form.data.email = 'alice@example.com';
    svelte.flushSync();
    expect({ ...form.errors }).toEqual({});
  });
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function validationResponse(errors: Record<string, string>): Response {
  return new Response(JSON.stringify({ errors }), {
    status: 422,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mountOverlappingForm(options?: { resetOnSuccess?: boolean }) {
  const visits: Array<Deferred<unknown>> = [];
  const sent: Array<unknown> = [];
  const router = {
    visit: (_url: string, visitOptions: { data?: unknown }) => {
      sent.push(visitOptions.data);
      const visit = deferred<unknown>();
      visits.push(visit);
      return visit.promise;
    },
  } as unknown as VoidRouter;
  const defaults = { title: '', profile: { name: '' } };
  return { form: mountForm(defaults, router, options), visits, sent };
}

describe('useForm overlapping submits', () => {
  it('stays pending when the router aborts an older submit', async () => {
    const { form, visits } = mountOverlappingForm();
    const first = form.post();
    const second = form.post();

    visits[0].reject(new DOMException('Navigation aborted', 'AbortError'));
    await first;
    expect(form.pending).toBe(true);

    visits[1].resolve({});
    await second;
    expect(form.pending).toBe(false);
    expect(form.wasSuccessful).toBe(true);
  });

  it('ignores an older submit that finishes first', async () => {
    const { form, visits } = mountOverlappingForm();
    const first = form.post();
    const second = form.post();

    visits[0].resolve({ errors: { title: 'Stale' } });
    await first;
    expect(form.pending).toBe(true);
    expect({ ...form.errors }).toEqual({});

    visits[1].resolve({ errors: { title: 'Invalid' } });
    await second;
    expect(form.pending).toBe(false);
    expect({ ...form.errors }).toEqual({ title: 'Invalid' });
  });

  it('ignores an older submit that finishes last', async () => {
    const { form, visits } = mountOverlappingForm();
    form.data.title = 'Edited';
    const first = form.post();
    const second = form.post();

    visits[1].resolve({ errors: { title: 'Invalid' } });
    await second;
    visits[0].resolve({});
    await first;

    expect(form.wasSuccessful).toBe(false);
    expect({ ...form.errors }).toEqual({ title: 'Invalid' });
    expect(form.hasChanges).toBe(true);
  });

  it('rejects an older submit that fails without changing the form', async () => {
    const { form, visits } = mountOverlappingForm();
    const first = form.post();
    const second = form.post();

    visits[0].reject(new Error('Older failure'));
    await expect(first).rejects.toThrow('Older failure');
    expect(form.pending).toBe(true);

    visits[1].resolve({});
    await second;
    expect(form.pending).toBe(false);
  });
});

const originalLocation = window.location;

function stubIslandPage() {
  const responses: Array<Deferred<Response>> = [];
  const reload = vi.fn();
  Object.defineProperty(window, 'location', {
    value: { href: 'http://localhost/test', reload },
    writable: true,
    configurable: true,
  });
  vi.stubGlobal('fetch', () => {
    const response = deferred<Response>();
    responses.push(response);
    return response.promise;
  });
  return { responses, reload };
}

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', {
    value: originalLocation,
    writable: true,
    configurable: true,
  });
});

describe('useIslandForm overlapping submits', () => {
  it('ignores an older submit that finishes first', async () => {
    const { responses } = stubIslandPage();
    const form = useIslandForm({ title: '' });
    const first = form.post('/island');
    const second = form.post('/island');

    responses[0].resolve(validationResponse({ title: 'Stale' }));
    await first;
    expect(form.pending).toBe(true);
    expect({ ...form.errors }).toEqual({});

    responses[1].resolve(validationResponse({ title: 'Invalid' }));
    await second;
    expect(form.pending).toBe(false);
    expect({ ...form.errors }).toEqual({ title: 'Invalid' });
  });

  it('does not reload for an older submit that finishes last', async () => {
    const { responses, reload } = stubIslandPage();
    const form = useIslandForm({ title: '' });
    const first = form.post('/island');
    const second = form.post('/island');

    responses[1].resolve(validationResponse({ title: 'Invalid' }));
    await second;
    responses[0].resolve(new Response('{}', { status: 200 }));
    await first;

    expect(reload).not.toHaveBeenCalled();
    expect(form.wasSuccessful).toBe(false);
    expect({ ...form.errors }).toEqual({ title: 'Invalid' });
  });
});

describe('useForm edits made during a submit', () => {
  it('sends the form data when data is set to undefined', async () => {
    const { form, visits, sent } = mountOverlappingForm();
    form.data.title = 'Sent';
    const submit = form.post({ data: undefined });
    visits[0].resolve({});
    await submit;

    expect(sent).toEqual([{ title: 'Sent', profile: { name: '' } }]);
  });

  it('sends and saves the values from when the submit started', async () => {
    const { form, visits, sent } = mountOverlappingForm();
    form.data.title = 'Sent';
    (form.data.profile as { name: string }).name = 'Ann';
    const submit = form.post();
    form.data.title = 'Typed while in flight';
    (form.data.profile as { name: string }).name = 'Typed';

    visits[0].resolve({});
    await submit;

    expect(sent).toEqual([{ title: 'Sent', profile: { name: 'Ann' } }]);
    expect(form.data.title).toBe('Typed while in flight');
    expect(form.hasChanges).toBe(true);
    form.reset();
    expect(form.data).toEqual({ title: 'Sent', profile: { name: 'Ann' } });
  });

  it('resetOnSuccess keeps an edit made during the submit', async () => {
    const { form, visits } = mountOverlappingForm({ resetOnSuccess: true });
    form.data.title = 'Sent';
    const submit = form.post();
    form.data.title = 'Typed while in flight';

    visits[0].resolve({});
    await submit;

    expect(form.data.title).toBe('Typed while in flight');
    expect(form.hasChanges).toBe(true);
    form.reset();
    expect(form.data.title).toBe('');
  });

  it('resetOnSuccess clears the form when nothing changed during the submit', async () => {
    const { form, visits } = mountOverlappingForm({ resetOnSuccess: true });
    form.data.title = 'Sent';
    const submit = form.post();

    visits[0].resolve({});
    await submit;

    expect(form.data.title).toBe('');
    expect(form.hasChanges).toBe(false);
  });
});

describe('useIslandForm edits made during a submit', () => {
  it('saves the values from when the submit started', async () => {
    const { responses, reload } = stubIslandPage();
    const form = useIslandForm({ title: '' });
    form.data.title = 'Sent';
    const submit = form.post('/island');
    form.data.title = 'Typed while in flight';

    responses[0].resolve(new Response('{}', { status: 200 }));
    await submit;

    expect(reload).toHaveBeenCalledTimes(1);
    expect(form.data.title).toBe('Typed while in flight');
    form.reset();
    expect(form.data.title).toBe('Sent');
  });
});

it('clears the array-level count error after adding an undefined slot', () => {
  const form = mountForm({ contacts: [undefined] });
  form.setError('contacts', 'Add a second row');
  (form.data.contacts as Array<unknown>).push(undefined);
  svelte.flushSync();
  expect((form.data.contacts as Array<unknown>).length).toBe(2);
  expect(form.errors.contacts).toBeUndefined();
});

it('clears the object-level error after removing an undefined key', () => {
  const form = mountForm({ profile: { option: undefined } });
  form.setError('profile', 'Remove the option field');
  delete (form.data.profile as Record<string, unknown>).option;
  svelte.flushSync();
  expect(Object.hasOwn(form.data.profile as object, 'option')).toBe(false);
  expect(form.errors.profile).toBeUndefined();
});

it('clears stale errors for other edits in the same batch as validation', () => {
  const form = mountForm({ contacts: [{ email: '' }, { email: '' }] });
  form.setError('contacts.0.email', 'First email required');
  const contacts = form.data.contacts as Array<{ email: string }>;
  contacts[0].email = 'first@example.com';
  contacts[1].email = 'invalid';
  form.setError('contacts.1.email', 'Second email invalid');
  svelte.flushSync();

  expect({ ...form.errors }).toEqual({ 'contacts.1.email': 'Second email invalid' });
});

it('preserves a separate literal dotted error when editing or clearing its prefix', () => {
  const form = mountForm({ email: '', 'email.work': '' });
  form.setError('email', 'Personal email is required');
  form.setError('email.work', 'Work email is required');
  form.data.email = 'new@example.com';
  svelte.flushSync();
  expect({ ...form.errors }).toEqual({ 'email.work': 'Work email is required' });

  form.setError('email', 'Invalid email');
  form.clearErrors('email');
  expect({ ...form.errors }).toEqual({ 'email.work': 'Work email is required' });
});

describe('useForm action results', () => {
  it('reports the result of a reload: false action', async () => {
    const router = {
      visit: async (_target: string, options: { _onActionResult?: (result: unknown) => void }) => {
        options._onActionResult?.({ remaining: 2 });
        return undefined;
      },
    } as unknown as VoidRouter;
    const form = mountForm({}, router);

    await form.post();

    expect(form.result).toEqual({ remaining: 2 });
    expect(form.wasSuccessful).toBe(true);
  });

  it('leaves the result undefined when the action reloads the page', async () => {
    const form = mountForm({});

    await form.post();

    expect(form.result).toBeUndefined();
  });
});

describe('useForm errors kept in a variable', () => {
  it('reads and lists the latest errors after an edit or a reply', async () => {
    const { form, visits } = mountOverlappingForm();
    const errors = form.errors;

    // A validator that assigns, then checks whether anything failed.
    errors.title = 'Required';
    expect(Object.keys(errors)).toEqual(['title']);
    expect('title' in errors).toBe(true);
    expect(errors.title).toBe('Required');

    const submit = form.post();
    visits[0].resolve({ errors: { 'profile.name': 'Too short' } });
    await submit;
    expect({ ...errors }).toEqual({ 'profile.name': 'Too short' });

    delete errors['profile.name'];
    expect(Object.keys(errors)).toEqual([]);
  });
});
