import { getContext } from 'svelte';
import {
  formReplyFromAction,
  interpolateRouteParams,
  submitAction,
  withoutUnsetOptions,
} from 'void/pages-client';
import type { FormState, FormSubmitOptions, VoidRouter } from 'void/pages-client';
import type {
  ActionFormOptions,
  ActionUrl,
  ResolveActionBody,
  ResolveActionResult,
} from 'void/routes';
import { useFormController } from './form-binding.svelte.ts';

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
  const form = useFormController(
    defaults,
    getContext<{ readonly value: Record<string, string> } | undefined>('__void_errors'),
  );
  const { controller } = form;

  function submit(method: string, opts: FormSubmitOptions = {}) {
    return controller.submit(
      async (data) => {
        // Params are filled in on submit, so a param that would change the
        // request path (such as "..") fails this submit, not the page render.
        const reply = await submitAction(
          router,
          interpolateRouteParams(url, options?.params),
          { method, data, ...withoutUnsetOptions(opts) },
          options,
        );
        return formReplyFromAction(reply);
      },
      { resetOnSuccess: options?.resetOnSuccess },
    );
  }

  return {
    get data() {
      return form.data;
    },
    get errors() {
      return form.errors;
    },
    get error() {
      return form.snapshot.error;
    },
    get pending() {
      return form.snapshot.pending;
    },
    get hasChanges() {
      return form.hasChanges;
    },
    get wasSuccessful() {
      return form.snapshot.wasSuccessful;
    },
    get recentlySuccessful() {
      return form.snapshot.recentlySuccessful;
    },
    get result() {
      return form.snapshot.result;
    },
    reset: controller.reset,
    setError: controller.setError,
    clearErrors: controller.clearErrors,
    clearError: controller.clearError,
    post: (opts?: FormSubmitOptions) => submit('POST', opts),
    put: (opts?: FormSubmitOptions) => submit('PUT', opts),
    patch: (opts?: FormSubmitOptions) => submit('PATCH', opts),
    delete: (opts?: FormSubmitOptions) => submit('DELETE', opts),
  };
}
