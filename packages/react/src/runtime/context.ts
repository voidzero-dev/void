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
/** Readers outside the router, and below no `NavigationContext` provider, read this. */
export const defaultNavigation: NavigationState = idleNavigationState();
// A provider gives the readers below it fixed navigation state instead of the router's.
export const NavigationContext: Context<NavigationState> =
  createContext<NavigationState>(defaultNavigation);
// The router's navigation. The store never changes, so a visit re-renders only the readers
// it notifies.
export const NavigationStoreContext: Context<NavigationStore> = createContext<NavigationStore>(
  createStaticNavigationStore(defaultNavigation),
);

// Island renderers provide the page's Markdown frontmatter above its layouts.
// The `@void/md` runtime re-exports this context for `useFrontmatter()`.
export const FrontmatterContext: Context<Record<string, unknown>> = createContext<
  Record<string, unknown>
>({});
