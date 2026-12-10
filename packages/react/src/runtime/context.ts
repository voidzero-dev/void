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
const idleNavigation = idleNavigationState();
// The navigation in render: `useNavigation()` and `useLinkStatus()` read it, so readers a
// visit mounts see the navigation of the commit that mounts them.
export const NavigationStateContext: Context<NavigationState> =
  createContext<NavigationState>(idleNavigation);
// The committed navigation: a store rather than a value, so a visit re-renders only the
// Links whose pending state it changes.
export const NavigationContext: Context<NavigationStore> = createContext<NavigationStore>(
  createStaticNavigationStore(idleNavigation),
);

// Island renderers provide the page's Markdown frontmatter above its layouts.
// The `@void/md` runtime re-exports this context for `useFrontmatter()`.
export const FrontmatterContext: Context<Record<string, unknown>> = createContext<
  Record<string, unknown>
>({});
