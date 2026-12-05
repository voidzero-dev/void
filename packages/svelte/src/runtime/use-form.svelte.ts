import { getContext, onMount, untrack } from 'svelte';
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

type FormReturn<TData> = FormState<TData, 'in-place'> &
  Readonly<{
    post(opts?: FormSubmitOptions): Promise<void>;
    put(opts?: FormSubmitOptions): Promise<void>;
    patch(opts?: FormSubmitOptions): Promise<void>;
    delete(opts?: FormSubmitOptions): Promise<void>;
  }>;

// Typed overload — full inference from PageActionMap (requires codegen)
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
  const router = getContext<VoidRouter>('__void_router');

  const initialDefaults = cloneFormValue(defaults);
  let data = $state(cloneFormValue(initialDefaults));
  let errors: Record<string, string> = $state({});
  let error: VoidActionError | null = $state(null);
  let pending = $state(false);
  let wasSuccessful = $state(false);
  let recentlySuccessful = $state(false);

  let defaults_ = $state.raw(initialDefaults);
  let successTimeout: ReturnType<typeof setTimeout> | null = null;
  let latestRequestId = 0;
  let dataSnapshot = cloneFormValue(initialDefaults);

  $effect(() => {
    // Read nested values even after an earlier edit, without subscribing to errors.
    const current = cloneFormValue(data);
    untrack(() => {
      for (const key of new Set([...Object.keys(dataSnapshot), ...Object.keys(current)])) {
        if (!isEqualFormValue(current[key], dataSnapshot[key])) {
          delete errors[key];
        }
      }
      dataSnapshot = current;
    });
  });

  // An input handler may validate its new value before the change effect runs.
  function snapshotField(field: string) {
    untrack(() => {
      dataSnapshot = { ...dataSnapshot, [field]: cloneFormValue(data[field]) };
    });
  }

  // Handlers may also write `form.errors.field` directly, which needs the same snapshot.
  // The view is derived because setError and clearErrors replace `errors`.
  const errorsView = $derived(
    new Proxy(errors, {
      set(target, field, message) {
        if (typeof field === 'string') {
          snapshotField(field);
        }
        return Reflect.set(target, field, message);
      },
    }),
  );

  const hasChanges = $derived(
    Object.keys(defaults_).some((key) => !isEqualFormValue(data[key], defaults_[key])),
  );

  function reset(...args: ReadonlyArray<string | FormResetOptions>) {
    const { initial, fields } = parseFormResetArgs(args);
    const source = initial ? initialDefaults : defaults_;
    if (fields.length === 0) {
      data = cloneFormValue(source);
    } else {
      for (const field of fields) {
        data[field] = cloneFormValue(source[field]);
      }
    }
    dataSnapshot = cloneFormValue(data);
  }

  function clearErrors(...fields: ReadonlyArray<string>) {
    if (fields.length === 0) {
      errors = {};
    } else {
      for (const field of fields) {
        delete errors[field];
      }
    }
  }

  function setError(field: string, message: string) {
    snapshotField(field);
    // oxlint-disable-next-line quality/no-known-value-widening -- Field names come from dynamic form data.
    errors = { ...errors, [field]: message };
  }

  function clearError() {
    error = null;
  }

  async function submit(method: string, opts: FormSubmitOptions = {}): Promise<void> {
    await run(method, opts);
  }

  async function run(method: string, opts: FormSubmitOptions = {}): Promise<FormSubmitResult> {
    const requestId = ++latestRequestId;
    // Edits made while this request is in flight stay unsaved.
    const submittedData = cloneFormValue(data);
    pending = true;
    wasSuccessful = false;
    recentlySuccessful = false;
    if (successTimeout) {
      clearTimeout(successTimeout);
    }
    clearErrors();
    clearError();

    try {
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
          for (const [field, message] of Object.entries(validationErrors)) {
            setError(field, message);
          }
          return { status: 'invalid', errors: validationErrors };
        }
        error = result.error;
        return { status: 'error', error: result.error };
      }

      wasSuccessful = true;
      recentlySuccessful = true;
      if (options?.resetOnSuccess) {
        if (isEqualFormValue(data, submittedData)) {
          data = cloneFormValue(initialDefaults);
        }
        defaults_ = cloneFormValue(initialDefaults);
      } else {
        defaults_ = cloneFormValue(submittedData);
      }
      successTimeout = setTimeout(() => {
        recentlySuccessful = false;
      }, 2000);
      return { status: 'success' };
    } catch (submitError) {
      if (isAbortError(submitError)) {
        return { status: 'cancelled' };
      }
      throw submitError;
    } finally {
      if (requestId === latestRequestId) {
        pending = false;
      }
    }
  }

  const tool = options?.tool;
  if (tool) {
    onMount(() =>
      registerFormAgentTool(tool, initialDefaults, {
        isPending: () => pending,
        values: () => cloneFormValue(data),
        fill(values) {
          Object.assign(data, cloneFormValue(values));
        },
        submit: (method: FormMethod) => run(method.toUpperCase()),
      }),
    );
  }

  return {
    get data() {
      return data;
    },
    get errors() {
      return errorsView;
    },
    get error() {
      return error;
    },
    get pending() {
      return pending;
    },
    get hasChanges() {
      return hasChanges;
    },
    get wasSuccessful() {
      return wasSuccessful;
    },
    get recentlySuccessful() {
      return recentlySuccessful;
    },
    reset,
    setError,
    clearErrors,
    clearError,
    submit: (method: FormMethod = 'post') => run(method.toUpperCase()),
    post: (opts?: FormSubmitOptions) => submit('POST', opts),
    put: (opts?: FormSubmitOptions) => submit('PUT', opts),
    patch: (opts?: FormSubmitOptions) => submit('PATCH', opts),
    delete: (opts?: FormSubmitOptions) => submit('DELETE', opts),
  };
}
