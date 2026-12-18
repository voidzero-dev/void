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
import { computed, inject, reactive } from 'vue';
import type { ShallowRef } from 'vue';
import { useFormController } from './form-binding.ts';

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
  const router = inject<VoidRouter | null>('__void_router', null);
  const pageErrors = inject<ShallowRef<Record<string, string>> | null>('__void_errors', null);
  const { controller, snapshot, shared } = useFormController(defaults, pageErrors);

  function submit(method: string, opts: FormSubmitOptions = {}) {
    return controller.submit(
      async (data) => {
        if (!router) {
          throw new Error('useForm(): requires the Void Router.');
        }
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

  return reactive({
    ...shared,
    result: computed(() => snapshot.value.result),
    setError: controller.setError,
    post: (opts?: FormSubmitOptions) => submit('POST', opts),
    put: (opts?: FormSubmitOptions) => submit('PUT', opts),
    patch: (opts?: FormSubmitOptions) => submit('PATCH', opts),
    delete: (opts?: FormSubmitOptions) => submit('DELETE', opts),
  });
}
