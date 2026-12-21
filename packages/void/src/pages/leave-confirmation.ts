/// <reference lib="dom" />

/** What `useConfirmLeave()` returns in every adapter. */
export type LeaveConfirmation = {
  /** A visit is waiting for an answer: show your question. */
  readonly asking: boolean;
  /** Continue the visit that was stopped. */
  leave(this: void): void;
  /** Cancel it and keep the page as it is. */
  stay(this: void): void;
};

/** One `useConfirmLeave()` call. Adapters mount it with their component. */
export type LeaveGuard = {
  isAsking(this: void): boolean;
  subscribe(this: void, listener: () => void): () => void;
  mount(this: void): void;
  /** `hasChanges` may have a new answer, which turns the browser's own prompt on or off. */
  update(this: void): void;
  unmount(this: void): void;
} & Pick<LeaveConfirmation, 'leave' | 'stay'>;

/**
 * The changes someone chose to leave behind. More edits to them are covered. Changes made in
 * another form are not, nor changes to one that was saved or cleared in between.
 */
export type LeaveConsent = ReadonlySet<UnsavedChanges>;

/** One guard's changes, from when it gets them until it has none. */
type UnsavedChanges = object;

/**
 * How a visit's question ended: with consent to leave, or 'stay'. 'dropped' is no answer: a newer visit took the question over,
 * or the component that asked is gone, with its page or without it.
 */
export type LeaveAnswer = LeaveConsent | 'stay' | 'dropped';

type MountedGuard = {
  hasChanges(this: void): boolean;
  changes: UnsavedChanges;
  setAsking(asking: boolean): void;
};

// One page is on screen per document, so its guards live here, where the router, `Link` and
// island forms can all reach them.
const mounted = new Set<MountedGuard>();
/** The guard whose question is open. */
let asked: MountedGuard | null = null;
/** What the open question's visit may already leave behind. */
let agreed = new Set<UnsavedChanges>();
/** Answers the visit that waits. The latest visit replaces an earlier one. */
let answer: ((answer: LeaveAnswer) => void) | null = null;

const changeListeners = new Set<() => void>();

/** Whether the page on screen can have unsaved changes at all. */
export function hasLeaveGuards(): boolean {
  return mounted.size > 0;
}

/** Calls `listener` when the page has unsaved changes after an edit, until the returned stop. */
export function onUnsavedChanges(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function nextToAsk(consent?: LeaveConsent): MountedGuard | undefined {
  for (const guard of mounted) {
    if (guard.hasChanges() && !consent?.has(guard.changes)) {
      return guard;
    }
  }
  return undefined;
}

/** Whether the page has unsaved changes that `consent` doesn't cover. */
export function hasUnsavedChanges(consent?: LeaveConsent): boolean {
  return nextToAsk(consent) !== undefined;
}

export function isConfirmingLeave(): boolean {
  return answer !== null;
}

/** Asks about all changes `consent` doesn't cover, one guard at a time. All must agree. */
export function confirmLeave(consent?: LeaveConsent): Promise<LeaveAnswer> {
  answer?.('dropped');
  return new Promise((resolve) => {
    answer = resolve;
    for (const changes of consent ?? []) {
      agreed.add(changes);
    }
    if (!asked) {
      askNext();
    }
  });
}

function show(guard: MountedGuard | null): void {
  const previous = asked;
  asked = guard;
  previous?.setAsking(false);
  guard?.setAsking(true);
}

function askNext(): void {
  const guard = nextToAsk(agreed);
  if (guard) {
    show(guard);
  } else {
    finish(agreed);
  }
}

function finish(result: LeaveAnswer): void {
  const resolve = answer;
  answer = null;
  agreed = new Set();
  show(null);
  resolve?.(result);
}

function changesUpdated(): void {
  syncUnloadPrompt();
  if (hasUnsavedChanges()) {
    for (const listener of changeListeners) {
      listener();
    }
  }
}

export function createLeaveGuard(hasChanges: () => boolean): LeaveGuard {
  const listeners = new Set<() => void>();
  let asking = false;
  const guard: MountedGuard = {
    hasChanges,
    changes: {},
    setAsking(next) {
      asking = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
  return {
    isAsking: () => asking,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    mount() {
      mounted.add(guard);
      changesUpdated();
    },
    update() {
      if (!hasChanges()) {
        guard.changes = {};
      }
      changesUpdated();
    },
    unmount() {
      // Solid also cleans up on the server, where the guard never mounted.
      if (!mounted.delete(guard)) {
        return;
      }
      guard.changes = {};
      syncUnloadPrompt();
      if (asked === guard) {
        finish('dropped');
      }
    },
    leave() {
      if (asked === guard) {
        agreed.add(guard.changes);
        askNext();
      }
    },
    stay() {
      if (asked === guard) {
        finish('stay');
      }
    },
  };
}

// --- The browser's own prompt ---

/** Set for a document load that was already confirmed or that finishes a save. */
let unloadConfirmed = false;

/** Lets the document load that follows go ahead without the browser asking. */
export function allowUnload(): void {
  // Without changes nothing would ask, and nothing would clear this before a later unload.
  unloadConfirmed = hasUnsavedChanges();
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
  // The load may leave this page open, such as a download, so it covers one unload only.
  if (unloadConfirmed) {
    unloadConfirmed = false;
    return;
  }
  if (hasUnsavedChanges()) {
    event.preventDefault();
    // Chrome before 119 asks only when this is set.
    event.returnValue = true;
  }
}

function onPageHide(): void {
  // WebKit can leave for another site without `beforeunload`, then restore this page on Back.
  unloadConfirmed = false;
}

/** Listens only while there are changes: a listener can keep a page out of the back/forward cache. */
function syncUnloadPrompt(): void {
  if (hasUnsavedChanges()) {
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
  } else {
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('pagehide', onPageHide);
  }
}
