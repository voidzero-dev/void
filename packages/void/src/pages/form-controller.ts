import { isAbortError, isCallSiteActionError } from './action-result.ts';
import type { ActionResult, VoidActionError } from './action-result.ts';
import { getValidationErrors } from './adapter-helpers.ts';
import { changedFormErrorKeys, formErrorKeysWithin, omitFormErrors } from './form-presentation.ts';
import { cloneFormValue, parseFormResetArgs } from './form-reset.ts';
import type { FormResetOptions } from './form-reset.ts';
import { isEqualFormValue } from './form-value-equality.ts';
import { submitIslandAction } from './island-action.ts';

type FormValues = Record<string, unknown>;
type FormErrorMessages = Record<string, string>;

/** How a submission ended. A success carries `result` only when the action published one. */
export type FormReply =
  | { kind: 'success'; result?: unknown }
  | { kind: 'redirect'; url: string }
  | { kind: 'validation'; errors: FormErrorMessages }
  | { kind: 'error'; error: VoidActionError };

/** The form state adapters render. A new object replaces it on every change. */
export type FormSnapshot = Readonly<{
  errors: Readonly<FormErrorMessages>;
  error: VoidActionError | null;
  pending: boolean;
  wasSuccessful: boolean;
  recentlySuccessful: boolean;
  result: unknown;
  /** The values `reset()` restores and `hasChanges` compares against. */
  defaults: Readonly<FormValues>;
}>;

/** The form data, which stays in the adapter's own reactive state. */
export type FormDataAccess = {
  read(): FormValues;
  /** Write every field when `replace` is set, otherwise only the fields in `values`. */
  write(values: FormValues, replace: boolean): void;
};

export type FormSubmission = {
  /** The data to send, when the adapter took it earlier than the submission starts. */
  data?: FormValues | undefined;
  /** React replaces this object on every edit, even when a user re-enters the same text. */
  dataAtDispatch?: FormValues | undefined;
  resetOnSuccess?: boolean | undefined;
  /**
   * Runs once the latest submission's reply is applied, while it still counts as pending.
   * Form helpers called meanwhile act on that reply's state.
   */
  settled?: ((reply: FormReply) => void | Promise<void>) | undefined;
  /**
   * Set by React, which shows the outcome when its transition commits, possibly long after
   * the reply. `recentlySuccessful` then starts counting down at `successShown()`.
   */
  showsSuccessOnCommit?: boolean | undefined;
};

export type FormController = {
  getSnapshot(this: void): FormSnapshot;
  subscribe(this: void, listener: () => void): () => void;
  /** Report an edit to the data, which clears the errors of the fields that changed. */
  dataChanged(this: void): void;
  /** Apply validation errors from a new page response, even if its messages repeat. */
  syncPageErrors(this: void, errors: Readonly<FormErrorMessages>): void;
  /** Send the data. A newer submission owns the state, even when an older one completes. */
  submit(
    this: void,
    send: (data: FormValues) => Promise<FormReply>,
    submission?: FormSubmission,
  ): Promise<void>;
  reset(this: void, ...args: ReadonlyArray<string | FormResetOptions>): void;
  /** Set one field's message, or remove exactly that key with `undefined`. */
  setError(this: void, field: string, message: string | undefined): void;
  clearErrors(this: void, ...fields: ReadonlyArray<string>): void;
  clearError(this: void): void;
  /** Start the time `recentlySuccessful` stays true, for a submission with `showsSuccessOnCommit`. */
  successShown(this: void): void;
};

const NO_ERRORS: Readonly<FormErrorMessages> = Object.freeze({});
const RECENT_SUCCESS_MS = 2000;

/**
 * The state behind `useForm()` and `useIslandForm()` in every adapter, independent of any
 * framework. Each adapter keeps the data in its own reactive state and renders the snapshot.
 */
export function createFormController(init: {
  defaults: FormValues;
  data: FormDataAccess;
  pageErrors?: Readonly<FormErrorMessages> | null | undefined;
  /**
   * Run a write to the data together with clearing the errors it made stale. Solid passes its
   * `batch`: its effects would otherwise run inside the write, before the clearing, which
   * would then drop an error a validator set for the new data.
   */
  batch?: ((write: () => void) => void) | undefined;
}): FormController {
  const batch = init.batch ?? ((write: () => void) => write());
  const initialDefaults = cloneFormValue(init.defaults);
  let pageErrors = init.pageErrors ?? NO_ERRORS;
  let showingPageErrors = Object.keys(pageErrors).length > 0;
  let snapshot: FormSnapshot = {
    errors: pageErrors,
    error: null,
    pending: false,
    wasSuccessful: false,
    recentlySuccessful: false,
    result: undefined,
    defaults: initialDefaults,
  };
  const listeners = new Set<() => void>();
  // The data as of the last edit, to tell which fields the next edit changed.
  // Reading the reactive store here would subscribe a Solid memo that creates the form.
  let observed = cloneFormValue(initialDefaults);
  let writing = false;
  let latestRequest = 0;
  let successTimer: ReturnType<typeof setTimeout> | undefined;

  function update(changes: Partial<FormSnapshot>) {
    snapshot = { ...snapshot, ...changes };
    for (const listener of listeners) {
      listener();
    }
  }

  function dataChanged() {
    if (writing) {
      return;
    }
    const current = cloneFormValue(init.data.read());
    const changed = changedFormErrorKeys(snapshot.errors, observed, current);
    observed = current;
    if (changed.length > 0) {
      update({ errors: omitFormErrors(snapshot.errors, changed) });
    }
  }

  function writeData(values: FormValues, replace: boolean) {
    // An adapter may still have a pending edit when reset runs. Compare with the
    // values immediately before the reset, even when it restores the last observed value.
    if (Object.keys(snapshot.errors).length) {
      observed = cloneFormValue(init.data.read());
    }
    batch(() => {
      writing = true;
      try {
        init.data.write(values, replace);
      } finally {
        writing = false;
      }
      dataChanged();
    });
  }

  async function submit(
    send: (data: FormValues) => Promise<FormReply>,
    {
      data = cloneFormValue(init.data.read()),
      dataAtDispatch,
      resetOnSuccess,
      settled,
      showsSuccessOnCommit,
    }: FormSubmission = {},
  ) {
    const request = ++latestRequest;
    // A submit takes ownership of this form. Dropping the native POST errors when
    // its page commits must not clear a newer validation result or onError edit.
    showingPageErrors = false;
    clearTimeout(successTimer);
    update({
      errors: NO_ERRORS,
      error: null,
      pending: true,
      wasSuccessful: false,
      recentlySuccessful: false,
      result: undefined,
    });

    let reply: FormReply;
    try {
      reply = await send(data);
    } catch (error) {
      if (request === latestRequest) {
        update({ pending: false });
      }
      if (isAbortError(error)) {
        return;
      }
      throw error;
    }
    if (request !== latestRequest) {
      return;
    }

    if (reply.kind === 'success') {
      update({
        wasSuccessful: true,
        result: reply.result,
        defaults: cloneFormValue(resetOnSuccess ? initialDefaults : data),
      });
    } else if (reply.kind === 'validation') {
      // Take in edits not reported yet, so they cannot clear the errors of this reply.
      dataChanged();
      // The reply replaces every error, including those set while it was in flight: they
      // described data the server has now judged.
      update({ errors: reply.errors });
    } else if (reply.kind === 'error') {
      update({ error: reply.error });
    }

    try {
      // Without a callback, finish before watchers run for the new validation errors.
      if (settled) {
        await settled(reply);
      }
    } finally {
      if (request === latestRequest) {
        const reset = resetOnSuccess && (!dataAtDispatch || dataAtDispatch === init.data.read());
        finish(request, reply, data, reset, showsSuccessOnCommit);
      }
    }
  }

  function finish(
    request: number,
    reply: FormReply,
    data: FormValues,
    resetOnSuccess: boolean | undefined,
    showsSuccessOnCommit: boolean | undefined,
  ) {
    if (reply.kind !== 'success') {
      update({ pending: false });
      return;
    }
    // An edit made during the submission stays; otherwise a create form starts over.
    if (resetOnSuccess && isEqualFormValue(init.data.read(), data)) {
      writeData(cloneFormValue(initialDefaults), true);
      // Resetting reactive data can synchronously submit the next item.
      if (request !== latestRequest) {
        return;
      }
    }
    update({ pending: false, recentlySuccessful: true });
    if (request === latestRequest && !showsSuccessOnCommit) {
      successShown();
    }
  }

  function successShown() {
    clearTimeout(successTimer);
    successTimer = setTimeout(() => update({ recentlySuccessful: false }), RECENT_SUCCESS_MS);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dataChanged,
    syncPageErrors(errors) {
      // A new response can repeat a message that an edit cleared. Adapters may also
      // supply a fresh empty object on every render, which must preserve client errors.
      if (errors === pageErrors) {
        return;
      }
      pageErrors = errors;
      const hasErrors = Object.keys(errors).length > 0;
      if (!hasErrors && !showingPageErrors) {
        return;
      }
      showingPageErrors = hasErrors;
      update({ errors });
    },
    submit,
    reset(...args) {
      const { initial, fields } = parseFormResetArgs(args);
      const source = initial ? initialDefaults : snapshot.defaults;
      if (fields.length === 0) {
        writeData(cloneFormValue(source), true);
        return;
      }
      const values: FormValues = {};
      for (const field of fields) {
        values[field] = cloneFormValue(source[field]);
      }
      writeData(values, false);
    },
    setError(field, message) {
      const errors = omitFormErrors(snapshot.errors, [field]);
      update({ errors: message === undefined ? errors : { ...errors, [field]: message } });
    },
    clearErrors(...fields) {
      update({
        errors:
          fields.length === 0
            ? NO_ERRORS
            : omitFormErrors(
                snapshot.errors,
                formErrorKeysWithin(snapshot.errors, fields, init.data.read()),
              ),
      });
    },
    clearError() {
      update({ error: null });
    },
    successShown,
  };
}

/** Whether the data differs from the defaults in any default field. */
export function formHasChanges(
  data: Readonly<FormValues>,
  defaults: Readonly<FormValues>,
): boolean {
  return Object.keys(defaults).some((key) => !isEqualFormValue(data[key], defaults[key]));
}

/** The reply of a page action submitted through the router. */
export function formReplyFromAction(reply: ActionResult<unknown, unknown>): FormReply {
  if (reply.ok) {
    return 'result' in reply ? { kind: 'success', result: reply.result } : { kind: 'success' };
  }
  const errors = isCallSiteActionError(reply.error) ? getValidationErrors(reply.error.body) : null;
  return errors ? { kind: 'validation', errors } : { kind: 'error', error: reply.error };
}

/**
 * The errors object of forms whose apps edit `errors` in place (Vue, Svelte). Reads and
 * enumeration follow `readErrors()`, so a reference an app keeps stays current after an edit
 * or a reply; assigning or deleting a key goes through the controller.
 */
export function editableFormErrors(
  readErrors: () => Readonly<FormErrorMessages>,
  controller: Pick<FormController, 'setError'>,
): FormErrorMessages {
  // oxlint-disable-next-line quality/no-known-value-widening -- The proxy exposes the dynamic field keys of the current errors.
  return new Proxy<FormErrorMessages>(
    {},
    {
      get: (_target, field) => (typeof field === 'string' ? readErrors()[field] : undefined),
      has: (_target, field) => Reflect.has(readErrors(), field),
      ownKeys: () => Reflect.ownKeys(readErrors()),
      getOwnPropertyDescriptor(_target, field) {
        const descriptor = Reflect.getOwnPropertyDescriptor(readErrors(), field);
        // The empty target holds none of these keys, so each must be reported configurable.
        return descriptor && { ...descriptor, configurable: true };
      },
      set(_target, field, message: string | undefined) {
        if (typeof field === 'string') {
          controller.setError(field, message);
        }
        return true;
      },
      deleteProperty(_target, field) {
        if (typeof field === 'string') {
          controller.setError(field, undefined);
        }
        return true;
      },
    },
  );
}

/** Submit an island form with fetch, then follow its redirect or reload the page on success. */
export function submitIslandForm(
  controller: FormController,
  url: string,
  method: string,
): Promise<void> {
  return controller.submit((data) => submitIslandAction(url, method, data), {
    settled(reply) {
      if (reply.kind === 'redirect') {
        window.location.href = reply.url;
      } else if (reply.kind === 'success') {
        window.location.reload();
      }
    },
  });
}
