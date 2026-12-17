import { useContext } from 'solid-js';
import {
  formReplyFromAction,
  interpolateRouteParams,
  submitAction,
  withoutUnsetOptions,
} from 'void/pages-client';
import type { FormState, FormSubmitOptions } from 'void/pages-client';
import type {
  ActionFormOptions,
  ActionUrl,
  ResolveActionBody,
  ResolveActionResult,
} from 'void/routes';
import { RouterContext, ErrorsContext } from './context.ts';
import { useFormController } from './form-binding.ts';

type FormReturn<TData, TResult = undefined> = FormState<TData, 'setters', TResult> &
  Readonly<{
    setData: <K extends keyof TData & string>(field: K, value: TData[K]) => void;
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
  const router = useContext(RouterContext);
  const { controller, data, snapshot, hasChanges, setData } = useFormController(
    defaults,
    useContext(ErrorsContext),
  );

  function submit(method: string, opts: FormSubmitOptions = {}) {
    return controller.submit(
      async (body) => {
        if (!router) {
          throw new Error('useForm(): requires the Void Router.');
        }
        // Params are filled in on submit, so a param that would change the
        // request path (such as "..") fails this submit, not the page render.
        const reply = await submitAction(
          router,
          interpolateRouteParams(url, options?.params),
          { method, data: body, ...withoutUnsetOptions(opts) },
          options,
        );
        return formReplyFromAction(reply);
      },
      { resetOnSuccess: options?.resetOnSuccess },
    );
  }

  return {
    data,
    setData,
    get errors() {
      return snapshot().errors;
    },
    get error() {
      return snapshot().error;
    },
    get pending() {
      return snapshot().pending;
    },
    get hasChanges() {
      return hasChanges();
    },
    get wasSuccessful() {
      return snapshot().wasSuccessful;
    },
    get recentlySuccessful() {
      return snapshot().recentlySuccessful;
    },
    get result() {
      return snapshot().result;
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
