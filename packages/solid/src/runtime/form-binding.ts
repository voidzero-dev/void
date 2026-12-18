import { batch, createComputed, createMemo, createSignal, on, untrack } from 'solid-js';
import type { Accessor } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { isServer } from 'solid-js/web';
import { cloneFormValue, createFormController, formHasChanges } from 'void/pages-client';
import type { FormController, FormSnapshot } from 'void/pages-client';

type FormBinding = {
  controller: FormController;
  data: Record<string, unknown>;
  /** One accessor per snapshot field, so a reader reruns only when its own field changes. */
  state: { readonly [Field in keyof FormSnapshot]: Accessor<FormSnapshot[Field]> };
  hasChanges: Accessor<boolean>;
  setData: (field: string, value: unknown) => void;
};

/**
 * Keep a form's data in a store and render its controller's snapshot. Page-level errors are a
 * signal accessor in the browser and a plain object on the server.
 */
export function useFormController(
  defaults: Record<string, unknown>,
  pageErrors?: Record<string, string> | Accessor<Record<string, string>> | null,
): FormBinding {
  const [data, setDataStore] = createStore(cloneFormValue(defaults));
  const controller = createFormController({
    defaults,
    batch,
    // Untracked: later errors reach the controller through syncPageErrors below. A tracked read
    // would rebuild the form in whichever computation called useForm.
    pageErrors: typeof pageErrors === 'function' ? untrack(pageErrors) : pageErrors,
    data: {
      read: () => data,
      write(values, replace) {
        if (replace) {
          setDataStore(reconcile(values));
          return;
        }
        for (const [field, value] of Object.entries(values)) {
          setDataStore(field, value);
        }
      },
    },
  });
  // One signal per field: a setter skips an unchanged value, so a reader reruns only when its own
  // field changes. Memos would do the same in the browser, but Solid's server build computes a
  // memo once.
  const initial = controller.getSnapshot();
  const [errors, setErrors] = createSignal(initial.errors);
  const [error, setError] = createSignal(initial.error);
  const [pending, setPending] = createSignal(initial.pending);
  const [wasSuccessful, setWasSuccessful] = createSignal(initial.wasSuccessful);
  const [recentlySuccessful, setRecentlySuccessful] = createSignal(initial.recentlySuccessful);
  const [result, setResult] = createSignal(initial.result);
  const [formDefaults, setFormDefaults] = createSignal(initial.defaults);
  controller.subscribe(() => {
    const next = controller.getSnapshot();
    batch(() => {
      setErrors(next.errors);
      setError(() => next.error);
      setPending(next.pending);
      setWasSuccessful(next.wasSuccessful);
      setRecentlySuccessful(next.recentlySuccessful);
      setResult(() => next.result);
      setFormDefaults(next.defaults);
    });
  });
  const state = {
    errors,
    error,
    pending,
    wasSuccessful,
    recentlySuccessful,
    result,
    defaults: formDefaults,
  };
  if (typeof pageErrors === 'function') {
    createComputed(on(pageErrors, (errors) => controller.syncPageErrors(errors), { defer: true }));
  }

  const hasChanges = () => formHasChanges(data, formDefaults());
  return {
    controller,
    data,
    state,
    hasChanges: isServer ? hasChanges : createMemo(hasChanges),
    setData(field, value) {
      // The store merges an object into the one it holds; the controller compares what it kept.
      // Effects wait for the batch, so a validator's error for the new value outlives the edit.
      batch(() => {
        setDataStore(field, value);
        controller.dataChanged();
      });
    },
  };
}
