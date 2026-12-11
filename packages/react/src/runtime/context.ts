import { createContext } from 'react';
import type { Context } from 'react';
import { createStaticNavigationStore, idleNavigationState } from 'void/pages-client';
import type { NavigationState, NavigationStore, VoidRouter } from 'void/pages-client';

export const SharedContext: Context<Record<string, unknown> | null> = createContext<Record<
  string,
  unknown
> | null>(null);
export const ErrorsContext: Context<Record<string, string> | null> = createContext<Record<
  string,
  string
> | null>(null);
export const ParamsContext: Context<Record<string, string> | null> = createContext<Record<
  string,
  string
> | null>(null);
export const RouterContext: Context<VoidRouter | null> = createContext<VoidRouter | null>(null);
// Only an override: the router publishes through the store so a visit re-renders only the
// readers it changes instead of every context consumer.
export const NavigationContext: Context<NavigationState | null> =
  createContext<NavigationState | null>(null);
export const NavigationStoreContext: Context<NavigationStore> = createContext<NavigationStore>(
  createStaticNavigationStore(idleNavigationState()),
);

// Island renderers provide the page's Markdown frontmatter above its layouts.
// The `@void/md` runtime re-exports this context for `useFrontmatter()`.
export const FrontmatterContext: Context<Record<string, unknown>> = createContext<
  Record<string, unknown>
>({});
