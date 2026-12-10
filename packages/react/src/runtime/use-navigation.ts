import {
  createElement,
  useContext,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
  useSyncExternalStore,
} from 'react';
import type { JSX, ReactNode } from 'react';
import { createNavigationStore, createStaticNavigationStore } from 'void/pages-client';
import type { NavigationState, NavigationStore } from 'void/pages-client';
import { defaultNavigation, NavigationContext, NavigationStoreContext } from './context.ts';

const increment = (count: number) => count + 1;
const identity = (navigation: NavigationState) => navigation;

export function useNavigation(): NavigationState {
  const store = useNavigationStore();
  return useNavigationSelection(store, store.subscribe, identity);
}

/** The router's store, or a fixed one below a `NavigationContext` provider. */
export function useNavigationStore(): NavigationStore {
  const navigation = useContext(NavigationContext);
  const store = useContext(NavigationStoreContext);
  return useMemo(
    () => (navigation === defaultNavigation ? store : createStaticNavigationStore(navigation)),
    [navigation, store],
  );
}

/**
 * Reads `select()` of the store's navigation. A commit can mount the reader before the router
 * updates the store, so a reader whose first selection is stale re-renders before paint.
 */
export function useNavigationSelection<T>(
  store: NavigationStore,
  subscribe: (listener: () => void) => () => void,
  select: (navigation: NavigationState) => T,
): T {
  const selected = useSyncExternalStore(
    subscribe,
    () => select(store.getSnapshot()),
    () => select(store.getServerSnapshot()),
  );
  const [, rerender] = useReducer(increment, 0);
  useLayoutEffect(() => {
    if (!Object.is(select(store.getSnapshot()), selected)) {
      rerender();
    }
  });
  return selected;
}

/**
 * The router's navigation. Readers read the committed navigation, so none shows a visit a
 * discarded render began, and a visit re-renders only the readers it changes.
 */
export function RouterNavigationProvider({
  value,
  children,
}: {
  value: NavigationState;
  children?: ReactNode;
}): JSX.Element {
  const [store] = useState(() => createNavigationStore(value));
  // Insertion effects run before every layout effect, so the readers this commit mounted
  // compare their selection with this navigation.
  useInsertionEffect(() => {
    store.update(value);
  }, [store, value]);
  useLayoutEffect(() => {
    store.notify();
  }, [store, value]);
  return createElement(NavigationStoreContext.Provider, { value: store }, children);
}
