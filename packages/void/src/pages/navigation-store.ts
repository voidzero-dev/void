import type { NavigationState } from './client.ts';
import { navigationPendingPath } from './link.ts';

/**
 * Navigation state that adapters put in context. The store never changes, so a visit
 * re-renders only the readers it notifies: every `subscribe` listener, and the
 * `subscribePending` listeners of the paths the visit starts or stops loading.
 */
export type NavigationStore = {
  getSnapshot: () => NavigationState;
  /** The navigation the server rendered, which hydrating readers must match. */
  getServerSnapshot: () => NavigationState;
  subscribe: (listener: () => void) => () => void;
  /**
   * Calls `listener` when a visit whose destination has this `navigationPendingPath()`
   * starts or stops. Other updates cannot change whether a Link with that path is pending.
   */
  subscribePending: (path: string, listener: () => void) => () => void;
};

export type RouterNavigationStore = NavigationStore & {
  set: (navigation: NavigationState) => void;
};

const HYDRATION_NAVIGATION: NavigationState = Object.freeze({
  state: 'idle',
  location: null,
  method: null,
});
const unsubscribeNever = () => {};

/**
 * The router's store. The server renders idle navigation, so a page that hydrates
 * during a visit reads idle until it hydrates.
 */
export function createNavigationStore(initial: NavigationState): RouterNavigationStore {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const pendingListeners = new Map<string, Set<() => void>>();
  const notifyPending = (path: string | undefined) => {
    if (path === undefined) {
      return;
    }
    for (const listener of pendingListeners.get(path) ?? []) {
      listener();
    }
  };
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => (snapshot.state === 'idle' ? snapshot : HYDRATION_NAVIGATION),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribePending(path, listener) {
      let pathListeners = pendingListeners.get(path);
      if (!pathListeners) {
        pathListeners = new Set();
        pendingListeners.set(path, pathListeners);
      }
      pathListeners.add(listener);
      return () => {
        pathListeners.delete(listener);
        if (pathListeners.size === 0 && pendingListeners.get(path) === pathListeners) {
          pendingListeners.delete(path);
        }
      };
    },
    set(navigation) {
      if (navigation === snapshot) {
        return;
      }
      const previousPath = navigationPendingPath(snapshot);
      snapshot = navigation;
      for (const listener of listeners) {
        listener();
      }
      const nextPath = navigationPendingPath(navigation);
      notifyPending(previousPath);
      if (nextPath !== previousPath) {
        notifyPending(nextPath);
      }
    },
  };
}

/** A store that always reads `navigation`, on the server and during hydration too. */
export function createStaticNavigationStore(navigation: NavigationState): NavigationStore {
  return {
    getSnapshot: () => navigation,
    getServerSnapshot: () => navigation,
    subscribe: () => unsubscribeNever,
    subscribePending: () => unsubscribeNever,
  };
}
