const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const WEEKDAY_OUT = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
] as const;

/** Weekday names accepted by {@link schedule}. Names avoid Cloudflare's `1 = Sunday` ambiguity. */
export type CronWeekday = (typeof WEEKDAYS)[number];

/** Month values accepted by {@link schedule}. */
export type CronMonth = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | (typeof MONTHS)[number];

/** Interval step syntax for a cron field, compiled to `star/n`. */
export type CronStep = {
  /** Positive step interval within the field's bounds. */
  every: number;
};

/** Value forms accepted for a cron field: a single value, a list, or an `every` step. */
export type CronField<T> = T | ReadonlyArray<T> | CronStep;

/**
 * Structured cron expression fields (UTC).
 *
 * @experimental
 */
export type CronSchedule = {
  /** Minute of the hour (`0`-`59`). */
  minute?: CronField<number>;
  /** Hour of the day in UTC (`0`-`23`). */
  hour?: CronField<number>;
  /** Day of the month (`1`-`31`). */
  dayOfMonth?: CronField<number>;
  /** Month of the year (`1`-`12` or `'jan'`-`'dec'`). */
  month?: CronField<CronMonth>;
  /** Day of the week (`'sun'`-`'sat'`). */
  dayOfWeek?: CronWeekday | ReadonlyArray<CronWeekday>;
};

export type CronScheduleEntry = CronSchedule | string;
export type StaticFieldValue =
  | string
  | number
  | boolean
  | bigint
  | RegExp
  | null
  | ReadonlyArray<StaticFieldValue>
  | { readonly [key: string]: StaticFieldValue };

const VALID_KEYS = new Set<keyof CronSchedule>([
  'minute',
  'hour',
  'dayOfMonth',
  'month',
  'dayOfWeek',
]);

function isPlainRecord(
  value: CronScheduleEntry | StaticFieldValue | CronField<CronMonth> | CronField<CronWeekday>,
): value is Record<string, StaticFieldValue> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof RegExp)
  );
}

function isScheduleArray(
  input: CronScheduleEntry | ReadonlyArray<CronScheduleEntry>,
): input is ReadonlyArray<CronScheduleEntry> {
  return Array.isArray(input);
}

function formatNumericRuns(values: ReadonlyArray<number>): string {
  const unique = [...new Set(values)].sort((a, b) => a - b);
  const parts: Array<string> = [];
  let index = 0;
  while (index < unique.length) {
    let end = index;
    while (end + 1 < unique.length && unique[end + 1] === unique[end] + 1) {
      end += 1;
    }
    if (end - index >= 2) {
      parts.push(`${unique[index]}-${unique[end]}`);
    } else if (end - index === 1) {
      parts.push(`${unique[index]},${unique[end]}`);
    } else {
      parts.push(`${unique[index]}`);
    }
    index = end + 1;
  }
  return parts.join(',');
}

function formatWeekdayRuns(indices: ReadonlyArray<number>): string {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  const parts: Array<string> = [];
  let index = 0;
  while (index < unique.length) {
    let end = index;
    while (end + 1 < unique.length && unique[end + 1] === unique[end] + 1) {
      end += 1;
    }
    if (end - index >= 2) {
      parts.push(`${WEEKDAY_OUT[unique[index]]}-${WEEKDAY_OUT[unique[end]]}`);
    } else if (end - index === 1) {
      parts.push(`${WEEKDAY_OUT[unique[index]]},${WEEKDAY_OUT[unique[end]]}`);
    } else {
      parts.push(WEEKDAY_OUT[unique[index]]);
    }
    index = end + 1;
  }
  return parts.join(',');
}

function parseIntFieldValue(
  raw: StaticFieldValue | CronMonth | undefined,
  fieldName: string,
  min: number,
  max: number,
): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(
      `cron: Invalid '${fieldName}' value ${JSON.stringify(raw)}; expected integer between ${min} and ${max}.`,
    );
  }
  return raw;
}

function normalizeMonthValue(
  raw: StaticFieldValue | CronMonth | undefined,
): number | StaticFieldValue | undefined {
  if (typeof raw === 'string') {
    const idx = MONTHS.indexOf(raw.toLowerCase() as (typeof MONTHS)[number]);
    if (idx !== -1) {
      return idx + 1;
    }
  }
  return raw;
}

function formatIntField(
  raw: CronField<number> | CronField<CronMonth> | StaticFieldValue | undefined,
  fieldName: string,
  min: number,
  max: number,
  transform?: (
    item: StaticFieldValue | CronMonth | undefined,
  ) => number | StaticFieldValue | undefined,
): string {
  if (raw === undefined) {
    return '*';
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new Error(`cron: '${fieldName}' array cannot be empty.`);
    }
    const nums = raw.map((item: StaticFieldValue | CronMonth) =>
      parseIntFieldValue(transform ? transform(item) : item, fieldName, min, max),
    );
    return formatNumericRuns(nums);
  }
  if (isPlainRecord(raw)) {
    const keys = Object.keys(raw);
    if (keys.length !== 1 || keys[0] !== 'every') {
      throw new Error(`cron: Invalid '${fieldName}' step object; expected { every: number }.`);
    }
    const step = raw.every;
    if (typeof step !== 'number' || !Number.isInteger(step) || step < 1 || step > max) {
      throw new Error(
        `cron: Invalid '${fieldName}.every' value ${JSON.stringify(step)}; expected integer between 1 and ${max}.`,
      );
    }
    return step === 1 ? '*' : `*/${step}`;
  }
  const value: StaticFieldValue | CronMonth | undefined = transform ? transform(raw) : raw;
  return String(parseIntFieldValue(value, fieldName, min, max));
}

function parseWeekday(raw: StaticFieldValue | CronWeekday | undefined): number {
  if (typeof raw !== 'string') {
    throw new Error(
      `cron: Invalid 'dayOfWeek' value ${JSON.stringify(raw)}; expected one of ${WEEKDAYS.join(', ')}.`,
    );
  }
  const idx = WEEKDAYS.indexOf(raw.toLowerCase() as CronWeekday);
  if (idx === -1) {
    throw new Error(
      `cron: Invalid 'dayOfWeek' value ${JSON.stringify(raw)}; expected one of ${WEEKDAYS.join(', ')}.`,
    );
  }
  return idx;
}

function formatDayOfWeekField(
  raw: CronWeekday | ReadonlyArray<CronWeekday> | StaticFieldValue | undefined,
): string {
  if (raw === undefined) {
    return '*';
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new Error(`cron: 'dayOfWeek' array cannot be empty.`);
    }
    return formatWeekdayRuns(raw.map((item: StaticFieldValue | CronWeekday) => parseWeekday(item)));
  }
  if (isPlainRecord(raw)) {
    throw new Error(
      `cron: Invalid 'dayOfWeek' value ${JSON.stringify(raw)}; expected one of ${WEEKDAYS.join(', ')}.`,
    );
  }
  return WEEKDAY_OUT[parseWeekday(raw)];
}

/** Compile a structured {@link CronSchedule} or raw cron string into a 5-field UTC cron string. */
export function formatCronSchedule(input: CronScheduleEntry | StaticFieldValue): string {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error('cron: Cron expression must be a nonempty string.');
    }
    return trimmed;
  }
  if (!isPlainRecord(input)) {
    throw new Error('cron: Schedule entry must be a CronSchedule object or cron string.');
  }
  for (const key of Object.keys(input)) {
    if (!VALID_KEYS.has(key as keyof CronSchedule)) {
      throw new Error(`cron: Unsupported schedule option '${key}'.`);
    }
  }
  const hasDefinedField = Object.values(input).some((value) => value !== undefined);
  if (!hasDefinedField) {
    throw new Error('cron: Schedule object must specify at least one field.');
  }

  const scheduleInput = input as CronSchedule;
  const minute = formatIntField(scheduleInput.minute, 'minute', 0, 59);
  const hour = formatIntField(scheduleInput.hour, 'hour', 0, 23);
  const dayOfMonth = formatIntField(scheduleInput.dayOfMonth, 'dayOfMonth', 1, 31);
  const month = formatIntField(scheduleInput.month, 'month', 1, 12, normalizeMonthValue);
  const dayOfWeek = formatDayOfWeekField(scheduleInput.dayOfWeek);

  return `${minute} ${hour} ${dayOfMonth} ${month} ${dayOfWeek}`;
}

/**
 * Define one or more UTC cron schedules for `export const cron` in a job file.
 *
 * At build time Void reduces structured schedules to 5-field cron strings; at runtime this
 * returns the compiled cron string(s).
 *
 * @experimental
 */
export function schedule(input: CronScheduleEntry): string;
export function schedule(input: ReadonlyArray<CronScheduleEntry>): Array<string>;
export function schedule(
  input: CronScheduleEntry | ReadonlyArray<CronScheduleEntry>,
): string | Array<string> {
  if (isScheduleArray(input)) {
    if (input.length === 0) {
      throw new Error('cron: Schedule array cannot be empty.');
    }
    return input.map((entry) => formatCronSchedule(entry));
  }
  return formatCronSchedule(input);
}
