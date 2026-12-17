import { getContext, untrack } from 'svelte';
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

type FormReturn<TData, TResult = undefined> = FormState<TData, 'in-place', TResult> &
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
): FormReturn<ResolveActionBody<U>, ResolveActionResult<U>>;

export function useForm(
  url: string,
  defaults: Record<string, unknown>,
  options?: { params?: Record<string, string>; resetOnSuccess?: boolean; throwOnError?: boolean },
): FormReturn<Record<string, unknown>, unknown> {
  const router = getContext<VoidRouter>('__void_router');

  const initialDefaults = cloneFormValue(defaults);
  let data = $state(cloneFormValue(initialDefaults));
  let errors: Record<string, string> = $state({});
  let error: VoidActionError | null = $state(null);
  let pending = $state(false);
  let wasSuccessful = $state(false);
  let recentlySuccessful = $state(false);
  let result = $state<unknown>(undefined);

  let defaults_ = $state.raw(initialDefaults);
  let successTimeout: ReturnType<typeof setTimeout> | null = null;
  let latestRequestId = 0;
  let dataSnapshot = cloneFormValue(initialDefaults);

  function clearEditedErrors(current: Record<string, unknown>) {
    for (const key of changedFormErrorKeys(errors, dataSnapshot, current)) {
      delete errors[key];
    }
    dataSnapshot = current;
  }

  $effect(() => {
    // Read nested values even after an earlier edit, without subscribing to errors.
    const current = cloneFormValue(data);
    untrack(() => clearEditedErrors(current));
  });

  // An input handler can validate before the effect runs. Clear older errors for
  // pending edits before writing the new one.
  function clearPendingEditErrors() {
    untrack(() => clearEditedErrors(cloneFormValue(data)));
  }

  // Handlers may also write `form.errors.field` directly.
  // The view is derived because setError and clearErrors replace `errors`.
  const errorsView = $derived(
    new Proxy(errors, {
      set(target, field, message) {
        if (typeof field === 'string') {
          clearPendingEditErrors();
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
      for (const key of formErrorKeysWithin(errors, fields, data)) {
        delete errors[key];
      }
    }
  }

  function setError(field: string, message: string) {
    clearPendingEditErrors();
    // oxlint-disable-next-line quality/no-known-value-widening -- Field names come from dynamic form data.
    errors = { ...errors, [field]: message };
  }

  function clearError() {
    error = null;
  }

  async function submit(method: string, opts: FormSubmitOptions = {}) {
    const requestId = ++latestRequestId;
    // Edits made while this request is in flight stay unsaved.
    const submittedData = cloneFormValue(data);
    pending = true;
    wasSuccessful = false;
    recentlySuccessful = false;
    result = undefined;
    if (successTimeout) {
      clearTimeout(successTimeout);
    }
    clearErrors();
    clearError();

    try {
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
          clearPendingEditErrors();
          // oxlint-disable-next-line quality/no-known-value-widening -- Error keys come from the server response.
          errors = { ...errors, ...validationErrors };
        } else {
          error = reply.error;
        }
        return;
      }

      wasSuccessful = true;
      recentlySuccessful = true;
      result = reply.result;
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
    } catch (submitError) {
      if (isAbortError(submitError)) {
        return;
      }
      throw submitError;
    } finally {
      if (requestId === latestRequestId) {
        pending = false;
      }
    }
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
    get result() {
      return result;
    },
    reset,
    setError,
    clearErrors,
    clearError,
    post: (opts?: FormSubmitOptions) => submit('POST', opts),
    put: (opts?: FormSubmitOptions) => submit('PUT', opts),
    patch: (opts?: FormSubmitOptions) => submit('PATCH', opts),
    delete: (opts?: FormSubmitOptions) => submit('DELETE', opts),
  };
}
