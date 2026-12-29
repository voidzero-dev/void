// The plugin entry loads this module with every `vp dev` and `vp build`, so it imports only types.
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';

/** The terminal spinner currently drawing on the last line, if any. */
let activeSpinner: SpinnerResult | undefined;

/**
 * Print persistent output while a spinner may be drawing on the current line. The spinner is
 * cleared first and redrawn below the output, so neither overwrites the other.
 */
export function printAboveSpinner(print: () => void): void {
  const current = activeSpinner;
  if (!current) {
    print();
    return;
  }
  current.pause();
  try {
    print();
  } finally {
    current.resume();
  }
}

/** Record which spinner is drawing so `printAboveSpinner` can move it out of the way. */
export function trackActiveSpinner(inner: SpinnerResult): SpinnerResult {
  const release = () => {
    if (activeSpinner === tracked) {
      activeSpinner = undefined;
    }
  };
  const tracked: SpinnerResult = {
    start(msg) {
      inner.start(msg);
      activeSpinner = tracked;
    },
    stop(msg) {
      release();
      inner.stop(msg);
    },
    cancel(msg) {
      release();
      inner.cancel(msg);
    },
    error(msg) {
      release();
      inner.error(msg);
    },
    clear() {
      release();
      inner.clear();
    },
    message(msg) {
      inner.message(msg);
    },
    pause() {
      inner.pause();
    },
    resume(msg) {
      inner.resume(msg);
    },
    get isCancelled() {
      return inner.isCancelled;
    },
  };
  return tracked;
}
