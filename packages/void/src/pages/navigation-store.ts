import type { NavigationState } from './client.ts';
import { navigationPendingPath } from './link.ts';

/** The store itself never changes, so a visit re-renders only the readers it notifies. */
export type NavigationStore = {
  getSnapshot: () => NavigationState;
  /** Hydrating readers must match the server, which renders idle navigation. */
  getServerSnapshot: () => NavigationState;
  /**
   * Only a visit to this `navigationPendingPath()` can change whether a Link with the path is
   * pending, so a Link doesn't recheck on every visit.
   */
  subscribePending: (path: string, listener: () => void) => () => void;
};

export type RouterNavigationStore = NavigationStore & {
  set: (navigation: NavigationState) => void;
};

const unsubscribeNever = () => {};
const serverIdle: NavigationState = { state: 'idle', location: null, method: null, page: null };
const readServerIdle = () => serverIdle;

export function createNavigationStore(initial: NavigationState): RouterNavigationStore {
  let snapshot = initial;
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
    getServerSnapshot: readServerIdle,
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
      const nextPath = navigationPendingPath(navigation);
      notifyPending(previousPath);
      if (nextPath !== previousPath) {
        notifyPending(nextPath);
      }
    },
  };
}

export function createStaticNavigationStore(navigation: NavigationState): NavigationStore {
  return {
    getSnapshot: () => navigation,
    getServerSnapshot: () => navigation,
    subscribePending: () => unsubscribeNever,
  };
}
