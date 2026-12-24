/// <reference lib="dom" />

import type { LeaveConsent } from './leave-confirmation.ts';

/**
 * An entry's place among the entries the router wrote one after another. An entry without a
 * place, such as one from an older release, starts a new run. Distances are known only within
 * a run, since the router can't tell what lies between two.
 */
export type HistoryPlace = Readonly<{ run: string; index: number }>;

/**
 * Where a history entry sits, so the router can return to it after the browser has moved
 * away. The Navigation API names every entry. Browsers without it use the place the router
 * stores in the entries it writes, and an entry from another run can't be returned to.
 */
export type HistoryEntryPosition = Readonly<{ key: string | null; place: HistoryPlace | null }>;

const PLACE_STATE = '__voidHistoryPlace';

// Safari before 26.2 and Firefox before 147 don't have it.
function navigationApi(): Navigation | undefined {
  return (window as { navigation?: Navigation }).navigation;
}

export function startHistoryRun(): HistoryPlace {
  return { run: crypto.getRandomValues(new Uint32Array(2)).join('-'), index: 0 };
}

type HistoryPlaceState = Readonly<{ [PLACE_STATE]: HistoryPlace }>;

export function historyPlaceState(place: HistoryPlace): HistoryPlaceState {
  return { [PLACE_STATE]: place };
}

export function currentHistoryEntry(): HistoryEntryPosition {
  const place = (history.state as Partial<HistoryPlaceState> | null)?.[PLACE_STATE];
  return { key: navigationApi()?.currentEntry?.key ?? null, place: place ?? null };
}

/** How far `to` is from `from`, or null when they aren't from the same run. */
function historyDistance(from: HistoryPlace | null, to: HistoryPlace | null): number | null {
  return from && to && from.run === to.run ? to.index - from.index : null;
}

export function isSameEntry(a: HistoryEntryPosition, b: HistoryEntryPosition): boolean {
  return a.key === null || b.key === null
    ? historyDistance(a.place, b.place) === 0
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
  const distance = historyDistance(current.place, entry.place);
  if (distance === null) {
    return false;
  }
  history.go(distance);
  return true;
}

/**
 * What to do with a `popstate`. 'held': nothing, because the browser is on its way back to the
 * page on screen or has just arrived there. Consent: load the page they chose to leave for.
 */
export type HistoryArrival = 'held' | 'unguarded' | LeaveConsent;

export type HistoryTraversalGuard = {
  /** Call first for each `popstate`. */
  arrive(url: string): HistoryArrival;
  /** Returns the address bar to the page on screen, for a traversal that is not completed. */
  returnToShownEntry(): Promise<void>;
  /** Moves to the entry they chose to leave for, or visits `url` when that entry is gone. */
  leaveFor(entry: HistoryEntryPosition, url: string, consent: LeaveConsent): void;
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
  askToLeave(this: void): Promise<LeaveConsent | null>;
  /** Called when a traversal is stopped, before the browser is back. */
  onHeld(this: void): void;
  /** Called when the browser is back at the page on screen. */
  onReturned(this: void): void;
  /** Visits a destination whose history entry is gone. */
  visit(this: void, url: string, consent: LeaveConsent): void;
}): HistoryTraversalGuard {
  /** The way back to the page on screen, and what to ask about there. */
  let returning: {
    focused: Element | null;
    ask: (() => void) | undefined;
    waiting: Array<() => void>;
  } | null = null;
  let leavingFor: { entry: HistoryEntryPosition; consent: LeaveConsent } | null = null;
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

  function leaveFor(entry: HistoryEntryPosition, url: string, consent: LeaveConsent): void {
    if (moveToHistoryEntry(entry)) {
      leavingFor = { entry, consent };
    } else {
      options.visit(url, consent);
    }
  }

  async function ask(target: HistoryEntryPosition, url: string): Promise<void> {
    const consent = await options.askToLeave();
    if (consent) {
      leaveFor(target, url, consent);
    }
  }

  function arrive(url: string): HistoryArrival {
    const arrived = currentHistoryEntry();
    const leaving = leavingFor;
    leavingFor = null;
    if (leaving && isSameEntry(arrived, leaving.entry)) {
      return leaving.consent;
    }
    // App code can replace the state of the entry on screen, and the place with it.
    const unmarked = arrived.key === null && arrived.place === null;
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
