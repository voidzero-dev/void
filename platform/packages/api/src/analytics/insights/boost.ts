/**
 * Deploy boost (design doc 0101 "scheduler"): when a production deploy goes
 * live, the Errors and Performance path lists of that project refresh every
 * 15 minutes for 2 hours. Paid hosted plans and self-hosted installs get it;
 * the scheduler admits at most 2 boosts per owner per hour and spends at most
 * `boostCap` calls per window on them.
 */
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { tier2CapsFor } from '../custom-reports/caps.ts';
import { boundedSchedulerCall } from '../custom-reports/scheduler-client.ts';
import { isSelfHostedPlatform } from './capacity.ts';
import { insightsScheduler } from './scheduler.ts';
import type { BoostDecision } from './scheduler.ts';

/**
 * The `boost` field of the owner's plan in 'plans:insights-caps'. By default
 * hosted free plans have no boost; every other plan and self-hosted installs do.
 */
export function deployBoostAllowed(
  plan: string,
  selfHosted: boolean,
  storedCaps: unknown = null,
): boolean {
  return tier2CapsFor(storedCaps, plan, selfHosted).boost;
}

/**
 * Asks the scheduler for a boost of `projectId`. Best effort: a missing
 * binding, a free plan, any failure or a scheduler slower than 2 s only skips
 * the boost, so a deploy never waits long on Insights.
 */
export async function requestInsightsDeployBoost(
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER' | 'PLATFORM_INSTALLATION_ID'>,
  db: DbOrTx,
  projectId: string,
): Promise<BoostDecision | null> {
  const stub = insightsScheduler(env);
  if (!stub) {
    return null;
  }
  try {
    const result = await db.execute<{ owner_id: string; plan: string; caps: unknown }>(sql`
      SELECT u.id AS owner_id, u.plan, s.value AS caps FROM projects p JOIN users u ON u.id = p.user_id
      LEFT JOIN platform_settings s ON s.key = 'plans:insights-caps'
      WHERE p.id = ${projectId}`);
    const owner = result.rows[0];
    if (!owner || !deployBoostAllowed(owner.plan, isSelfHostedPlatform(env), owner.caps)) {
      return null;
    }
    const decision = await boundedSchedulerCall(async (signal) => {
      const response = await stub.fetch('https://insights-scheduler/boost', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, ownerId: owner.owner_id }),
        signal,
      });
      return response.json<BoostDecision>();
    });
    if (decision === null) {
      console.warn('[insights] deploy boost request timed out', { projectId });
    }
    return decision;
  } catch (error) {
    console.warn('[insights] deploy boost request failed', { projectId, error });
    return null;
  }
}
