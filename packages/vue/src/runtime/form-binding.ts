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
    errors: ShallowRef<Record<string, string>>;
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
  controller.subscribe(() => {
    snapshot.value = controller.getSnapshot();
  });
  watch(data, () => controller.dataChanged(), { deep: true, flush: 'sync' });
  if (pageErrors) {
    watch(pageErrors, (errors) => controller.syncPageErrors(errors));
  }
  const currentErrors = computed(() => snapshot.value.errors);
  return {
    controller,
    snapshot,
    shared: {
      data,
      // Keep Vue from wrapping the editable proxy and tracking its reads during assignment.
      errors: shallowRef(editableFormErrors(() => currentErrors.value, controller)),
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
