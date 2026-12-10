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
  /**
   * Reads `navigation` from now on, without notifying listeners. A router updates the store
   * before readers the commit mounted check it, and notifies once they have.
   */
  update: (navigation: NavigationState) => void;
  /** Notifies the listeners of the navigation `update` changed since the last notification. */
  notify: () => void;
};

const HYDRATION_NAVIGATION: NavigationState = {
  state: 'idle',
  location: null,
  method: null,
};
const unsubscribeNever = () => {};

/**
 * The router's store. The server renders idle navigation, so a page that hydrates
 * during a visit reads idle until it hydrates.
 */
export function createNavigationStore(initial: NavigationState): RouterNavigationStore {
  let snapshot = initial;
  let notified = initial;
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
    update(navigation) {
      snapshot = navigation;
    },
    notify() {
      if (notified === snapshot) {
        return;
      }
      const previousPath = navigationPendingPath(notified);
      notified = snapshot;
      for (const listener of listeners) {
        listener();
      }
      const nextPath = navigationPendingPath(snapshot);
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
