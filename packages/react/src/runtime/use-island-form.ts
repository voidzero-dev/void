import { useMemo } from 'react';
import { formHasChanges, submitIslandForm } from 'void/pages-client';
import type { IslandFormState } from 'void/pages-client';
import type { RouteUrl } from 'void/routes';
import { useFormController } from './form-binding.ts';

export type IslandFormReturn<T extends Record<string, unknown>> = IslandFormState<T, 'setters'> &
  Readonly<{ setData: <K extends keyof T & string>(field: K, value: T[K]) => void }>;

/**
 * Form hook for island pages. Uses fetch + page reload instead of the
 * Void Router (which is not available in island mode).
 */
export function useIslandForm<T extends Record<string, unknown>>(defaults: T): IslandFormReturn<T>;

// Untyped implementation, so the returned object is checked against the island contract.
export function useIslandForm(
  defaults: Record<string, unknown>,
): IslandFormReturn<Record<string, unknown>> {
  const { controller, snapshot, data, setData } = useFormController(defaults);
  const methods = useMemo(
    () => ({
      post: (url: RouteUrl) => submitIslandForm(controller, url, 'POST'),
      put: (url: RouteUrl) => submitIslandForm(controller, url, 'PUT'),
      patch: (url: RouteUrl) => submitIslandForm(controller, url, 'PATCH'),
      delete: (url: RouteUrl) => submitIslandForm(controller, url, 'DELETE'),
    }),
    [controller],
  );

  return {
    data,
    setData,
    errors: snapshot.errors,
    error: snapshot.error,
    pending: snapshot.pending,
    hasChanges: formHasChanges(data, snapshot.defaults),
    wasSuccessful: snapshot.wasSuccessful,
    recentlySuccessful: snapshot.recentlySuccessful,
    reset: controller.reset,
    clearErrors: controller.clearErrors,
    clearError: controller.clearError,
    ...methods,
  };
}
