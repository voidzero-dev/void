import { createElement, useContext, useMemo, useSyncExternalStore } from 'react';
import type { JSX, ReactNode } from 'react';
import { createStaticNavigationStore } from 'void/pages-client';
import type { NavigationState } from 'void/pages-client';
import { NavigationContext } from './context.ts';

export function useNavigation(): NavigationState {
  const store = useContext(NavigationContext);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
}

/**
 * Gives a subtree fixed navigation state, for example to render a component as it looks
 * while a page loads. `useNavigation()`, `useLinkStatus()` and `Link` below it read `value`.
 */
export function NavigationProvider({
  value,
  children,
}: {
  value: NavigationState;
  children?: ReactNode;
}): JSX.Element {
  const store = useMemo(() => createStaticNavigationStore(value), [value]);
  return createElement(NavigationContext.Provider, { value: store }, children);
}
