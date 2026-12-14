/**
 * The two calls the Tier 2 routes make to the `InsightsScheduler` Durable
 * Object, without importing the Durable Object module itself (the dashboard
 * type-checks these routes through `api.ts`).
 */
import type { ApiEnv } from '../../env.ts';

/** Every call from a route or a deploy to the scheduler gives up after this. */
export const SCHEDULER_CALL_TIMEOUT_MS = 2000;

type SchedulerEnv = Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>;

function stub(env: SchedulerEnv) {
  const namespace = env.INSIGHTS_SCHEDULER;
  return namespace ? namespace.get(namespace.idFromName('global')) : null;
}

/**
 * Runs one call to the scheduler with a time limit, so a slow or busy Durable
 * Object never holds up a route or a deploy. `null` after the limit; the
 * signal also cancels the request.
 */
export async function boundedSchedulerCall<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = SCHEDULER_CALL_TIMEOUT_MS,
): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error('scheduler call timed out'));
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tells the scheduler that Tier 2 work changed (a submit, an approval, a
 * resume), so its next tick reads the due reports. Best effort.
 */
export async function pokeTier2(env: SchedulerEnv): Promise<void> {
  const target = stub(env);
  if (!target) {
    return;
  }
  try {
    const done = await boundedSchedulerCall(async (signal) => {
      const response = await target.fetch('https://insights-scheduler/tier2', {
        method: 'POST',
        signal,
      });
      await response.body?.cancel();
      return true;
    });
    if (done === null) {
      console.warn('[insights] Tier 2 poke timed out');
    }
  } catch (error) {
    console.warn('[insights] Tier 2 poke failed', error);
  }
}

/** Shards the scheduler holds now, or 1 when it cannot be asked. */
export async function schedulerShards(env: SchedulerEnv): Promise<number> {
  const target = stub(env);
  if (!target) {
    return 1;
  }
  try {
    const body = await boundedSchedulerCall(async (signal) => {
      const response = await target.fetch('https://insights-scheduler/status', { signal });
      return response.json<{ shards?: unknown }>();
    });
    return body !== null &&
      typeof body.shards === 'number' &&
      Number.isInteger(body.shards) &&
      body.shards > 0
      ? body.shards
      : 1;
  } catch {
    return 1;
  }
}
