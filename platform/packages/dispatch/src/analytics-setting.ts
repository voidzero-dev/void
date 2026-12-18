import { deadline, isolateCache, within } from '@void/deploy-core/async';
import { projectAnalyticsOffKey } from '@voidcloud/api/routing-records';

/**
 * How long a request waits for the KV answer before counting analytics as off.
 * A KV read normally answers in milliseconds, and a cold read well under a
 * second. The usage row can wait on this read from `ctx.waitUntil`, which
 * Workers cancels 30 seconds after the response, so the wait must end long
 * before that or the request's only usage row is lost.
 */
export const ANALYTICS_SETTING_DEADLINE_MS = 1000;

// How long an isolate trusts a project's analytics setting. The KV read below
// uses the same edge cache TTL, so turning analytics off takes effect within
// about a minute either way.
const SETTING_CACHE_BOUNDS = { max: 1024, ttlMs: 60_000 };
let settings = isolateCache<string, boolean>(SETTING_CACHE_BOUNDS);

/**
 * One request's view of the project's analytics setting. `enabled` is set as
 * soon as the value is known and never changes after. `done` never rejects
 * and settles within {@link ANALYTICS_SETTING_DEADLINE_MS}.
 */
export interface AnalyticsSettingRead {
  readonly enabled: boolean | undefined;
  readonly done: Promise<boolean>;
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
  let enabled: boolean | undefined;
  const signal = deadline(ANALYTICS_SETTING_DEADLINE_MS);
  const done = within(signal, () =>
    settings.get(
      projectId,
      async () => (await routing.get(projectAnalyticsOffKey(projectId), { cacheTtl: 60 })) === null,
    ),
  )
    .then(
      (value) => (enabled = value),
      (error: unknown) => {
        if (signal.aborted) {
          console.warn(
            `[analytics] setting read timed out project="${projectId}"; treating as off`,
          );
        } else {
          console.error(
            `[analytics] setting read failed project="${projectId}"; treating as off`,
            error,
          );
        }
        return (enabled = false);
      },
    )
    .finally(() => signal[Symbol.dispose]());
  return {
    get enabled() {
      return enabled;
    },
    done,
  };
}

/** Test hook: forget every cached setting. */
export function clearAnalyticsSettingCache(): void {
  settings = isolateCache(SETTING_CACHE_BOUNDS);
}
