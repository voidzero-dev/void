import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { VoidRouter } from 'void/pages-client';
import { computed, createSSRApp, defineComponent, h, nextTick, watch, watchEffect } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { useForm as typedUseForm } from '../../src/runtime/use-form.ts';
import { useIslandForm } from '../../src/runtime/use-island-form.ts';

type TestForm = {
  setError(field: string, message: string): void;
  clearErrors(...fields: Array<string>): void;
  readonly errors: Record<string, string>;
  data: Record<string, unknown>;
  hasChanges: boolean;
  pending: boolean;
  wasSuccessful: boolean;
  readonly result: unknown;
  post(options?: { data?: Record<string, unknown> | undefined }): Promise<void>;
  reset: (...args: Array<string | { initial?: boolean }>) => void;
};

// The public overload only accepts generated action URLs; these tests use plain paths.
const useForm = typedUseForm as unknown as (
  url: string,
  defaults: Record<string, unknown>,
  options?: { params?: Record<string, string>; resetOnSuccess?: boolean },
) => TestForm;

async function renderForm(url: string, params: Record<string, string>) {
  const visits: Array<string> = [];
  const router = {
    visit: async (target: string) => {
      visits.push(target);
      return {};
    },
  } as unknown as VoidRouter;
  let form!: ReturnType<typeof useForm>;
  const app = createSSRApp(
    defineComponent({
      setup() {
        form = useForm(url, {}, { params });
        return () => h('form');
      },
    }),
  );
  app.provide('__void_router', router);
  // Rendering stays possible whatever the param holds; only a submit resolves it.
  await renderToString(app);
  return { form, visits };
}

async function mountForm(
  defaults: Record<string, unknown>,
  options?: { resetOnSuccess?: boolean },
  router = { visit: async () => ({}) } as unknown as VoidRouter,
): Promise<TestForm> {
  let form!: TestForm;
  const app = createSSRApp(
    defineComponent({
      setup() {
        form = useForm('/notes?create', defaults, options);
        return () => h('form');
      },
    }),
  );
  app.provide('__void_router', router);
  await renderToString(app);
  return form;
}

describe('useForm reset', () => {
  it('clears only errors whose values changed during reset', async () => {
    const form = await mountForm({ title: 'Saved', note: '' });
    form.data.title = '';
    form.setError('title', 'Required');
    form.setError('note', 'Too short');
    form.reset('title');
    expect(form.data.title).toBe('Saved');
    expect(form.errors).toEqual({ note: 'Too short' });
  });

  it('reset() restores submitted values after success', async () => {
    const form = await mountForm({ title: '', body: '' });
    form.data.title = 'Hello';
    await form.post();
    form.data.title = 'Changed';
    form.reset();
    expect(form.data.title).toBe('Hello');
    expect(form.hasChanges).toBe(false);
  });

  it('reset({ initial: true }) restores mount-time defaults after success', async () => {
    const form = await mountForm({ title: '', body: '' });
    form.data.title = 'Hello';
    await form.post();
    form.reset({ initial: true });
    expect(form.data.title).toBe('');
  });

  it('resetOnSuccess clears create forms after a successful submit', async () => {
    const form = await mountForm({ title: '', body: '' }, { resetOnSuccess: true });
    form.data.title = 'Hello';
    await form.post();
    expect(form.data.title).toBe('');
    expect(form.hasChanges).toBe(false);
  });

  it.each([false, true])(
    'restores nested initial values repeatedly (automatic=%s)',
    async (automatic) => {
      const defaults = { profile: { name: '' }, tags: [] as Array<string> };
      const form = await mountForm(defaults, { resetOnSuccess: automatic });
      for (let index = 0; index < 2; index++) {
        (form.data.profile as { name: string }).name = 'Alice';
        (form.data.tags as Array<string>).push('react');
        await form.post();
        if (!automatic) {
          form.reset({ initial: true });
        }
        expect(form.data).toEqual({ profile: { name: '' }, tags: [] });
        expect(defaults).toEqual({ profile: { name: '' }, tags: [] });
      }
    },
  );

  it('resets with empty options without adding a field', async () => {
    const form = await mountForm({ title: '' });
    form.data.title = 'Hello';
    form.reset({});
    expect(form.data).toEqual({ title: '' });
  });
});

describe('useForm setError', () => {
  it.each(['setError', 'assignment'])('isolates field validators using %s', async (method) => {
    const form = createSSRApp({}).runWithContext(() => useForm('/test', { title: '', body: '' }));
    const stops = ['title', 'body'].map((field) =>
      watchEffect(() => {
        if (!form.data[field]) {
          if (method === 'setError') {
            form.setError(field, 'Required');
          } else {
            form.errors[field] = 'Required';
          }
        }
      }),
    );
    try {
      await nextTick();
      expect({ ...form.errors }).toEqual({ title: 'Required', body: 'Required' });
      form.clearErrors('title');
      form.data.body = 'New body';
      await nextTick();
      expect({ ...form.errors }).toEqual({});
    } finally {
      for (const stop of stops) {
        stop();
      }
    }
  });

  it('clears errors after repeated nested object and array edits', async () => {
    const app = createSSRApp(
      defineComponent({
        setup() {
          const form = useForm('/test', { profile: { name: '' }, tags: [] });
          for (let edit = 0; edit < 3; edit++) {
            form.setError('profile', 'Invalid profile');
            form.setError('tags', 'Invalid tags');
            (form.data.profile as { name: string }).name = 'Name ' + edit;
            expect(form.errors.profile).toBeUndefined();
            expect(form.errors.tags).toBe('Invalid tags');
            (form.data.tags as Array<string>).push('tag');
            expect(form.errors).toEqual({});
          }
          return () => h('form');
        },
      }),
    );
    app.provide('__void_router', { visit: async () => ({}) });
    await renderToString(app);
  });

  it('lets a synchronous watcher consume the same error twice', () => {
    const form = createSSRApp({}).runWithContext(() => useForm('/test', { email: '' }));
    const messages: Array<string> = [];
    const stop = watch(
      () => form.errors.email,
      (message) => {
        if (message) {
          messages.push(message);
          form.clearErrors('email');
        }
      },
      { flush: 'sync' },
    );
    form.setError('email', 'Invalid');
    form.setError('email', 'Invalid');
    stop();
    expect(messages).toEqual(['Invalid', 'Invalid']);
    expect(form.errors).toEqual({});
  });

  it('sets a field error and clears it when data changes', async () => {
    const router = {
      visit: async () => ({}),
    } as unknown as VoidRouter;
    const app = createSSRApp(
      defineComponent({
        async setup() {
          const form = useForm('/test', { email: '', name: '' }, {});
          form.setError('email', 'Invalid email');
          expect(form.errors.email).toBe('Invalid email');
          form.data.email = 'a@example.com';
          await nextTick();
          expect(form.errors.email).toBeUndefined();
          return () => h('form');
        },
      }),
    );
    app.provide('__void_router', router);
    await renderToString(app);
  });

  it('clears only the errors of the fields a change touched', async () => {
    const router = {
      visit: async () => ({}),
    } as unknown as VoidRouter;
    const app = createSSRApp(
      defineComponent({
        setup() {
          const form = useForm(
            '/test',
            { profile: { name: '', email: '' }, contacts: [{ email: '' }, { email: '' }] },
            {},
          );
          form.setError('profile.name', 'Required name');
          form.setError('profile.email', 'Required email');
          form.setError('contacts.0.email', 'First email');
          form.setError('contacts.1.email', 'Second email');
          form.setError('name', 'Unrelated');

          form.data.profile = { name: 'Alex', email: '' };
          expect(form.errors['profile.name']).toBeUndefined();
          expect(form.errors['profile.email']).toBe('Required email');

          form.data.contacts = [{ email: '' }, { email: 'alex@example.com' }];
          expect(form.errors['contacts.0.email']).toBe('First email');
          expect(form.errors['contacts.1.email']).toBeUndefined();

          form.clearErrors('profile');
          expect(form.errors).toEqual({ 'contacts.0.email': 'First email', name: 'Unrelated' });

          form.clearErrors('contacts');
          expect(form.errors).toEqual({ name: 'Unrelated' });
          return () => h('form');
        },
      }),
    );
    app.provide('__void_router', router);
    await renderToString(app);
  });

  it('keeps errors on other fields when one field changes', async () => {
    const router = {
      visit: async () => ({}),
    } as unknown as VoidRouter;
    const app = createSSRApp(
      defineComponent({
        setup() {
          const form = useForm('/test', { email: '', name: '' }, {});
          form.setError('email', 'Invalid email');
          form.setError('name', 'Required');
          form.data.email = 'a@example.com';
          expect(form.errors.name).toBe('Required');
          return () => h('form');
        },
      }),
    );
    app.provide('__void_router', router);
    await renderToString(app);
  });
});

describe('useForm params', () => {
  it('fills in params and keeps the action query', async () => {
    const { form, visits } = await renderForm('/users/:name/follow?action=follow', {
      name: 'a b/c',
    });
    await form.post();
    expect(visits).toEqual(['/users/a%20b%2Fc/follow?action=follow']);
  });

  it.each(['.', '..'])('refuses to submit when a param is %j', async (name) => {
    const { form, visits } = await renderForm('/users/:name/follow', { name });
    await expect(form.post()).rejects.toThrow(TypeError);
    expect(visits).toEqual([]);
    expect(form.pending).toBe(false);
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

beforeEach(() => {
  vi.stubGlobal('window', { location: { pathname: '/', search: '' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mountOverlappingForm(options?: { resetOnSuccess?: boolean }) {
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
  return { form: await mountForm(defaults, options, router), visits, sent };
}

describe('useForm overlapping submits', () => {
  it('stays pending when the router aborts an older submit', async () => {
    const { form, visits } = await mountOverlappingForm();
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
    const { form, visits } = await mountOverlappingForm();
    const first = form.post();
    const second = form.post();

    visits[0].resolve({ errors: { title: 'Stale' } });
    await first;
    expect(form.pending).toBe(true);
    expect(form.errors).toEqual({});

    visits[1].resolve({ errors: { title: 'Invalid' } });
    await second;
    expect(form.pending).toBe(false);
    expect(form.errors).toEqual({ title: 'Invalid' });
  });

  it('ignores an older submit that finishes last', async () => {
    const { form, visits } = await mountOverlappingForm();
    form.data.title = 'Edited';
    const first = form.post();
    const second = form.post();

    visits[1].resolve({ errors: { title: 'Invalid' } });
    await second;
    visits[0].resolve({});
    await first;

    expect(form.wasSuccessful).toBe(false);
    expect(form.errors).toEqual({ title: 'Invalid' });
    expect(form.hasChanges).toBe(true);
  });

  it('rejects an older submit that fails without changing the form', async () => {
    const { form, visits } = await mountOverlappingForm();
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

function stubIslandPage() {
  const responses: Array<Deferred<Response>> = [];
  const reload = vi.fn();
  vi.stubGlobal('window', { location: { href: 'http://localhost/test', reload } });
  vi.stubGlobal('fetch', () => {
    const response = deferred<Response>();
    responses.push(response);
    return response.promise;
  });
  return { responses, reload };
}

describe('useIslandForm overlapping submits', () => {
  it('ignores an older submit that finishes first', async () => {
    const { responses } = stubIslandPage();
    const form = useIslandForm({ title: '' });
    const first = form.post('/island');
    const second = form.post('/island');

    responses[0].resolve(validationResponse({ title: 'Stale' }));
    await first;
    expect(form.pending).toBe(true);
    expect(form.errors).toEqual({});

    responses[1].resolve(validationResponse({ title: 'Invalid' }));
    await second;
    expect(form.pending).toBe(false);
    expect(form.errors).toEqual({ title: 'Invalid' });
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
    expect(form.errors).toEqual({ title: 'Invalid' });
  });
});

describe('useForm edits made during a submit', () => {
  it('keeps a second submission pending when a watcher submits on reset', async () => {
    const { form, visits } = await mountOverlappingForm({ resetOnSuccess: true });
    form.data.title = 'First';
    let second: Promise<void> | undefined;
    const stop = watch(
      () => form.data.title,
      () => {
        second = form.post();
      },
      { flush: 'sync' },
    );
    const first = form.post();
    visits[0].resolve({});
    await first;
    stop();
    expect(visits).toHaveLength(2);
    expect(form.pending).toBe(true);
    visits[1].resolve({ errors: { title: 'Required' } });
    await second;
    expect(form.errors.title).toBe('Required');
    expect(form.pending).toBe(false);
  });

  it('enables inputs before a post-render watcher focuses the first invalid field', async () => {
    const { form, visits } = await mountOverlappingForm();
    const pending: Array<boolean> = [];
    const stop = watch(
      () => form.errors.title,
      () => pending.push(form.pending),
      { flush: 'post' },
    );
    const submit = form.post();
    visits[0].resolve({ errors: { title: 'Invalid' } });
    await submit;
    await nextTick();
    stop();
    expect(pending).toEqual([false]);
  });

  it('sends the form data when data is set to undefined', async () => {
    const { form, visits, sent } = await mountOverlappingForm();
    form.data.title = 'Sent';
    const submit = form.post({ data: undefined });
    visits[0].resolve({});
    await submit;

    expect(sent).toEqual([{ title: 'Sent', profile: { name: '' } }]);
  });

  it('sends and saves the values from when the submit started', async () => {
    const { form, visits, sent } = await mountOverlappingForm();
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
    const { form, visits } = await mountOverlappingForm({ resetOnSuccess: true });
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
    const { form, visits } = await mountOverlappingForm({ resetOnSuccess: true });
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

it('clears the array-level count error after adding an undefined slot', async () => {
  const app = createSSRApp(
    defineComponent({
      setup() {
        const form = useForm('/test', { contacts: [undefined] });
        form.setError('contacts', 'Add a second row');
        (form.data.contacts as Array<unknown>).push(undefined);
        expect((form.data.contacts as Array<unknown>).length).toBe(2);
        expect(form.errors.contacts).toBeUndefined();
        return () => h('form');
      },
    }),
  );
  app.provide('__void_router', {});
  await renderToString(app);
});

it('clears the object-level error after removing an undefined key', async () => {
  const app = createSSRApp(
    defineComponent({
      setup() {
        const form = useForm('/test', { profile: { option: undefined } });
        form.setError('profile', 'Remove the option field');
        delete (form.data.profile as Record<string, unknown>).option;
        expect(Object.hasOwn(form.data.profile as object, 'option')).toBe(false);
        expect(form.errors.profile).toBeUndefined();
        return () => h('form');
      },
    }),
  );
  app.provide('__void_router', {});
  await renderToString(app);
});

describe('useForm action results', () => {
  it('reports the result of a reload: false action', async () => {
    const router = {
      visit: async (_target: string, options: { _onActionResult?: (result: unknown) => void }) => {
        options._onActionResult?.({ remaining: 2 });
        return undefined;
      },
    } as unknown as VoidRouter;
    const form = await mountForm({}, undefined, router);

    await form.post();

    expect(form.result).toEqual({ remaining: 2 });
    expect(form.wasSuccessful).toBe(true);
  });

  it('publishes the result before the success flags flip', async () => {
    const router = {
      visit: async (_target: string, options: { _onActionResult?: (result: unknown) => void }) => {
        options._onActionResult?.({ remaining: 2 });
        return undefined;
      },
    } as unknown as VoidRouter;
    const form = await mountForm({}, undefined, router);
    const seen: Array<unknown> = [];
    watch(
      () => form.wasSuccessful,
      (success) => {
        if (success) {
          seen.push(form.result);
        }
      },
      { flush: 'sync' },
    );

    await form.post();

    expect(seen).toEqual([{ remaining: 2 }]);
  });

  it('leaves the result undefined when the action reloads the page', async () => {
    const form = await mountForm({});

    await form.post();

    expect(form.result).toBeUndefined();
  });
});

describe('useForm errors kept in a variable', () => {
  it('supports watching the errors object directly', async () => {
    const form = createSSRApp({}).runWithContext(() => useForm('/test', { email: '' }));
    const seen: Array<Record<string, string>> = [];
    const stop = watch(form.errors, (errors) => seen.push({ ...errors }));
    try {
      form.setError('email', 'Required');
      await nextTick();
      form.data.email = 'user@example.com';
      await nextTick();
      expect(seen).toEqual([{ email: 'Required' }, {}]);
    } finally {
      stop();
    }
  });

  it('reads and lists the latest errors after an edit or a reply', async () => {
    const { form, visits } = await mountOverlappingForm();
    const errors = form.errors;
    const count = computed(() => Object.keys(errors).length);

    // A validator that assigns, then checks whether anything failed.
    errors.title = 'Required';
    expect(Object.keys(errors)).toEqual(['title']);
    expect('title' in errors).toBe(true);
    expect(errors.title).toBe('Required');
    expect(count.value).toBe(1);

    const submit = form.post();
    visits[0].resolve({ errors: { 'profile.name': 'Too short' } });
    await submit;
    expect({ ...errors }).toEqual({ 'profile.name': 'Too short' });
    expect(count.value).toBe(1);

    delete errors['profile.name'];
    expect(Object.keys(errors)).toEqual([]);
    expect(count.value).toBe(0);
  });
});
