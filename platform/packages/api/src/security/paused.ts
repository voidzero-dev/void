import type { ApiEnv } from '../env.ts';
import { platformDisabled } from '../platform-gate.ts';

/**
 * The same stop as the cron (`index.ts`): a disabled or staged platform starts no
 * scan and changes no Access. Queued work and open public requests wait until it is
 * enabled; the hourly re-check judges them then.
 */
export async function securityWorkPaused(env: ApiEnv['Bindings']): Promise<boolean> {
  return (
    env.PLATFORM_TRAFFIC_STATE === 'staging' ||
    env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
    (await platformDisabled(env))
  );
}
