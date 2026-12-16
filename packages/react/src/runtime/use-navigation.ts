import {
  createElement,
  use,
  useContext,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { JSX, ReactNode } from 'react';
import {
  createNavigationStore,
  createStaticNavigationStore,
  idleNavigationState,
} from 'void/pages-client';
import type { NavigationState, NavigationStore } from 'void/pages-client';
import { NavigationContext, NavigationStoreContext, RouterNavigationContext } from './context.ts';

const increment = (count: number) => count + 1;
const serverIdle = idleNavigationState();
const subscribeNever = () => () => {};
const hydrated = () => false;
const hydrating = () => true;

export function useNavigation(): NavigationState {
  const navigation = useContext(NavigationContext);
  const routerNavigation = useContext(RouterNavigationContext);
  // During selective hydration the router's server snapshot is idle. A nested provider
  // supplies its own server value, including during a visit to the same destination.
  const isServerSnapshot = useSyncExternalStore(
    subscribeNever,
    hydrated,
    navigation === routerNavigation && navigation.state !== 'idle' ? hydrating : hydrated,
  );
  return isServerSnapshot ? serverIdle : navigation;
}

/**
 * Under a router, NavigationContext changes on every visit, so a Link reading it would re-render
 * on every visit. Without a store, as in tests, Storybook or islands, NavigationContext supplies
 * the state.
 */
export function useNavigationStore(): NavigationStore {
  const store = useContext(NavigationStoreContext);
  const navigation = store === null ? use(NavigationContext) : null;
  return useMemo(
    () => store ?? createStaticNavigationStore(navigation ?? idleNavigationState()),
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
  return createElement(
    NavigationContext.Provider,
    { value },
    createElement(
      RouterNavigationContext.Provider,
      { value },
      createElement(NavigationStoreContext.Provider, { value: store }, children),
    ),
  );
}
