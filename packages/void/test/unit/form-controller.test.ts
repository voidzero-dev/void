import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { VoidActionError } from '../../src/pages/action-result.ts';
import {
  createFormController,
  editableFormErrors,
  formHasChanges,
  formReplyFromAction,
} from '../../src/pages/form-controller.ts';
import type { FormReply } from '../../src/pages/form-controller.ts';

afterEach(() => {
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A controller over plain data, written the way the React and Solid bindings write theirs. */
function createForm(
  defaults: Record<string, unknown> = { title: '', profile: { name: '' } },
  pageErrors?: Record<string, string>,
) {
  let data = structuredClone(defaults);
  const controller = createFormController({
    defaults,
    pageErrors,
    data: {
      read: () => data,
      write(values, replace) {
        data = replace ? values : { ...data, ...values };
      },
    },
  });
  return {
    controller,
    get data() {
      return data;
    },
    setData(field: string, value: unknown) {
      data = { ...data, [field]: value };
      controller.dataChanged();
    },
    get state() {
      return controller.getSnapshot();
    },
  };
}

const conflict = new VoidActionError({
  body: 'Conflict',
  status: 409,
  statusText: 'Conflict',
  url: '/notes',
});

describe('createFormController', () => {
  it('starts with page-level errors and clears one when its field changes', () => {
    const form = createForm(undefined, { title: 'Required', 'profile.name': 'Too short' });
    expect(form.state.errors).toEqual({ title: 'Required', 'profile.name': 'Too short' });
    form.setData('title', 'Draft');
    expect(form.state.errors).toEqual({ 'profile.name': 'Too short' });
  });

  it('preserves edits when rendering the same page response again', () => {
    const form = createForm(undefined, {});
    form.controller.setError('title', 'Client error');
    form.controller.syncPageErrors({});
    expect(form.state.errors).toEqual({ title: 'Client error' });
    const errors = { 'profile.name': 'Required' };
    form.controller.syncPageErrors(errors);
    expect(form.state.errors).toEqual(errors);
    form.controller.clearErrors();
    form.controller.syncPageErrors(errors);
    expect(form.state.errors).toEqual({});
  });

  it('replaces errors set during a submission with the validation errors it answers with', async () => {
    const form = createForm();
    const reply = deferred<FormReply>();
    const submitted = form.controller.submit(() => reply.promise);
    expect(form.state.pending).toBe(true);
    form.controller.setError('profile.name', 'Set while saving');
    reply.resolve({ kind: 'validation', errors: { title: 'Taken' } });
    await submitted;
    expect(form.state).toMatchObject({ pending: false, errors: { title: 'Taken' } });
  });

  it('keeps the validation errors of a field edited while the submission was in flight', async () => {
    const form = createForm();
    const reply = deferred<FormReply>();
    const submitted = form.controller.submit(() => reply.promise);
    form.setData('title', 'Edited');
    reply.resolve({ kind: 'validation', errors: { title: 'Taken' } });
    await submitted;
    expect(form.state.errors).toEqual({ title: 'Taken' });
    form.setData('title', 'Edited again');
    expect(form.state.errors).toEqual({});
  });

  it('lets the latest submission own the state in either completion order', async () => {
    const form = createForm();
    const first = deferred<FormReply>();
    const second = deferred<FormReply>();
    const firstSubmit = form.controller.submit(() => first.promise);
    const secondSubmit = form.controller.submit(() => second.promise);
    first.resolve({ kind: 'validation', errors: { title: 'Stale' } });
    await firstSubmit;
    expect(form.state).toMatchObject({ pending: true, errors: {} });
    second.resolve({ kind: 'error', error: conflict });
    await secondSubmit;
    expect(form.state).toMatchObject({ pending: false, errors: {}, error: conflict });
  });

  it('rejects a failed older submission without changing the newer one', async () => {
    const form = createForm();
    const first = deferred<FormReply>();
    const second = deferred<FormReply>();
    const firstSubmit = form.controller.submit(() => first.promise);
    const secondSubmit = form.controller.submit(() => second.promise);
    first.reject(new Error('Network down'));
    await expect(firstSubmit).rejects.toThrow('Network down');
    expect(form.state.pending).toBe(true);
    second.resolve({ kind: 'success' });
    await secondSubmit;
    expect(form.state.pending).toBe(false);
  });

  it('returns to idle after an aborted submission without reviving the previous outcome', async () => {
    const form = createForm();
    await form.controller.submit(async () => ({ kind: 'validation', errors: { title: 'Bad' } }));
    await form.controller.submit(async () => {
      throw new DOMException('Navigation aborted', 'AbortError');
    });
    expect(form.state).toMatchObject({ pending: false, errors: {}, wasSuccessful: false });
  });

  it('saves the submitted values as defaults and keeps an edit made during the submission', async () => {
    const form = createForm();
    form.setData('title', 'Saved');
    const reply = deferred<FormReply>();
    const submitted = form.controller.submit(() => reply.promise);
    form.setData('title', 'Typed while saving');
    reply.resolve({ kind: 'success', result: { id: 1 } });
    await submitted;
    expect(form.state).toMatchObject({ wasSuccessful: true, result: { id: 1 } });
    expect(formHasChanges(form.data, form.state.defaults)).toBe(true);
    form.controller.reset();
    expect(form.data.title).toBe('Saved');
    form.controller.reset({ initial: true }, 'title');
    expect(form.data.title).toBe('');
  });

  it('resets nested defaults after the data was edited in place', () => {
    let data: Record<string, unknown> = { profile: { name: 'Ada' } };
    const controller = createFormController({
      defaults: data,
      data: {
        read: () => data,
        write(values) {
          data = values;
        },
      },
    });
    (data.profile as { name: string }).name = 'Grace';
    expect(formHasChanges(data, controller.getSnapshot().defaults)).toBe(true);
    controller.reset();
    expect(data).toEqual({ profile: { name: 'Ada' } });
  });

  it('starts a create form over after success unless it was edited meanwhile', async () => {
    const form = createForm({ title: '' });
    form.setData('title', 'First');
    await form.controller.submit(async () => ({ kind: 'success' }), { resetOnSuccess: true });
    expect(form.data.title).toBe('');

    form.setData('title', 'Second');
    const reply = deferred<FormReply>();
    const submitted = form.controller.submit(() => reply.promise, { resetOnSuccess: true });
    form.setData('title', 'Third');
    reply.resolve({ kind: 'success' });
    await submitted;
    expect(form.data.title).toBe('Third');
    expect(form.state.defaults).toEqual({ title: '' });
  });

  it('applies helpers called while settling to that reply and stays pending until it ends', async () => {
    const form = createForm();
    const work = deferred<void>();
    const submitted = form.controller.submit(async () => ({ kind: 'success' }), {
      async settled() {
        await work.promise;
        form.controller.setError('title', 'Check the saved value');
      },
    });
    await vi.waitFor(() => expect(form.state.wasSuccessful).toBe(true));
    expect(form.state.pending).toBe(true);
    work.resolve();
    await submitted;
    expect(form.state).toMatchObject({
      pending: false,
      errors: { title: 'Check the saved value' },
    });
  });

  it('reports recent success for two seconds', async () => {
    vi.useFakeTimers();
    const form = createForm();
    await form.controller.submit(async () => ({ kind: 'success' }));
    expect(form.state.recentlySuccessful).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(form.state).toMatchObject({ wasSuccessful: true, recentlySuccessful: false });
  });

  it('clears an error and the errors nested below it', () => {
    const form = createForm(undefined, { 'profile.name': 'Required', title: 'Required' });
    form.controller.clearErrors('profile');
    expect(form.state.errors).toEqual({ title: 'Required' });
    form.controller.clearErrors();
    expect(form.state.errors).toEqual({});
  });

  it('notifies subscribers with a new snapshot on every change', () => {
    const form = createForm();
    const listener = vi.fn();
    const unsubscribe = form.controller.subscribe(listener);
    const before = form.state;
    form.controller.clearError();
    expect(listener).toHaveBeenCalledOnce();
    expect(form.state).not.toBe(before);
    unsubscribe();
    form.controller.clearError();
    expect(listener).toHaveBeenCalledOnce();
  });
});

describe('editableFormErrors', () => {
  it('routes assignments and deletions through the controller, and reads the latest errors', () => {
    const form = createForm(undefined, { title: 'Required', 'title.extra': 'Kept' });
    const errors = editableFormErrors(() => form.state.errors, form.controller);
    errors['profile.name'] = 'Too short';
    delete errors.title;
    // A reference kept across edits reads and enumerates the errors as they are now.
    expect(Object.keys(errors)).toEqual(['title.extra', 'profile.name']);
    expect('title' in errors).toBe(false);
    expect(errors['profile.name']).toBe('Too short');
    expect(form.state.errors).toEqual({ 'title.extra': 'Kept', 'profile.name': 'Too short' });
    expect(JSON.stringify(errors)).toBe(JSON.stringify(form.state.errors));
  });
});

describe('formReplyFromAction', () => {
  it('tells validation errors from other action errors and keeps a published result', () => {
    const validation = new VoidActionError({
      body: { errors: { title: 'Required' } },
      status: 422,
      statusText: 'Unprocessable Content',
      url: '/notes',
    });
    expect(formReplyFromAction({ ok: false, error: validation })).toEqual({
      kind: 'validation',
      errors: { title: 'Required' },
    });
    expect(formReplyFromAction({ ok: false, error: conflict })).toEqual({
      kind: 'error',
      error: conflict,
    });
    expect(formReplyFromAction({ ok: true, pageData: undefined })).toStrictEqual({
      kind: 'success',
    });
    expect(formReplyFromAction({ ok: true, pageData: undefined, result: undefined })).toStrictEqual(
      {
        kind: 'success',
        result: undefined,
      },
    );
  });
});
