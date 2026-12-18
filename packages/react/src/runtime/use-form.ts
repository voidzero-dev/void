import { useActionState, useContext, useLayoutEffect, useMemo } from 'react';
import {
  cloneFormValue,
  formHasChanges,
  formReplyFromAction,
  interpolateRouteParams,
  submitAction,
} from 'void/pages-client';
import type { FormReply, FormState, VoidActionError } from 'void/pages-client';
import type {
  ActionFormOptions,
  ActionUrl,
  ResolveActionBody,
  ResolveActionResult,
} from 'void/routes';
import { ErrorsContext, RouterContext } from './context.ts';
import { useFormController } from './form-binding.ts';

const NO_ERRORS: Record<string, string> = {};

// Submit methods are native form actions that take FormData.
type FormReturn<TData, TResult = undefined> = FormState<TData, 'setters', TResult> &
  Readonly<{
    setData: <K extends keyof TData & string>(field: K, value: TData[K]) => void;
    post(formData: FormData): void;
    put(formData: FormData): void;
    patch(formData: FormData): void;
    delete(formData: FormData): void;
  }>;

type FormOptions = {
  params?: Record<string, string> | undefined;
  resetOnSuccess?: boolean | undefined;
  throwOnError?: boolean | undefined;
  preserveScroll?: boolean | undefined;
  onSuccess?: ((result?: unknown) => void | Promise<void>) | undefined;
  onError?: ((error: Record<string, string> | VoidActionError) => void | Promise<void>) | undefined;
};

/**
 * An action that answers with a page has no result to hand over, so its callback keeps the
 * zero-argument signature. An action with a result can still redirect or be served by an older
 * server, which calls the callback without one.
 */
type ActionSuccessCallback<U extends string> = [ResolveActionResult<U>] extends [undefined]
  ? () => void | Promise<void>
  : (result: ResolveActionResult<U> | undefined) => void | Promise<void>;

// Typed overload — full inference from PageActionMap (requires codegen)
export function useForm<U extends ActionUrl & string>(
  url: U,
  defaults: ResolveActionBody<U>,
  options?: ActionFormOptions<U> &
    Pick<FormOptions, 'onError' | 'preserveScroll'> &
    Readonly<{ onSuccess?: ActionSuccessCallback<U> | undefined }>,
): FormReturn<ResolveActionBody<U>, ResolveActionResult<U>>;

export function useForm(
  url: string,
  defaults: Record<string, unknown>,
  options?: FormOptions,
): FormReturn<Record<string, unknown>, unknown> {
  const router = useContext(RouterContext);
  const pageErrors = useContext(ErrorsContext);
  const { controller, snapshot, data, readData, setData } = useFormController(defaults, pageErrors);
  useLayoutEffect(
    () => controller.syncPageErrors(pageErrors ?? NO_ERRORS),
    [controller, pageErrors],
  );

  // The submission's state commits with the page it renders, so it shows once pending ends.
  const [, dispatch, pending] = useActionState(
    async (
      _: null,
      submitted: {
        method: string;
        data: Record<string, unknown>;
        dataAtDispatch: Record<string, unknown>;
      },
    ) => {
      await controller.submit(
        async (body) => {
          if (!router) {
            throw new Error('useForm(): requires the Void Router.');
          }
          // Params are filled in on submit, so a param that would change the
          // request path (such as "..") fails this submit, not the page render.
          const reply = await submitAction(
            router,
            interpolateRouteParams(url, options?.params),
            {
              method: submitted.method,
              data: body,
              preserveScroll: options?.preserveScroll,
              _resolveOnShell: true,
            },
            options,
          );
          return formReplyFromAction(reply);
        },
        {
          data: submitted.data,
          dataAtDispatch: submitted.dataAtDispatch,
          resetOnSuccess: options?.resetOnSuccess,
          settled: (reply) => runFormCallback(reply, options),
          showsSuccessOnCommit: true,
        },
      );
      return null;
    },
    null,
  );

  // Each submit sends the data from when it was dispatched, even while an earlier one runs.
  const methods = useMemo(() => {
    const submit = (method: string) => (_formData: FormData) => {
      const dataAtDispatch = readData();
      dispatch({ method, data: cloneFormValue(dataAtDispatch), dataAtDispatch });
    };
    return {
      post: submit('POST'),
      put: submit('PUT'),
      patch: submit('PATCH'),
      delete: submit('DELETE'),
    };
  }, [dispatch, readData]);

  const recentlySuccessful = !pending && snapshot.recentlySuccessful;
  // The success shows once the transition commits, which can be well after the reply.
  useLayoutEffect(() => {
    if (recentlySuccessful) {
      controller.successShown();
    }
  }, [controller, recentlySuccessful]);

  return {
    data,
    setData,
    errors: pending ? NO_ERRORS : snapshot.errors,
    error: pending ? null : snapshot.error,
    pending,
    hasChanges: formHasChanges(data, snapshot.defaults),
    wasSuccessful: !pending && snapshot.wasSuccessful,
    recentlySuccessful,
    result: pending ? undefined : snapshot.result,
    ...methods,
    reset: controller.reset,
    setError: controller.setError,
    clearErrors: controller.clearErrors,
    clearError: controller.clearError,
  };
}

function runFormCallback(reply: FormReply, options: FormOptions | undefined) {
  if (reply.kind === 'validation') {
    return options?.onError?.(reply.errors);
  }
  if (reply.kind === 'error') {
    return options?.onError?.(reply.error);
  }
  // An action that answered with a page published no result, such as a redirect or an
  // older server. The callback then runs the way it did before actions had results.
  return 'result' in reply ? options?.onSuccess?.(reply.result) : options?.onSuccess?.();
}
