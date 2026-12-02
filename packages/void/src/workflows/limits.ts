import { workflowScheduleCount } from '@void/deploy-cloudflare';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import { isRecord } from '@void/deploy-core';

type WorkflowLimits = Pick<
  Extract<CloudflareOperation, { type: 'workflows.entitlement' }>,
  'schedules' | 'steps' | 'concurrency' | 'retentionMs'
>;

const DAY = 86_400_000;

/** Without account allocations, check the Workers Free limits before issuing any provider request. */
export function workflowSettingsFit(
  request: WorkflowLimits,
  plan: { paid: boolean; steps?: number; concurrency?: number } = { paid: false },
): boolean {
  const steps = plan.steps ?? (plan.paid ? 25_000 : 1024);
  const concurrency = plan.concurrency ?? (plan.paid ? 50_000 : 100);
  const schedules = plan.paid && (plan.concurrency !== undefined || steps >= 25_000);
  return (
    (!request.schedules || schedules) &&
    request.steps <= steps &&
    request.concurrency <= concurrency &&
    request.retentionMs <= (plan.paid ? 30 : 3) * DAY
  );
}

/** Compute the account limits required by all of this Worker's local Workflows. */
export function requestedWorkflowLimits(
  workflows: ReadonlyArray<Record<string, unknown>>,
): WorkflowLimits {
  const required = { schedules: false, steps: 0, concurrency: 0, retentionMs: 0 };
  for (const { schedules, limits, concurrency, default_retention } of workflows) {
    required.schedules ||= workflowScheduleCount(schedules) > 0;
    if (isRecord(limits) && typeof limits.steps === 'number') {
      required.steps = Math.max(required.steps, limits.steps);
    }
    if (isRecord(concurrency) && typeof concurrency.limit === 'number') {
      required.concurrency = Math.max(required.concurrency, concurrency.limit);
    }
    if (isRecord(default_retention)) {
      required.retentionMs = Math.max(
        required.retentionMs,
        workflowRetentionMs(default_retention.success_retention),
        workflowRetentionMs(default_retention.error_retention),
      );
    }
  }
  return required;
}

const durationUnits = new Map([
  ['second', 1000],
  ['minute', 60_000],
  ['hour', 3_600_000],
  ['day', DAY],
  ['week', 7 * DAY],
  ['month', 30 * DAY],
  ['year', 365.25 * DAY],
]);

/** Workflow durations accept milliseconds or a number followed by a duration unit. */
function workflowRetentionMs(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  let milliseconds = value;
  if (typeof value === 'string') {
    const parts = /^(\S+)\s+([a-z]+?)s?$/.exec(value.trim());
    const unit = parts && durationUnits.get(parts[2]);
    milliseconds = parts && unit ? Number(parts[1]) * unit : Number(value);
  }
  if (
    typeof milliseconds !== 'number' ||
    !Number.isSafeInteger(milliseconds) ||
    milliseconds <= 0
  ) {
    throw new Error(
      'deploy: Workflow default_retention must be a duration such as "3 days" or a whole number of milliseconds.',
    );
  }
  return milliseconds;
}
