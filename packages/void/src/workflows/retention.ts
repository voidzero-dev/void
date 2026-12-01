const DAY = 86_400_000;
export const FREE_WORKFLOW_RETENTION_MS: number = 3 * DAY;
export const PAID_WORKFLOW_RETENTION_MS: number = 30 * DAY;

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
export function workflowRetentionMs(value: unknown): number {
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
