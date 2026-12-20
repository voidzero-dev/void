/// <reference lib="dom" />

import type { LeaveAnswer } from './leave-confirmation.ts';

/**
 * Where a history entry sits, so the router can return to it after the browser has moved
 * away. The Navigation API names every entry. Browsers without it use the index the router
 * stores in the entries it writes, and an entry without one can't be returned to.
 */
export type HistoryEntryPosition = Readonly<{ key: string | null; index: number | null }>;

const INDEX_STATE = '__voidHistoryIndex';

// Safari before 26.2 and Firefox before 147 don't have it.
function navigationApi(): Navigation | undefined {
  return (window as { navigation?: Navigation }).navigation;
}

export function historyIndexState(index: number | null): Record<string, number> {
  return index === null ? {} : { [INDEX_STATE]: index };
}

export function currentHistoryEntry(): HistoryEntryPosition {
  const index = (history.state as Record<string, unknown> | null)?.[INDEX_STATE];
  return {
    key: navigationApi()?.currentEntry?.key ?? null,
    index: typeof index === 'number' ? index : null,
  };
}

export function isSameEntry(a: HistoryEntryPosition, b: HistoryEntryPosition): boolean {
  return a.key === null || b.key === null
    ? a.index !== null && a.index === b.index
    : a.key === b.key;
}

/** Starts moving to an entry. Returns false when it is the current one or can't be reached. */
function moveToHistoryEntry(entry: HistoryEntryPosition): boolean {
  const current = currentHistoryEntry();
  if (isSameEntry(current, entry)) {
    return false;
  }
  const navigation = navigationApi();
  if (navigation && entry.key !== null) {
    if (!navigation.entries().some(({ key }) => key === entry.key)) {
      return false;
    }
    const { committed, finished } = navigation.traverseTo(entry.key);
    // A newer navigation can interrupt this one; its own popstate is handled then.
    committed?.catch(() => {});
    finished?.catch(() => {});
    return true;
  }
  if (entry.index === null || current.index === null) {
    return false;
  }
  history.go(entry.index - current.index);
  return true;
}

/**
 * What to do with a `popstate`. 'held': nothing, because the browser is on its way back to the
 * page on screen or has just arrived there. 'confirmed': load the page, they chose to leave.
 */
export type HistoryArrival = 'held' | 'confirmed' | 'unguarded';

export type HistoryTraversalGuard = {
  /** Call first for each `popstate`. */
  arrive(url: string): HistoryArrival;
  /** Returns the address bar to the page on screen, for a traversal that is not completed. */
  returnToShownEntry(): Promise<void>;
  /** Moves to the entry they chose to leave for, or visits `url` when that entry is gone. */
  leaveFor(entry: HistoryEntryPosition, url: string): void;
  /** A new history entry cancels a move the browser has not finished, without a `popstate`. */
  interrupted(): void;
};

/**
 * Asks before Back and Forward replace the page. The browser moves before it says so, and
 * cancelling the move up front corrupts WebKit's history and works once per click in Chromium.
 * So this returns to the page on screen, asks there, and repeats the move if they leave.
 */
export function createHistoryTraversalGuard(options: {
  shownEntry(this: void): HistoryEntryPosition;
  mustAsk(this: void, url: string): boolean;
  confirmLeave(this: void): Promise<LeaveAnswer>;
  /** Called when a traversal is stopped, before the browser is back. */
  onHeld(this: void): void;
  /** Called when the browser is back at the page on screen. */
  onReturned(this: void): void;
  /** Visits a destination whose history entry is gone. */
  visit(this: void, url: string): void;
}): HistoryTraversalGuard {
  /** The way back to the page on screen, and what to ask about there. */
  let returning: {
    focused: Element | null;
    ask: (() => void) | undefined;
    waiting: Array<() => void>;
  } | null = null;
  let leavingFor: HistoryEntryPosition | null = null;
  // Firefox drops focus before `popstate` when the entry it moves to has a hash.
  let focusedBeforeMove: Element | null = null;
  navigationApi()?.addEventListener('navigate', (event) => {
    if (event.navigationType === 'traverse') {
      focusedBeforeMove = document.activeElement;
    }
  });

  function startReturn(ask?: () => void): boolean {
    const focused = focusedBeforeMove ?? document.activeElement;
    if (!moveToHistoryEntry(options.shownEntry())) {
      return false;
    }
    returning = returning
      ? { ...returning, ask: ask ?? returning.ask }
      : { focused, ask, waiting: [] };
    return true;
  }

  function endReturn(): void {
    const waiting = returning?.waiting ?? [];
    returning = null;
    for (const resolve of waiting) {
      resolve();
    }
  }

  function leaveFor(entry: HistoryEntryPosition, url: string): void {
    if (moveToHistoryEntry(entry)) {
      leavingFor = entry;
    } else {
      options.visit(url);
    }
  }

  async function ask(target: HistoryEntryPosition, url: string): Promise<void> {
    if ((await options.confirmLeave()) === 'leave') {
      leaveFor(target, url);
    }
  }

  function arrive(url: string): HistoryArrival {
    const arrived = currentHistoryEntry();
    const confirmed = leavingFor !== null && isSameEntry(arrived, leavingFor);
    leavingFor = null;
    if (confirmed) {
      return 'confirmed';
    }
    // App code can replace the state of the entry on screen, and the index with it.
    const unmarked = arrived.key === null && arrived.index === null;
    if (returning && (unmarked || isSameEntry(arrived, options.shownEntry()))) {
      const { focused, ask: askAgain } = returning;
      if (focused instanceof HTMLElement && document.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
      options.onReturned();
      endReturn();
      askAgain?.();
      return 'held';
    }
    // Another Back can arrive before the return does. The latest destination wins.
    if (options.mustAsk(url) && startReturn(() => void ask(arrived, url))) {
      options.onHeld();
      return 'held';
    }
    endReturn();
    return 'unguarded';
  }

  return {
    arrive(url) {
      const arrival = arrive(url);
      focusedBeforeMove = null;
      return arrival;
    },
    leaveFor,
    interrupted() {
      leavingFor = null;
      endReturn();
    },
    returnToShownEntry() {
      if (!startReturn()) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        returning?.waiting.push(resolve);
      });
    },
  };
}
