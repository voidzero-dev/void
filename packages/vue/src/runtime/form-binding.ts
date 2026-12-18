import {
  cloneFormValue,
  createFormController,
  editableFormErrors,
  formHasChanges,
} from 'void/pages-client';
import type { FormController, FormSnapshot, VoidActionError } from 'void/pages-client';
import { computed, reactive, shallowRef, toRaw, watch } from 'vue';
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
  // Keep a stable reactive object for watch(form.errors). Read its keys without
  // subscribing a validator that writes an error to unrelated fields.
  const errors = reactive<Record<string, string>>({ ...snapshot.value.errors });
  controller.subscribe(() => {
    const next = controller.getSnapshot();
    const previous = toRaw(errors);
    // A synchronous watcher may clear or replace errors during any reactive write.
    // In that case the nested notification has already applied the newer snapshot.
    for (const field of new Set([...Object.keys(previous), ...Object.keys(next.errors)])) {
      if (Object.hasOwn(next.errors, field)) {
        errors[field] = next.errors[field];
      } else {
        delete errors[field];
      }
      if (controller.getSnapshot() !== next) {
        return;
      }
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
