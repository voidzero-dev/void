/**
 * The two calls the Tier 2 routes make to the `InsightsScheduler` Durable
 * Object, without importing the Durable Object module itself (the dashboard
 * type-checks these routes through `api.ts`).
 */
import type { ApiEnv } from '../../env.ts';

const STATUS_TIMEOUT_MS = 2000;

type SchedulerEnv = Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER'>;

function stub(env: SchedulerEnv) {
  const namespace = env.INSIGHTS_SCHEDULER;
  return namespace ? namespace.get(namespace.idFromName('global')) : null;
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
    const response = await target.fetch('https://insights-scheduler/tier2', { method: 'POST' });
    await response.body?.cancel();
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
    const response = await target.fetch('https://insights-scheduler/status', {
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    const body = await response.json<{ shards?: unknown }>();
    return typeof body.shards === 'number' && Number.isInteger(body.shards) && body.shards > 0
      ? body.shards
      : 1;
  } catch {
    return 1;
  }
}
