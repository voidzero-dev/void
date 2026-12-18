import { submitIslandForm } from 'void/pages-client';
import type { IslandFormState } from 'void/pages-client';
import type { RouteUrl } from 'void/routes';
import { reactive } from 'vue';
import { useFormController } from './form-binding.ts';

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
  const { controller, shared } = useFormController(defaults);
  const submit = (url: RouteUrl, method: string) => submitIslandForm(controller, url, method);

  return reactive({
    ...shared,
    submit,
    post: (url: RouteUrl) => submit(url, 'POST'),
    put: (url: RouteUrl) => submit(url, 'PUT'),
    patch: (url: RouteUrl) => submit(url, 'PATCH'),
    delete: (url: RouteUrl) => submit(url, 'DELETE'),
  });
}
