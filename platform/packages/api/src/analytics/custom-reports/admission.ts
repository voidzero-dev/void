/**
 * Admission inputs the API reads at approve and resume time: the owner's
 * caps, the platform capacity and the Insights calls planned in each tick of a
 * day (from the scheduler's shard count, or 1 shard without the scheduler).
 */
import type { DbOrTx } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { isSelfHostedPlatform, readInsightsCapacity } from '../insights/capacity.ts';
import type { InsightTier } from '../insights/capacity.ts';
import { insightsDayPlan } from '../insights/plan.ts';
import { readOwnerTier2Caps } from './caps.ts';
import { schedulerShards } from './scheduler-client.ts';
import { CustomReportError, checkAdmission } from './store.ts';
import type { Admission } from './store.ts';

type AdmissionEnv = Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER' | 'PLATFORM_INSTALLATION_ID'>;

/** The owner's plan and caps; a 404 refusal when the owner is gone. */
export async function requireOwnerCaps(db: DbOrTx, ownerId: string) {
  const owner = await readOwnerTier2Caps(db, ownerId);
  if (!owner) {
    throw new CustomReportError(404, 'owner_not_found', 'The project owner no longer exists.');
  }
  return owner;
}

/** Checks one report at `tier` against its owner's caps and the platform's Tier 2 share. */
export async function admitReport(
  env: AdmissionEnv,
  db: DbOrTx,
  input: Readonly<{ reportId: string; ownerId: string; tier: InsightTier }>,
): Promise<Admission> {
  const selfHosted = isSelfHostedPlatform(env);
  const [owner, capacity, shards] = await Promise.all([
    requireOwnerCaps(db, input.ownerId),
    readInsightsCapacity(db, selfHosted),
    schedulerShards(env),
  ]);
  return checkAdmission(db, {
    ...input,
    caps: owner.caps,
    capacity,
    insightsPlan: insightsDayPlan(capacity, shards),
  });
}
