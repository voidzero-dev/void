import {
  createElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { JSX, ReactNode } from 'react';
import { createNavigationStore, createStaticNavigationStore } from 'void/pages-client';
import type { NavigationState } from 'void/pages-client';
import { NavigationContext, NavigationStateContext } from './context.ts';

const unsubscribeNever = () => {};
const subscribeNever = () => unsubscribeNever;

export function useNavigation(): NavigationState {
  const navigation = useContext(NavigationStateContext);
  const store = useContext(NavigationContext);
  // While a server-rendered subtree hydrates, readers render the navigation the server did.
  return useSyncExternalStore(subscribeNever, () => navigation, store.getServerSnapshot);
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
  return createElement(
    NavigationContext.Provider,
    { value: store },
    createElement(NavigationStateContext.Provider, { value }, children),
  );
}

/**
 * The router's navigation. Readers get `value` as it renders. Links read the committed
 * value from the store, so none shows a visit a discarded render began, and only the
 * Links whose pending state a commit changes re-render.
 */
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
  // Subscribing makes the update the layout effect sends synchronous, so React first runs
  // the commit's pending effects. Links the commit mounted with the previous navigation
  // subscribe in those effects and re-render with the new one before paint.
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return createElement(
    NavigationContext.Provider,
    { value: store },
    createElement(NavigationStateContext.Provider, { value }, children),
  );
}
