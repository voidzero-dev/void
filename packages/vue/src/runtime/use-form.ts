import {
  cloneFormValue,
  getValidationErrors,
  interpolateRouteParams,
  isAbortError,
  isCallSiteActionError,
  isEqualFormValue,
  parseFormResetArgs,
  registerFormAgentTool,
  submitAction,
} from 'void/pages-client';
import type {
  FormMethod,
  FormResetOptions,
  FormToolOptions,
  FormState,
  FormSubmitOptions,
  FormSubmitResult,
  VoidRouter,
  VoidActionError,
} from 'void/pages-client';
import type { ActionUrl, ResolveActionBody, ActionFormOptions } from 'void/routes';
import {
  computed,
  getCurrentInstance,
  inject,
  onMounted,
  onUnmounted,
  reactive,
  ref,
  shallowRef,
  watch,
} from 'vue';

type FormReturn<TData> = FormState<TData, 'in-place'> &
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
): FormReturn<ResolveActionBody<U>>;

export function useForm(
  url: string,
  defaults: Record<string, unknown>,
  options?: {
    params?: Record<string, string>;
    resetOnSuccess?: boolean;
    throwOnError?: boolean;
    tool?: FormToolOptions;
  },
): FormReturn<Record<string, unknown>> {
  const initialDefaults = cloneFormValue(defaults);
  const router = inject<VoidRouter | null>('__void_router', null);
  const data = reactive<Record<string, unknown>>(cloneFormValue(initialDefaults));
  const errors = reactive<Record<string, string>>({});
  const error = ref<VoidActionError | null>(null);
  const pending = ref(false);
  const wasSuccessful = ref(false);
  const recentlySuccessful = ref(false);

  const defaults_ = shallowRef(initialDefaults);
  let successTimeout: ReturnType<typeof setTimeout> | null = null;
  let latestRequestId = 0;

  let dataSnapshot = cloneFormValue(initialDefaults);
  watch(
    () => cloneFormValue(data),
    (val) => {
      for (const key of new Set([...Object.keys(dataSnapshot), ...Object.keys(val)])) {
        if (!isEqualFormValue(val[key], dataSnapshot[key])) {
          delete errors[key];
        }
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
    if (fields.length === 0) {
      for (const key of Object.keys(errors)) {
        delete errors[key];
      }
    } else {
      for (const field of fields) {
        delete errors[field];
      }
    }
  }

  function setError(field: string, message: string) {
    errors[field] = message;
  }

  function clearError() {
    error.value = null;
  }

  async function submit(method: string, opts: FormSubmitOptions = {}): Promise<void> {
    await run(method, opts);
  }

  async function run(method: string, opts: FormSubmitOptions = {}): Promise<FormSubmitResult> {
    const requestId = ++latestRequestId;
    // Edits made while this request is in flight stay unsaved.
    const submittedData = cloneFormValue(data);
    pending.value = true;
    wasSuccessful.value = false;
    recentlySuccessful.value = false;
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
      const result = await submitAction(
        router,
        interpolateRouteParams(url, options?.params),
        {
          method,
          data: submittedData,
          ...opts,
        },
        options,
      );
      // A newer submit owns the form's state, even if this one still completed.
      if (requestId !== latestRequestId) {
        return { status: 'cancelled' };
      }

      if (!result.ok) {
        const validationErrors = isCallSiteActionError(result.error)
          ? getValidationErrors(result.error.body)
          : null;
        if (validationErrors) {
          Object.assign(errors, validationErrors);
          return { status: 'invalid', errors: validationErrors };
        }
        error.value = result.error;
        return { status: 'error', error: result.error };
      }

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
      return { status: 'success' };
    } catch (submitError) {
      if (isAbortError(submitError)) {
        return { status: 'cancelled' };
      }
      throw submitError;
    } finally {
      if (requestId === latestRequestId) {
        pending.value = false;
      }
    }
  }

  const tool = options?.tool;
  if (tool && getCurrentInstance()) {
    let unregister: (() => void) | undefined;
    onMounted(() => {
      unregister = registerFormAgentTool(tool, initialDefaults, {
        isPending: () => pending.value,
        values: () => cloneFormValue(data),
        fill(values) {
          Object.assign(data, cloneFormValue(values));
        },
        submit: (method: FormMethod) => run(method.toUpperCase()),
      });
    });
    onUnmounted(() => unregister?.());
  }

  return reactive({
    data,
    errors,
    error,
    pending,
    hasChanges,
    wasSuccessful,
    recentlySuccessful,
    reset,
    setError,
    clearErrors,
    clearError,
    submit: (method: FormMethod = 'post') => run(method.toUpperCase()),
    post: (opts?: FormSubmitOptions) => submit('POST', opts),
    put: (opts?: FormSubmitOptions) => submit('PUT', opts),
    patch: (opts?: FormSubmitOptions) => submit('PATCH', opts),
    delete: (opts?: FormSubmitOptions) => submit('DELETE', opts),
  });
}
