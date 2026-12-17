import { createComputed, createMemo, createSignal, on } from 'solid-js';
import type { Accessor } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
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
    pageErrors: typeof pageErrors === 'function' ? pageErrors() : pageErrors,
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
  const [snapshot, setSnapshot] = createSignal(controller.getSnapshot());
  controller.subscribe(() => setSnapshot(controller.getSnapshot()));
  const field = <Field extends keyof FormSnapshot>(name: Field) =>
    createMemo(() => snapshot()[name]);
  const state = {
    errors: field('errors'),
    error: field('error'),
    pending: field('pending'),
    wasSuccessful: field('wasSuccessful'),
    recentlySuccessful: field('recentlySuccessful'),
    result: field('result'),
    defaults: field('defaults'),
  };
  if (typeof pageErrors === 'function') {
    createComputed(on(pageErrors, (errors) => controller.syncPageErrors(errors), { defer: true }));
  }

  return {
    controller,
    data,
    state,
    hasChanges: createMemo(() => formHasChanges(data, state.defaults())),
    setData(field, value) {
      // The store merges an object into the one it holds; the controller compares what it kept.
      setDataStore(field, value);
      controller.dataChanged();
    },
  };
}
