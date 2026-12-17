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
  readonly snapshot: FormSnapshot;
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

  const errors = $derived(editableFormErrors(snapshot.errors, controller));
  const hasChanges = $derived(formHasChanges(data, snapshot.defaults));
  return {
    controller,
    get data() {
      return data;
    },
    get snapshot() {
      return snapshot;
    },
    get errors() {
      return errors;
    },
    get hasChanges() {
      return hasChanges;
    },
  };
}
