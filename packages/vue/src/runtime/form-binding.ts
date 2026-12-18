import {
  cloneFormValue,
  createFormController,
  editableFormErrors,
  formHasChanges,
} from 'void/pages-client';
import type { FormController, FormSnapshot, VoidActionError } from 'void/pages-client';
import { computed, reactive, shallowRef, watch } from 'vue';
import type { ComputedRef, ShallowRef } from 'vue';

type FormBinding = {
  controller: FormController;
  snapshot: Readonly<ShallowRef<FormSnapshot>>;
  /** The state `useForm()` and `useIslandForm()` share, to return in a reactive object. */
  shared: {
    data: Record<string, unknown>;
    errors: Record<string, string>;
    error: ComputedRef<VoidActionError | null>;
    pending: ComputedRef<boolean>;
    hasChanges: ComputedRef<boolean>;
    wasSuccessful: ComputedRef<boolean>;
    recentlySuccessful: ComputedRef<boolean>;
    reset: FormController['reset'];
    clearErrors: FormController['clearErrors'];
    clearError: FormController['clearError'];
  };
};

/** Keep a form's data in a reactive object and expose its controller's state as refs. */
export function useFormController(
  defaults: Record<string, unknown>,
  pageErrors?: Readonly<ShallowRef<Record<string, string>>> | null,
): FormBinding {
  const data = reactive(cloneFormValue(defaults));
  const controller = createFormController({
    defaults,
    pageErrors: pageErrors?.value,
    data: { read: () => data, write: (values) => Object.assign(data, values) },
  });
  const snapshot = shallowRef(controller.getSnapshot());
  // Keep a stable reactive object for watch(form.errors). Diff the plain snapshots so
  // a validator writing one error doesn't subscribe to the other fields.
  let previous = snapshot.value.errors;
  const errors = reactive<Record<string, string>>({ ...previous });
  controller.subscribe(() => {
    const next = controller.getSnapshot();
    if (next.errors !== previous) {
      for (const field of Object.keys(previous)) {
        if (!Object.hasOwn(next.errors, field)) {
          delete errors[field];
        }
      }
      Object.assign(errors, next.errors);
      previous = next.errors;
    }
    snapshot.value = next;
  });
  watch(data, () => controller.dataChanged(), { deep: true, flush: 'sync' });
  if (pageErrors) {
    watch(pageErrors, (errors) => controller.syncPageErrors(errors));
  }
  return {
    controller,
    snapshot,
    shared: {
      data,
      // `useForm()` returns this inside `reactive()`, which leaves it unwrapped: Vue asks the
      // proxy for `__v_raw`, which it reads from the reactive `errors` and finds set. Wrapping
      // would read the old message on assignment and subscribe a validator to its own error.
      errors: editableFormErrors(() => errors, controller),
      error: computed(() => snapshot.value.error),
      pending: computed(() => snapshot.value.pending),
      hasChanges: computed(() => formHasChanges(data, snapshot.value.defaults)),
      wasSuccessful: computed(() => snapshot.value.wasSuccessful),
      recentlySuccessful: computed(() => snapshot.value.recentlySuccessful),
      reset: controller.reset,
      clearErrors: controller.clearErrors,
      clearError: controller.clearError,
    },
  };
}
