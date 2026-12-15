import { createContext } from 'react';
import type { Context } from 'react';
import { idleNavigationState } from 'void/pages-client';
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
export const NavigationContext: Context<NavigationState> =
  createContext<NavigationState>(idleNavigationState());
// Links and navigation hooks read the router through this store so a visit re-renders only the
// readers it changes. NavigationContext still carries the same state for direct readers.
export const NavigationStoreContext: Context<NavigationStore | null> =
  createContext<NavigationStore | null>(null);

// Island renderers provide the page's Markdown frontmatter above its layouts.
// The `@void/md` runtime re-exports this context for `useFrontmatter()`.
export const FrontmatterContext: Context<Record<string, unknown>> = createContext<
  Record<string, unknown>
>({});
