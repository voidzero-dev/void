import { createContext, use, useCallback, useContext, useSyncExternalStore } from 'react';
import type { Context } from 'react';
import type { LinkStatusMatch, NavigationState } from 'void/pages-client';
import { NavigationContext } from './context.ts';

export type NavigationStore = {
  getSnapshot: () => NavigationState;
  subscribe: (listener: () => void) => () => void;
  set: (navigation: NavigationState) => void;
};

export function createNavigationStore(initial: NavigationState): NavigationStore {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(navigation) {
      snapshot = navigation;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

/**
 * The client app's committed navigation state. Links subscribe to it rather than to
 * NavigationContext, so a visit re-renders only the Links whose pending state changes.
 */
export const LinkNavigationContext: Context<NavigationStore | null> =
  createContext<NavigationStore | null>(null);

const subscribeNever = () => () => {};
const getServerNotPending = () => false;

/** Whether a visit is loading the link's destination. */
export function useLinkPending(status: LinkStatusMatch): boolean {
  const store = useContext(LinkNavigationContext);
  // Without the client app's store, such as during SSR, read the context directly.
  const navigation = store ? null : use(NavigationContext);
  const getSnapshot = useCallback(
    () => status.pending(store ? store.getSnapshot() : navigation),
    [navigation, status, store],
  );
  // The server renders with no visit in progress, so hydration starts from not pending.
  return useSyncExternalStore(
    store ? store.subscribe : subscribeNever,
    getSnapshot,
    store ? getServerNotPending : getSnapshot,
  );
}
