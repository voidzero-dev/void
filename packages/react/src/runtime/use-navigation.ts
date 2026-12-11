import {
  createElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { JSX, ReactNode } from 'react';
import { createNavigationStore, createStaticNavigationStore } from 'void/pages-client';
import type { NavigationState, NavigationStore } from 'void/pages-client';
import { NavigationContext, NavigationStoreContext } from './context.ts';

const increment = (count: number) => count + 1;
const identity = (navigation: NavigationState) => navigation;
const subscribeNever = () => () => {};

export function useNavigation(): NavigationState {
  const store = useNavigationStore();
  return useNavigationSelection(store, store.subscribe, identity);
}

export function useNavigationStore(): NavigationStore {
  const navigation = useContext(NavigationContext);
  const store = useContext(NavigationStoreContext);
  return useMemo(
    () => (navigation === null ? store : createStaticNavigationStore(navigation)),
    [navigation, store],
  );
}

/**
 * Subscribes in a layout effect: `useSyncExternalStore` subscribes in a passive effect, so a
 * reader a commit mounts would miss the provider's update in that commit and paint stale. The
 * provider updates the store in its own layout effect, which runs after its children subscribed.
 * `useSyncExternalStore` still reads, so hydration renders the server's selection.
 */
export function useNavigationSelection<T>(
  store: NavigationStore,
  subscribe: (listener: () => void) => (() => void) | undefined,
  select: (navigation: NavigationState) => T,
): T {
  const selected = useSyncExternalStore(
    subscribeNever,
    () => select(store.getSnapshot()),
    () => select(store.getServerSnapshot()),
  );
  const latest = useRef({ select, selected });
  const [, rerender] = useReducer(increment, 0);
  useLayoutEffect(() => {
    latest.current = { select, selected };
  });
  useLayoutEffect(() => {
    const check = () => {
      const { select, selected } = latest.current;
      if (!Object.is(select(store.getSnapshot()), selected)) {
        rerender();
      }
    };
    check();
    return subscribe(check);
  }, [store, subscribe]);
  return selected;
}

export function RouterNavigationProvider({
  value,
  children,
}: {
  value: NavigationState;
  children?: ReactNode;
}): JSX.Element {
  const [store] = useState(() => createNavigationStore(value));
  useLayoutEffect(() => {
    store.set(value);
  }, [store, value]);
  return createElement(NavigationStoreContext.Provider, { value: store }, children);
}
