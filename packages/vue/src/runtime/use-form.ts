import {
  changedFormErrorKeys,
  cloneFormValue,
  formErrorKeysWithin,
  getValidationErrors,
  interpolateRouteParams,
  isAbortError,
  isCallSiteActionError,
  isEqualFormValue,
  parseFormResetArgs,
  submitAction,
  withoutUnsetOptions,
} from 'void/pages-client';
import type {
  FormResetOptions,
  FormState,
  FormSubmitOptions,
  VoidRouter,
  VoidActionError,
} from 'void/pages-client';
import type {
  ActionFormOptions,
  ActionUrl,
  ResolveActionBody,
  ResolveActionResult,
} from 'void/routes';
import { computed, reactive, ref, shallowRef, inject, watch } from 'vue';

type FormReturn<TData, TResult = undefined> = FormState<TData, 'in-place', TResult> &
  Readonly<{
    post(opts?: FormSubmitOptions): Promise<void>;
    put(opts?: FormSubmitOptions): Promise<void>;
    patch(opts?: FormSubmitOptions): Promise<void>;
    delete(opts?: FormSubmitOptions): Promise<void>;
  }>;

export function useForm<U extends ActionUrl & string>(
  url: U,
  defaults: ResolveActionBody<U>,
  options?: ActionFormOptions<U>,
): FormReturn<ResolveActionBody<U>, ResolveActionResult<U>>;

export function useForm(
  url: string,
  defaults: Record<string, unknown>,
  options?: { params?: Record<string, string>; resetOnSuccess?: boolean; throwOnError?: boolean },
): FormReturn<Record<string, unknown>, unknown> {
  const initialDefaults = cloneFormValue(defaults);
  const router = inject<VoidRouter | null>('__void_router', null);
  const data = reactive<Record<string, unknown>>(cloneFormValue(initialDefaults));
  const errors = reactive<Record<string, string>>({});
  const error = ref<VoidActionError | null>(null);
  const pending = ref(false);
  const wasSuccessful = ref(false);
  const recentlySuccessful = ref(false);
  const result = shallowRef<unknown>(undefined);

  const defaults_ = shallowRef(initialDefaults);
  let successTimeout: ReturnType<typeof setTimeout> | null = null;
  let latestRequestId = 0;

  let dataSnapshot = cloneFormValue(initialDefaults);
  watch(
    () => cloneFormValue(data),
    (val) => {
      for (const key of changedFormErrorKeys(errors, dataSnapshot, val)) {
        delete errors[key];
      }
      dataSnapshot = val;
    },
    { flush: 'sync' },
  );

  const hasChanges = computed(() =>
    Object.keys(defaults_.value).some((key) => !isEqualFormValue(data[key], defaults_.value[key])),
  );

  function reset(...args: ReadonlyArray<string | FormResetOptions>) {
    const { initial, fields } = parseFormResetArgs(args);
    const source = initial ? initialDefaults : defaults_.value;
    if (fields.length === 0) {
      Object.assign(data, cloneFormValue(source));
    } else {
      for (const field of fields) {
        data[field] = cloneFormValue(source[field]);
      }
    }
    dataSnapshot = cloneFormValue(data);
  }

  function clearErrors(...fields: ReadonlyArray<string>) {
    const keys =
      fields.length === 0 ? Object.keys(errors) : formErrorKeysWithin(errors, fields, data);
    for (const key of keys) {
      delete errors[key];
    }
  }

  function setError(field: string, message: string) {
    errors[field] = message;
  }

  function clearError() {
    error.value = null;
  }

  async function submit(method: string, opts: FormSubmitOptions = {}) {
    const requestId = ++latestRequestId;
    // Edits made while this request is in flight stay unsaved.
    const submittedData = cloneFormValue(data);
    pending.value = true;
    wasSuccessful.value = false;
    recentlySuccessful.value = false;
    result.value = undefined;
    if (successTimeout) {
      clearTimeout(successTimeout);
    }
    clearErrors();
    clearError();

    try {
      if (!router) {
        throw new Error('useForm(): requires the Void Router.');
      }

      // Params are filled in on submit, so a param that would change the
      // request path (such as "..") fails this submit, not the page render.
      const reply = await submitAction(
        router,
        interpolateRouteParams(url, options?.params),
        {
          method,
          data: submittedData,
          ...withoutUnsetOptions(opts),
        },
        options,
      );
      // A newer submit owns the form's state, even if this one still completed.
      if (requestId !== latestRequestId) {
        return;
      }

      if (!reply.ok) {
        const validationErrors = isCallSiteActionError(reply.error)
          ? getValidationErrors(reply.error.body)
          : null;
        if (validationErrors) {
          Object.assign(errors, validationErrors);
        } else {
          error.value = reply.error;
        }
        return;
      }

      // The result first: a sync watcher on the success flags reads it in the same tick.
      result.value = reply.result;
      wasSuccessful.value = true;
      recentlySuccessful.value = true;
      if (options?.resetOnSuccess) {
        if (isEqualFormValue(data, submittedData)) {
          Object.assign(data, cloneFormValue(initialDefaults));
        }
        defaults_.value = cloneFormValue(initialDefaults);
      } else {
        defaults_.value = cloneFormValue(submittedData);
      }
      successTimeout = setTimeout(() => {
        recentlySuccessful.value = false;
      }, 2000);
    } catch (submitError) {
      if (isAbortError(submitError)) {
        return;
      }
      throw submitError;
    } finally {
      if (requestId === latestRequestId) {
        pending.value = false;
      }
    }
  }

  return reactive({
    data,
    errors,
    error,
    pending,
    hasChanges,
    wasSuccessful,
    recentlySuccessful,
    result,
    reset,
    setError,
    clearErrors,
    clearError,
    post: (opts?: FormSubmitOptions) => submit('POST', opts),
    put: (opts?: FormSubmitOptions) => submit('PUT', opts),
    patch: (opts?: FormSubmitOptions) => submit('PATCH', opts),
    delete: (opts?: FormSubmitOptions) => submit('DELETE', opts),
  });
}
