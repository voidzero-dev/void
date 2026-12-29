import { within } from '@void/deploy-core/async';
import type { PrefetchOptions } from './navigation-engine.ts';

export type PrefetchPriority = 'intent' | 'background';

export type SchedulePrefetch = (
  url: string,
  options: PrefetchOptions,
  priority: PrefetchPriority,
  onStart?: (started: boolean) => void,
) => (() => void) | undefined;

type Interest = {
  options: PrefetchOptions;
  priority: PrefetchPriority;
  onStart?: (started: boolean) => void;
};

type PrefetchScheduler = {
  schedule: SchedulePrefetch;
  pause(): () => void;
};

const MAX_ACTIVE_PREFETCHES = 2;
const PREFETCH_TIMEOUT_MS = 5000;

export type AutomaticPrefetch = {
  controller: AbortController | undefined;
  hook?: Promise<void> | undefined;
  canReuse?: (() => boolean) | undefined;
};

type NetworkConnection = { saveData?: boolean; effectiveType?: string };

/** Read the current connection each time because it can change while work is queued. */
export function isConstrainedConnection(): boolean {
  const connection = (navigator as typeof navigator & { connection?: NetworkConnection })
    .connection;
  return (
    connection?.saveData === true ||
    connection?.effectiveType === '2g' ||
    connection?.effectiveType === 'slow-2g'
  );
}

export function createPrefetchScheduler(
  prefetch: (url: string, options: PrefetchOptions, work: AutomaticPrefetch) => Promise<unknown>,
  canPrefetch: (url: string) => boolean,
): PrefetchScheduler {
  const queued = new Map<string, Set<Interest>>();
  const intent = new Map<string, Set<Interest>>();
  // A retry can overlap the invalidated request. Count each until it finishes.
  const active = new Map<AutomaticPrefetch, string>();
  let backgroundActive = false;
  let pendingVisits = 0;

  function deleteQueued(url: string) {
    queued.delete(url);
    intent.delete(url);
  }

  async function run(url: string, interests: Set<Interest>, background: boolean) {
    const work: AutomaticPrefetch = { controller: new AbortController() };
    active.set(work, url);
    try {
      const [first] = interests;
      const started = canPrefetch(url);
      for (const interest of interests) {
        interest.onStart?.(started);
      }
      if (started) {
        await within({ ms: PREFETCH_TIMEOUT_MS }, (signal) => {
          // An explicit caller can take ownership before the deadline.
          signal.addEventListener('abort', () => work.controller?.abort(), { once: true });
          return prefetch(url, first.options, work);
        });
      }
    } catch {
      // Speculation is best-effort. Always make the slot available again.
    } finally {
      active.delete(work);
      if (background) {
        backgroundActive = false;
      }
      queueMicrotask(drain);
    }
  }

  function drain() {
    while (pendingVisits === 0 && active.size < MAX_ACTIVE_PREFETCHES) {
      const nextIntent = intent.entries().next().value;
      // Leave room for an interaction even when the background queue is full.
      const entry = nextIntent ?? (backgroundActive ? undefined : queued.entries().next().value);
      if (!entry) {
        return;
      }
      const [url, interests] = entry;
      deleteQueued(url);
      if (!nextIntent) {
        backgroundActive = true;
      }
      void run(url, interests, !nextIntent);
    }
  }

  const schedule: SchedulePrefetch = (url, options, priority, onStart) => {
    for (const [work, destination] of active) {
      if (destination === url && work.canReuse?.() !== false) {
        onStart?.(true);
        return;
      }
    }
    let interests = queued.get(url);
    if (!interests) {
      interests = new Set();
      queued.set(url, interests);
    }
    if (priority === 'intent') {
      intent.set(url, interests);
    }
    const interest = { options, priority, onStart };
    interests.add(interest);
    drain();
    if (queued.get(url) !== interests) {
      return;
    }
    return () => {
      interests.delete(interest);
      if (priority === 'intent' && intent.get(url) === interests) {
        for (const pending of interests) {
          if (pending.priority === 'intent') {
            return;
          }
        }
        intent.delete(url);
      }
      if (queued.get(url) === interests && interests.size === 0) {
        queued.delete(url);
      }
    };
  };

  return {
    schedule,
    pause() {
      pendingVisits++;
      return () => {
        pendingVisits--;
        if (pendingVisits === 0) {
          queueMicrotask(drain);
        }
      };
    },
  };
}
