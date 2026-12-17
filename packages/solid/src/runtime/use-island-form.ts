import { submitIslandForm } from 'void/pages-client';
import type { IslandFormState } from 'void/pages-client';
import type { RouteUrl } from 'void/routes';
import { useFormController } from './form-binding.ts';

export type IslandFormReturn<T extends Record<string, unknown>> = IslandFormState<T, 'setters'> &
  Readonly<{ setData: <K extends keyof T & string>(field: K, value: T[K]) => void }>;

/**
 * Form composable for island pages. Uses fetch + page reload instead of the
 * Void Router (which is not available in island mode).
 */
export function useIslandForm<T extends Record<string, unknown>>(defaults: T): IslandFormReturn<T>;

// Untyped implementation, so the returned object is checked against the island contract.
export function useIslandForm(
  defaults: Record<string, unknown>,
): IslandFormReturn<Record<string, unknown>> {
  const { controller, data, snapshot, hasChanges, setData } = useFormController(defaults);
  const submit = (url: RouteUrl, method: string) => submitIslandForm(controller, url, method);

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
    reset: controller.reset,
    clearErrors: controller.clearErrors,
    clearError: controller.clearError,
    post: (url: RouteUrl) => submit(url, 'POST'),
    put: (url: RouteUrl) => submit(url, 'PUT'),
    patch: (url: RouteUrl) => submit(url, 'PATCH'),
    delete: (url: RouteUrl) => submit(url, 'DELETE'),
  };
}
