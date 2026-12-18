import { untrack } from 'svelte';
import {
  cloneFormValue,
  createFormController,
  editableFormErrors,
  formHasChanges,
} from 'void/pages-client';
import type { FormController, FormSnapshot } from 'void/pages-client';

type FormBinding = {
  readonly controller: FormController;
  readonly data: Record<string, unknown>;
  /** The snapshot fields the hooks return, each tracked on its own. */
  readonly state: Pick<
    FormSnapshot,
    'error' | 'pending' | 'wasSuccessful' | 'recentlySuccessful' | 'result'
  >;
  /** `snapshot.errors`, which apps can also assign and delete keys of. */
  readonly errors: Record<string, string>;
  readonly hasChanges: boolean;
};

/** Keep a form's data in `$state` and render its controller's snapshot. */
export function useFormController(
  defaults: Record<string, unknown>,
  pageErrors?: { readonly value: Record<string, string> },
): FormBinding {
  let data = $state(cloneFormValue(defaults));
  const controller = createFormController({
    defaults,
    pageErrors: pageErrors?.value,
    data: {
      read: () => data,
      write(values, replace) {
        if (replace) {
          data = values;
        } else {
          Object.assign(data, values);
        }
      },
    },
  });
  let snapshot = $state.raw(controller.getSnapshot());
  controller.subscribe(() => {
    snapshot = controller.getSnapshot();
  });

  $effect(() => {
    // Read every nested value, so an edit anywhere in the data reruns this.
    cloneFormValue(data);
    untrack(() => controller.dataChanged());
  });
  if (pageErrors) {
    $effect.pre(() => {
      const errors = pageErrors.value;
      untrack(() => controller.syncPageErrors(errors));
    });
  }

  // One derived value per field, so a reader reruns only when its own field changes.
  const currentErrors = $derived(snapshot.errors);
  const error = $derived(snapshot.error);
  const pending = $derived(snapshot.pending);
  const wasSuccessful = $derived(snapshot.wasSuccessful);
  const recentlySuccessful = $derived(snapshot.recentlySuccessful);
  const result = $derived(snapshot.result);
  const currentDefaults = $derived(snapshot.defaults);
  // A handler can edit a field and set its new error before the data effect runs.
  // Keep the read of the other fields out of the validator's dependencies.
  const setError: FormController['setError'] = (field, message) => {
    untrack(() => controller.dataChanged());
    controller.setError(field, message);
  };
  const errors = editableFormErrors(() => currentErrors, { setError });
  const hasChanges = $derived(formHasChanges(data, currentDefaults));
  return {
    controller: { ...controller, setError },
    get data() {
      return data;
    },
    state: {
      get error() {
        return error;
      },
      get pending() {
        return pending;
      },
      get wasSuccessful() {
        return wasSuccessful;
      },
      get recentlySuccessful() {
        return recentlySuccessful;
      },
      get result() {
        return result;
      },
    },
    get errors() {
      return errors;
    },
    get hasChanges() {
      return hasChanges;
    },
  };
}
