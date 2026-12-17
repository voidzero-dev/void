import { submitIslandForm } from 'void/pages-client';
import type { IslandFormState } from 'void/pages-client';
import type { RouteUrl } from 'void/routes';
import { useFormController } from './form-binding.svelte.ts';

export type IslandFormReturn<T extends Record<string, unknown>> = IslandFormState<T, 'in-place'> &
  Readonly<{ submit(url: RouteUrl, method: string): Promise<void> }>;

/**
 * Form composable for island pages. Uses fetch + page reload instead of the
 * Void Router (which is not available in island mode).
 */
export function useIslandForm<T extends Record<string, unknown>>(defaults: T): IslandFormReturn<T>;

// Untyped implementation, so the returned object is checked against the island contract.
export function useIslandForm(
  defaults: Record<string, unknown>,
): IslandFormReturn<Record<string, unknown>> {
  const form = useFormController(defaults);
  const { controller } = form;
  const submit = (url: RouteUrl, method: string) => submitIslandForm(controller, url, method);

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
    submit,
    reset: controller.reset,
    clearErrors: controller.clearErrors,
    clearError: controller.clearError,
    post: (url: RouteUrl) => submit(url, 'POST'),
    put: (url: RouteUrl) => submit(url, 'PUT'),
    patch: (url: RouteUrl) => submit(url, 'PATCH'),
    delete: (url: RouteUrl) => submit(url, 'DELETE'),
  };
}
