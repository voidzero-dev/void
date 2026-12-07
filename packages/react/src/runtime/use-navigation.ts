import { useContext, useSyncExternalStore } from 'react';
import type { NavigationState } from 'void/pages-client';
import { NavigationContext, NavigationStoreContext, defaultNavigation } from './context.ts';

const subscribeNever = () => () => {};
const identity = (navigation: NavigationState) => navigation;

/**
 * Selects from the router's navigation store, or from the value of a `NavigationContext`
 * provider that overrides it. A reader re-renders only when its selection changes, and reads
 * idle navigation while the server-rendered page hydrates. An overriding provider supplies its
 * own server value.
 */
export function useNavigationSelection<T>(select: (navigation: NavigationState) => T): T {
  const navigation = useContext(NavigationContext);
  const store = useContext(NavigationStoreContext);
  const fromStore = store !== null && navigation === defaultNavigation;
  const fromContext = () => select(navigation);
  return useSyncExternalStore(
    fromStore ? store.subscribe : subscribeNever,
    fromStore ? () => select(store.getSnapshot()) : fromContext,
    fromStore ? () => select(store.getServerSnapshot()) : fromContext,
  );
}

export function useNavigation(): NavigationState {
  return useNavigationSelection(identity);
}
