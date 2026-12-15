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
// The request's CSP nonce, provided by the server renderers for useNonce().
export const NonceContext: Context<string | undefined> = createContext<string | undefined>(
  undefined,
);
export const RouterContext: Context<VoidRouter | null> = createContext<VoidRouter | null>(null);
export const NavigationContext: Context<NavigationState> =
  createContext<NavigationState>(idleNavigationState());
// Identifies the router's own value when a server-rendered subtree hydrates during a visit.
export const RouterNavigationContext: Context<NavigationState | null> =
  createContext<NavigationState | null>(null);

// Island renderers provide the page's Markdown frontmatter above its layouts.
// The `@void/md` runtime re-exports this context for `useFrontmatter()`.
export const FrontmatterContext: Context<Record<string, unknown>> = createContext<
  Record<string, unknown>
>({});
