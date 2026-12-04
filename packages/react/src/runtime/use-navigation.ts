import { useContext, useSyncExternalStore } from 'react';
import { idleNavigationState } from 'void/pages-client';
import type { NavigationState } from 'void/pages-client';
import { NavigationContext, RouterNavigationContext } from './context.ts';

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
