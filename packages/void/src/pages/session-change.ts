/**
 * Fired on `window` when the Void auth client changes the session. The Pages
 * router then drops its in-memory page data, which belonged to the old session.
 */
export const PAGES_SESSION_CHANGE_EVENT = 'void:session-change';

export function notifySessionChange(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent?.(new Event(PAGES_SESSION_CHANGE_EVENT));
  }
}
