import { projectAnalyticsOffKey } from '@voidcloud/api/routing-records';

// How long an isolate trusts a project's analytics setting. The KV read below
// uses the same edge cache TTL, so turning analytics off takes effect within
// about a minute either way.
const CACHE_TTL_MS = 60_000;
const MAX_CACHED_PROJECTS = 1024;

/**
 * How long a request waits for the KV answer before counting analytics as off.
 * A KV read normally answers in milliseconds, and a cold read well under a
 * second. The usage row can wait on this read from `ctx.waitUntil`, which
 * Workers cancels 30 seconds after the response, so the wait must end long
 * before that or the request's only usage row is lost.
 */
export const ANALYTICS_SETTING_DEADLINE_MS = 1000;

// Plain values only: a Promise created by one request must not be awaited by
// another, because Workers ties I/O to the request that started it.
const cache = new Map<string, { enabled: boolean; expiresAt: number }>();

/**
 * One request's view of the project's analytics setting. `enabled` is set as
 * soon as the value is known (at once on a cache hit) and never changes after.
 * `done` never rejects and settles within {@link ANALYTICS_SETTING_DEADLINE_MS}.
 */
export interface AnalyticsSettingRead {
  readonly enabled: boolean | undefined;
  readonly done: Promise<boolean>;
}

function remember(projectId: string, enabled: boolean, now: number): void {
  cache.delete(projectId);
  if (cache.size >= MAX_CACHED_PROJECTS) {
    // Map keeps insertion order, so the first key is the oldest entry.
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
  cache.set(projectId, { enabled, expiresAt: now + CACHE_TTL_MS });
}

/**
 * Start reading whether visit analytics is on for `projectId`.
 *
 * The `project-analytics-off:<id>` ROUTING key is present only while the
 * project has turned analytics off. A failed read, or one still pending at the
 * deadline, counts as off and is not cached: the usage row is still written,
 * only without page-view fields, so billing never depends on this read. A KV
 * answer that arrives after the deadline is still cached for later requests.
 */
export function readAnalyticsSetting(
  routing: KVNamespace,
  projectId: string,
): AnalyticsSettingRead {
  const now = Date.now();
  const cached = cache.get(projectId);
  if (cached && cached.expiresAt > now) {
    return { enabled: cached.enabled, done: Promise.resolve(cached.enabled) };
  }

  let enabled: boolean | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const done = new Promise<boolean>((resolve) => {
    // The first of the KV answer and the deadline wins; later calls do nothing.
    const settle = (value: boolean) => {
      if (enabled !== undefined) {
        return;
      }
      enabled = value;
      clearTimeout(timer);
      resolve(value);
    };
    // `settle` clears this timer, so it only fires while the read is pending.
    timer = setTimeout(() => {
      console.warn(`[analytics] setting read timed out project="${projectId}"; treating as off`);
      settle(false);
    }, ANALYTICS_SETTING_DEADLINE_MS);
    void (async () => {
      try {
        const marker = await routing.get(projectAnalyticsOffKey(projectId), { cacheTtl: 60 });
        remember(projectId, marker === null, Date.now());
        settle(marker === null);
      } catch (error) {
        console.error(
          `[analytics] setting read failed project="${projectId}"; treating as off`,
          error,
        );
        settle(false);
      }
    })();
  });
  return {
    get enabled() {
      return enabled;
    },
    done,
  };
}

/** Test hook: forget every cached setting. */
export function clearAnalyticsSettingCache(): void {
  cache.clear();
}
