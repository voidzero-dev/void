import { isRecord } from './is-record.ts';

export type WorkflowSettings = {
  limits?: { steps: number };
  concurrency?: { limit: number };
  default_retention?: { success_retention?: number | string; error_retention?: number | string };
  schedules?: Array<{ cron: string }>;
  jurisdiction?: 'eu' | 'us' | 'fedramp';
};

export type WorkflowDefinition = {
  bindingName: string;
  className: string;
  settings?: WorkflowSettings;
};

function withinLimit(value: unknown, key: string, max: number) {
  if (!isRecord(value) || Object.keys(value).length !== 1) {
    return false;
  }
  const limit = value[key];
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= max;
}

function isDuration(value: unknown) {
  return typeof value === 'number'
    ? Number.isSafeInteger(value) && value > 0
    : typeof value === 'string' &&
        value.length <= 64 &&
        /^\d+(?:\.\d+)?\s+(second|minute|hour|day|week|month|year)s?$/i.test(value);
}

/** Only provider settings may cross the deployment boundary. Ownership and dispatch targets are assigned by the platform. */
export function isWorkflowSettings(value: unknown): value is WorkflowSettings {
  if (!isRecord(value)) {
    return false;
  }
  return Object.entries(value).every(([key, setting]) => {
    switch (key) {
      case 'limits':
        return withinLimit(setting, 'steps', 25_000);
      case 'concurrency':
        return withinLimit(setting, 'limit', 50_000);
      case 'jurisdiction':
        return setting === 'eu' || setting === 'us' || setting === 'fedramp';
      case 'default_retention':
        return (
          isRecord(setting) &&
          Object.entries(setting).every(
            ([name, duration]) =>
              (name === 'error_retention' || name === 'success_retention') && isDuration(duration),
          )
        );
      case 'schedules':
        return (
          Array.isArray(setting) &&
          setting.length <= 100 &&
          setting.every(
            (schedule) =>
              isRecord(schedule) &&
              Object.keys(schedule).length === 1 &&
              typeof schedule.cron === 'string' &&
              schedule.cron.trim().length > 0 &&
              schedule.cron.length <= 256,
          )
        );
      default:
        return false;
    }
  });
}
