import { createContext } from 'react';
import type { Context } from 'react';
import { idleNavigationState } from 'void/pages-client';
import type { NavigationState, VoidRouter } from 'void/pages-client';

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
// The router publishes navigation through NavigationStoreContext and leaves this context at
// its default, so a visit doesn't make React search the whole page for context consumers.
// A provider below the router overrides the navigation that its subtree reads.
export const defaultNavigation: NavigationState = idleNavigationState();
export const NavigationContext: Context<NavigationState> =
  createContext<NavigationState>(defaultNavigation);

// Island renderers provide the page's Markdown frontmatter above its layouts.
// The `@void/md` runtime re-exports this context for `useFrontmatter()`.
export const FrontmatterContext: Context<Record<string, unknown>> = createContext<
  Record<string, unknown>
>({});

/** The router's navigation state, so each reader re-renders only when its selection changes. */
export type NavigationStore = {
  getSnapshot: () => NavigationState;
  /** Idle while the server-rendered page hydrates, with the snapshot's identity when idle. */
  getServerSnapshot: () => NavigationState;
  subscribe: (listener: () => void) => () => void;
  /**
   * Subscribes to the visits whose destination has this `navigationPendingPath()`, before or
   * after an update. Other updates cannot change the pending state of a Link with that path.
   * Returns the same function for a path while it has listeners.
   */
  subscribePending: (path: string) => (listener: () => void) => () => void;
};
export const NavigationStoreContext: Context<NavigationStore | null> =
  createContext<NavigationStore | null>(null);
