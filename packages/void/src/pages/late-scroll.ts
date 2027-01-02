/** How long to keep trying to scroll while content still loads, such as inside Suspense. */
const LATE_SCROLL_MS = 10_000;
/** Input that shows the visitor has moved on, so late content must not move the page. */
const VISITOR_INPUT_EVENTS = ['wheel', 'keydown', 'pointerdown'];
let stopCurrent: (() => void) | null = null;

export function stopLateScroll(): void {
  stopCurrent?.();
}

/**
 * Calls `scroll` before each paint until it returns true, the time is up, the visitor does
 * something, or {@link stopLateScroll} runs. Then it calls `stopped`. A new call stops the one
 * before it.
 *
 * It uses frames rather than observers, because images, fonts and styles make a page longer too,
 * and so does a named element that renders late.
 */
export function scrollOnceLoaded(scroll: () => boolean, stopped?: () => void): void {
  stopLateScroll();
  const listeners = new AbortController();
  const stop = () => {
    listeners.abort();
    stopCurrent = null;
    stopped?.();
  };
  let elapsed = 0;
  let last: number | undefined;
  const frame = (now: number) => {
    if (listeners.signal.aborted) {
      return;
    }
    // A hidden tab has no frames, and the time until it shows again doesn't count.
    elapsed += Math.min(now - (last ?? now), 100);
    last = now;
    if (scroll() || elapsed >= LATE_SCROLL_MS) {
      stop();
    } else {
      requestAnimationFrame(frame);
    }
  };
  stopCurrent = stop;
  for (const type of VISITOR_INPUT_EVENTS) {
    window.addEventListener(type, stop, { capture: true, passive: true, signal: listeners.signal });
  }
  requestAnimationFrame(frame);
}
