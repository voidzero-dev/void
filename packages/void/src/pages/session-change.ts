const PAGES_SESSION_CHANGE_EVENT = 'void:session-change';

// Auth may run before the router mounts. Ignore this document's own writes.
let localMarker: string | undefined;

function sessionMarker() {
  try {
    return window.localStorage.getItem(PAGES_SESSION_CHANGE_EVENT);
  } catch {
    // Storage can be disabled even when the page can use cookies.
    return null;
  }
}

export function notifySessionChange(accountChanged: boolean): void {
  if (typeof window === 'undefined') {
    return;
  }

  // The initiating tab controls its own navigation. Only other tabs get a
  // storage event. Never put the user or the session in browser storage.
  if (accountChanged) {
    try {
      const next = Date.now() + ':' + crypto.getRandomValues(new Uint32Array(2)).join('-');
      window.localStorage.setItem(PAGES_SESSION_CHANGE_EVENT, next);
      localMarker = next;
    } catch {
      // Same-tab invalidation still works without storage.
    }
  }
  window.dispatchEvent?.(new Event(PAGES_SESSION_CHANGE_EVENT));
}

export function watchSessionChanges(invalidate: () => void): void {
  let seen = sessionMarker();
  // The cookie may have changed while this document was loading its scripts.
  const changedAt = Number.parseInt(seen ?? '', 10);
  if (seen !== localMarker && changedAt > performance.timeOrigin && changedAt <= Date.now()) {
    window.location.reload();
    return;
  }
  window.addEventListener?.(PAGES_SESSION_CHANGE_EVENT, invalidate);

  // A suspended document can miss the storage event. Compare the latest
  // marker on resume, including restores from the back/forward cache.
  const check = () => {
    const marker = sessionMarker();
    if (marker && marker !== localMarker && marker !== seen) {
      seen = marker;
      invalidate();
      window.location.reload();
    }
  };
  window.addEventListener?.('storage', (event) => {
    if (event.key === PAGES_SESSION_CHANGE_EVENT) {
      check();
    }
  });
  window.addEventListener?.('pageshow', check);
  window.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) {
      check();
    }
  });
}
