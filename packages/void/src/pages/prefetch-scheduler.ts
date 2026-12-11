import type { PrefetchOptions } from './prefetch.ts';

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
  pause(id: number): void;
  startRender(this: void, id: number): void;
  finishRender(this: void, id: number, options?: { releaseNavigation?: boolean }): void;
};

const MAX_ACTIVE_PREFETCHES = 2;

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
  prefetch: (url: string, options: PrefetchOptions) => Promise<unknown>,
  canPrefetch: (url: string) => boolean,
): PrefetchScheduler {
  const queued = new Map<string, Set<Interest>>();
  const intent = new Map<string, Set<Interest>>();
  const active = new Set<string>();
  const rendering = new Set<number>();
  let backgroundActive = false;
  let navigationId: number | undefined;

  function deleteQueued(url: string) {
    queued.delete(url);
    intent.delete(url);
  }

  async function run(url: string, interests: Set<Interest>, background: boolean) {
    try {
      const [first] = interests;
      const started = canPrefetch(url);
      for (const interest of interests) {
        interest.onStart?.(started);
      }
      if (started) {
        await prefetch(url, first.options);
      }
    } catch {
      // Speculation is best-effort. Always make the slot available again.
    } finally {
      active.delete(url);
      if (background) {
        backgroundActive = false;
      }
      queueMicrotask(drain);
    }
  }

  function drain() {
    while (
      navigationId === undefined &&
      rendering.size === 0 &&
      active.size < MAX_ACTIVE_PREFETCHES
    ) {
      const nextIntent = intent.entries().next().value;
      // Leave room for an interaction even when the background queue is full.
      const entry = nextIntent ?? (backgroundActive ? undefined : queued.entries().next().value);
      if (!entry) {
        return;
      }
      const [url, interests] = entry;
      deleteQueued(url);
      active.add(url);
      if (!nextIntent) {
        backgroundActive = true;
      }
      void run(url, interests, !nextIntent);
    }
  }

  const schedule: SchedulePrefetch = (url, options, priority, onStart) => {
    if (active.has(url)) {
      onStart?.(true);
      return;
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
      if (
        priority === 'intent' &&
        intent.get(url) === interests &&
        !Array.from(interests).some((pending) => pending.priority === 'intent')
      ) {
        intent.delete(url);
      }
      if (queued.get(url) === interests && interests.size === 0) {
        queued.delete(url);
      }
    };
  };

  return {
    schedule,
    pause(id: number) {
      navigationId = id;
    },
    startRender(id: number) {
      rendering.add(id);
    },
    finishRender(id: number, { releaseNavigation = true } = {}) {
      rendering.delete(id);
      // A renderer may acknowledge a newer DOM update that superseded this visit.
      if (releaseNavigation && navigationId !== undefined && navigationId <= id) {
        navigationId = undefined;
      }
      if (navigationId === undefined && rendering.size === 0) {
        // A superseding visit can pause again before any queued work starts.
        queueMicrotask(drain);
      }
    },
  };
}
