import { currentHistoryEntry, historyPlaceState, startHistoryRun } from './history-entry.ts';
import type { HistoryEntryPosition, HistoryPlace } from './history-entry.ts';

/** Names an element whose scroll Void keeps with the window's: `<main data-void-scroll="main">`. */
const SCROLL_ELEMENT_ATTRIBUTE = 'data-void-scroll';

/** The window's position and those of the named elements, as `[name, left, top]`. */
export type ScrollPosition = {
  x: number;
  y: number;
  elements?: ReadonlyArray<readonly [name: string, left: number, top: number]> | undefined;
};

function namedScrollElements(): Array<readonly [name: string, element: Element]> {
  return Array.from(
    document.querySelectorAll(`[${SCROLL_ELEMENT_ATTRIBUTE}]`),
    (element) => [element.getAttribute(SCROLL_ELEMENT_ATTRIBUTE) ?? '', element] as const,
  );
}

function elementPositions(elements: ReturnType<typeof namedScrollElements>) {
  return elements.map(([name, element]) => [name, element.scrollLeft, element.scrollTop] as const);
}

function currentPosition(): ScrollPosition {
  const elements = elementPositions(namedScrollElements());
  return {
    x: window.scrollX,
    y: window.scrollY,
    ...(elements.length > 0 ? { elements } : {}),
  };
}

/** Whether nothing Void restores has scrolled. */
export function isUnscrolled(): boolean {
  const { x, y, elements = [] } = currentPosition();
  return x === 0 && y === 0 && elements.every(([, left, top]) => left === 0 && top === 0);
}

/**
 * Moves the window and the named elements to a saved position. An element without one starts at
 * the top. With `scroll-behavior: smooth` this would animate, and leaving meanwhile would save a
 * place on the way.
 */
export function scrollToSaved({ x, y, elements = [] }: ScrollPosition): void {
  window.scrollTo({ left: x, top: y, behavior: 'instant' });
  const positions = new Map(elements.map(([name, left, top]) => [name, { left, top }]));
  for (const [name, element] of namedScrollElements()) {
    element.scrollTo({ left: 0, top: 0, ...positions.get(name), behavior: 'instant' });
  }
}

export function scrollNamedElementsToTop(): void {
  for (const [, element] of namedScrollElements()) {
    element.scrollTo({ left: 0, top: 0 });
  }
}

/**
 * For a visit that keeps scroll. The window keeps its position whatever the next page renders,
 * but an element the page replaces starts over. Call this right before the page renders. The
 * returned function restores a new or renamed element using the saved history position
 * when available, otherwise the position of the element it replaced.
 */
export function keepNamedElementScroll(saved?: ScrollPosition['elements']): () => void {
  const departing = namedScrollElements();
  const elements = new Map(departing.map(([name, element]) => [element, name]));
  const positions = new Map(
    (saved ?? elementPositions(departing)).map(([name, left, top]) => [name, { left, top }]),
  );
  return () => {
    for (const [name, element] of namedScrollElements()) {
      const position = positions.get(name);
      if (position && elements.get(element) !== name) {
        element.scrollTo({ ...position, behavior: 'instant' });
      }
    }
  };
}

/**
 * A saved position, or 'reset' when restoration is off and the entry was shown before:
 * it scrolls to its hash target or the top, like a new visit. `null` means the entry has
 * no saved position.
 */
export type RestoredScroll = ScrollPosition | 'reset' | null;
type HistoryState = { __voidScrollKey?: unknown; scrollX?: unknown; scrollY?: unknown } | null;
type ScrollRestoration = {
  readonly ready: boolean;
  /** The scroll key of the history entry the page on screen occupies, once one is written. */
  readonly currentKey: string | null;
  /** Where that entry sits, to return to it after the browser has moved to another. */
  readonly shownEntry: HistoryEntryPosition;
  /** The entry the browser moved to on the last pop, until the page for it commits. */
  readonly incomingKey: string | null;
  /** Whether that entry came from a fresh fragment navigation on the visible page. */
  readonly incomingFragment: boolean;
  start(): RestoredScroll;
  save(): void;
  writeHistory(url: string, replace: boolean): void;
  commit(): void;
  pop(state: unknown): RestoredScroll;
  /** The browser is back at the page on screen, whose entry app code may have rewritten. */
  returned(): void;
};

const STORAGE_PREFIX = 'void:scroll:';

function readKey(state: unknown): string | null {
  const key = (state as HistoryState)?.__voidScrollKey;
  return typeof key === 'string' ? key : null;
}

function readPosition(value: unknown): ScrollPosition | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const { x, y } = value as { x?: unknown; y?: unknown };
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
    ? { x, y }
    : null;
}

function newKey(): string {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}

/**
 * Whether this document was loaded by reload or back/forward. It covers an entry the
 * client never keyed, such as a page reloaded before its client script ran.
 */
function revisitedDocument(): boolean {
  try {
    const type = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming)
      ?.type;
    return type === 'reload' || type === 'back_forward';
  } catch {
    return false;
  }
}

function currentUrl(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

/** Whether the address bar differs from `url` in its fragment alone. */
function isFragmentOf(url: string): boolean {
  return currentUrl().split('#', 1)[0] === url.split('#', 1)[0];
}

/**
 * Positions belong to the rendered entry, even after the browser starts a traversal.
 * With `restore` off, entries keep their keys but no position is saved, and an entry
 * shown before returns 'reset', so back/forward and reload scroll like a new visit.
 */
export function createScrollRestoration(restore = true): ScrollRestoration {
  const positions = new Map<string, ScrollPosition>();
  let renderedKey: string | null = null;
  /**
   * The place of the entry in the address bar, which is ahead of `shownEntry` after a pop. App
   * code can clear the copy in `history.state`.
   */
  let currentPlace = startHistoryRun();
  let shownEntry: HistoryEntryPosition = { key: null, place: currentPlace };
  let incomingKey: string | null = null;
  let incomingFragment = false;
  let renderedUrl = currentUrl();
  let ready = false;

  function read(key: string | null): ScrollPosition | null {
    if (!key) {
      return null;
    }
    const position = positions.get(key);
    if (position) {
      return position;
    }
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(STORAGE_PREFIX + key) || 'null',
      ) as ScrollPosition | null;
      const position = readPosition(saved);
      if (position) {
        return { ...position, elements: saved?.elements };
      }
    } catch {
      // Same-document restoration still works when session storage is unavailable.
    }
    return null;
  }

  function nextPlace(): HistoryPlace {
    return { ...currentPlace, index: currentPlace.index + 1 };
  }

  function showCurrentEntry(): void {
    shownEntry = { ...currentHistoryEntry(), place: currentPlace };
  }

  function save(): void {
    if (!restore || !ready || !renderedKey) {
      return;
    }
    const position = currentPosition();
    positions.set(renderedKey, position);
    try {
      sessionStorage.setItem(STORAGE_PREFIX + renderedKey, JSON.stringify(position));
    } catch {
      // Keep the in-memory position for the lifetime of this document.
    }
  }

  function returned(): void {
    if (readKey(history.state) !== renderedKey) {
      history.replaceState(
        {
          ...(history.state as HistoryState),
          __voidScrollKey: renderedKey,
          ...historyPlaceState(shownEntry.place ?? currentPlace),
        },
        '',
      );
    }
    incomingKey = null;
    incomingFragment = false;
    currentPlace = shownEntry.place ?? currentPlace;
    showCurrentEntry();
  }

  return {
    get ready() {
      return ready;
    },

    get currentKey() {
      return renderedKey;
    },

    get shownEntry() {
      return shownEntry;
    },

    get incomingKey() {
      return incomingKey;
    },

    get incomingFragment() {
      return incomingFragment;
    },

    start(): RestoredScroll {
      renderedKey = readKey(history.state);
      const returning = renderedKey !== null;
      const { place } = currentHistoryEntry();
      currentPlace = place ?? currentPlace;
      if (!renderedKey || !place) {
        renderedKey ??= newKey();
        history.replaceState(
          {
            ...(history.state as HistoryState),
            __voidScrollKey: renderedKey,
            ...historyPlaceState(currentPlace),
          },
          '',
        );
      }
      showCurrentEntry();
      history.scrollRestoration = 'manual';
      // Do not mutate history here: WebKit can already expose the incoming entry.
      window.addEventListener('pagehide', save);
      if (!restore) {
        return returning || revisitedDocument() ? 'reset' : null;
      }
      return read(renderedKey);
    },

    save,

    writeHistory(url: string, replace: boolean): void {
      // A replaced entry keeps its key: its position is saved again when it is left.
      const key = (replace ? readKey(history.state) : null) ?? newKey();
      const place = replace ? currentPlace : nextPlace();
      const state = {
        ...(replace ? (history.state as HistoryState) : {}),
        __voidScrollKey: key,
        ...historyPlaceState(place),
      };
      if (replace) {
        history.replaceState(state, '', url);
      } else {
        history.pushState(state, '', url);
      }
      // Only once the entry exists: if the write throws, positions keep the current entry's key.
      renderedKey = key;
      currentPlace = place;
      showCurrentEntry();
    },

    commit(): void {
      incomingKey = null;
      incomingFragment = false;
      renderedKey = readKey(history.state) ?? renderedKey;
      showCurrentEntry();
      renderedUrl = currentUrl();
      ready = true;
    },

    returned,

    pop(rawState: unknown): RestoredScroll {
      save();
      const state = rawState as HistoryState;
      let key = readKey(state);
      const { key: shownKey } = shownEntry;
      if (key === null && shownKey !== null && currentHistoryEntry().key === shownKey) {
        // A link to the hash already in the address bar clears the state of the entry on screen.
        // An entry the app added at the same address has another key. Browsers without the
        // Navigation API can't tell the two apart, so both load the page there.
        returned();
        return null;
      }
      const returning = key !== null;
      // A fresh fragment entry can arrive with no state or with the previous entry's
      // copied state. Give it its own identity before the adapter commits it.
      const newFragment = (key === null || key === renderedKey) && currentUrl() !== renderedUrl;
      const { place } = currentHistoryEntry();
      currentPlace =
        newFragment && isFragmentOf(renderedUrl) ? nextPlace() : (place ?? startHistoryRun());
      if (!key || !place || newFragment) {
        if (!key || newFragment) {
          key = newKey();
        }
        history.replaceState(
          {
            ...state,
            __voidScrollKey: key,
            ...historyPlaceState(currentPlace),
          },
          '',
        );
      }
      // Positions stay with the rendered entry until the page for this one commits.
      incomingKey = key;
      incomingFragment = newFragment;
      if (newFragment) {
        return null;
      }
      if (!restore) {
        return returning ? 'reset' : null;
      }
      return read(key) ?? readPosition({ x: state?.scrollX, y: state?.scrollY });
    },
  };
}
