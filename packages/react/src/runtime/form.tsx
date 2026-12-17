import { useCallback } from 'react';
import type { FormEvent, FormHTMLAttributes, ReactElement, ReactNode } from 'react';
import { formErrorMessage, formRetryMessage, formSubmissionBlocked } from 'void/pages-client';
import type { FormModel, FormMethod, VoidActionError } from 'void/pages-client';

type FormProps = Omit<
  FormHTMLAttributes<HTMLFormElement>,
  'action' | 'onSubmit' | 'method' | 'onError'
> & {
  form: FormModel<[FormData]>;
  method?: FormMethod | undefined;
  renderError?: ((error: VoidActionError) => ReactNode) | undefined;
};

export function Form({
  form,
  method = 'post',
  renderError,
  children,
  ...props
}: FormProps): ReactElement {
  const message = formErrorMessage(form);
  const retry = formRetryMessage(form.error);
  const onSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      if (formSubmissionBlocked(form)) {
        event.preventDefault();
      }
    },
    [form],
  );
  return (
    <form {...props} action={form[method]} aria-busy={form.pending} onSubmit={onSubmit}>
      {message && (
        <div role="alert" data-void-form-error>
          {form.error && renderError ? renderError(form.error) : message}
          {retry && <p>{retry}</p>}
        </div>
      )}
      {children}
    </form>
  );
}
