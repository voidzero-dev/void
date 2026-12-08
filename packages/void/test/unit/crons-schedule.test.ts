import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { scanJobsSync } from '../../src/crons/scan.ts';
import { schedule } from '../../src/crons/schedule.ts';
import { schedule as handlerSchedule } from '../../src/runtime/handler/index.ts';

const roots: Array<string> = [];

function createCronsDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'void-cron-schedule-'));
  roots.push(root);
  mkdirSync(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('schedule()', () => {
  it('formats structured schedules to UTC 5-field cron strings', () => {
    expect(
      schedule({
        hour: 9,
        minute: 30,
        dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
      }),
    ).toBe('30 9 * * MON-FRI');

    expect(schedule({ minute: { every: 15 } })).toBe('*/15 * * * *');
    expect(schedule({ minute: { every: 1 }, hour: [9, 18] })).toBe('* 9,18 * * *');
    expect(schedule({ minute: 0, hour: 12, dayOfMonth: 15, month: ['jan', 'jun', 'dec'] })).toBe(
      '0 12 15 1,6,12 *',
    );
    expect(schedule({ dayOfWeek: ['fri', 'mon', 'wed'] })).toBe('* * * * MON,WED,FRI');
    expect(schedule({ dayOfWeek: 'sun' })).toBe('* * * * SUN');
    expect(
      handlerSchedule([{ hour: 9, minute: 0 }, { hour: 18, minute: 30 }, '*/10 * * * *']),
    ).toEqual(['0 9 * * *', '30 18 * * *', '*/10 * * * *']);
  });

  it.each([
    ['minute', 59, '*/59 * * * *'],
    ['hour', 23, '* */23 * * *'],
    ['dayOfMonth', 30, '* * */30 * *'],
    ['month', 11, '* * * */11 *'],
  ] as const)('enforces the Cloudflare step limit for %s', (field, maxStep, expression) => {
    expect(schedule({ [field]: { every: maxStep } })).toBe(expression);
    expect(() => schedule({ [field]: { every: maxStep + 1 } })).toThrow(
      `Invalid '${field}.every' value ${maxStep + 1}; expected integer between 1 and ${maxStep}.`,
    );
  });

  it('rejects out-of-range, empty, or ambiguous fields', () => {
    expect(() => schedule({})).toThrow('Schedule object must specify at least one field');
    expect(() => schedule({ minute: 60 })).toThrow("Invalid 'minute' value 60");
    expect(() => schedule({ hour: -1 })).toThrow("Invalid 'hour' value -1");
    expect(() => schedule({ dayOfMonth: 0 })).toThrow("Invalid 'dayOfMonth' value 0");
    // @ts-expect-error runtime guard for out-of-range month
    expect(() => schedule({ month: 13 })).toThrow("Invalid 'month' value 13");
    // @ts-expect-error runtime guard for numeric dayOfWeek
    expect(() => schedule({ dayOfWeek: 1 })).toThrow("Invalid 'dayOfWeek' value 1");
    // @ts-expect-error runtime guard for unsupported option
    expect(() => schedule({ minute: 0, timeZone: 'Asia/Tokyo' })).toThrow(
      "Unsupported schedule option 'timeZone'",
    );
  });
});

describe('scanJobsSync with schedule()', () => {
  it('resolves named and namespace imports from the public Void entries', () => {
    const dir = createCronsDir({
      'alias.ts': `import { schedule as at } from 'void';
        export const cron = at({ hour: 17, minute: 0 });`,
      'namespace.ts': `import * as jobs from 'void/handler';
        export const cron = [jobs.schedule({ minute: 30 }), '0 17 * * *'];`,
    });
    expect(scanJobsSync(dir).map((job) => job.crons)).toEqual([
      ['0 17 * * *'],
      ['30 * * * *', '0 17 * * *'],
    ]);
  });

  it.each([
    "const schedule = () => '0 17 * * *';",
    "import { schedule } from './other';",
    "import { type schedule } from 'void';",
    "import type { schedule } from 'void';",
  ])('rejects calls without a Void schedule value import: %s', (binding) => {
    const dir = createCronsDir({
      'daily.ts': `${binding}\nexport const cron = schedule({ minute: 30 });`,
    });
    expect(() => scanJobsSync(dir)).toThrow(/daily\.ts/);
  });

  it('compiles structured schedule exports at scan time without executing the module', () => {
    const dir = createCronsDir({
      'weekdays.ts': `import { defineScheduled, schedule } from 'void';
throw new Error('must not execute');
export const cron = schedule({
  hour: 9,
  minute: 30,
  dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
});
export default defineScheduled(() => {});`,
      'intervals.ts': `import { schedule } from 'void';
export const cron = schedule({ minute: { every: 15 } });`,
      'multiple.ts': `import { schedule } from 'void';
export const cron = schedule([
  { hour: 9, minute: 0 },
  { hour: 18, minute: 30 },
]);`,
      'array-items.ts': `import { schedule } from 'void';
export const cron = [
  schedule({ hour: 0, minute: 0, dayOfMonth: 1, month: ['jan', 'feb', 'mar'] }),
  '*/5 * * * *',
] as const;`,
    });

    expect(scanJobsSync(dir)).toEqual([
      {
        filePath: 'array-items.ts',
        name: 'array-items',
        crons: ['0 0 1 1-3 *', '*/5 * * * *'],
      },
      {
        filePath: 'intervals.ts',
        name: 'intervals',
        crons: ['*/15 * * * *'],
      },
      {
        filePath: 'multiple.ts',
        name: 'multiple',
        crons: ['0 9 * * *', '30 18 * * *'],
      },
      {
        filePath: 'weekdays.ts',
        name: 'weekdays',
        crons: ['30 9 * * MON-FRI'],
      },
    ]);
  });

  it('rejects dynamic or invalid static schedule arguments', () => {
    const dynamicDir = createCronsDir({
      'dynamic.ts': `import { schedule } from 'void';
const targetHour = 9;
export const cron = schedule({ hour: targetHour, minute: 0 });`,
    });
    expect(() => scanJobsSync(dynamicDir)).toThrow(
      "Invalid job file 'dynamic.ts'. Schedule values must be static",
    );

    const badRangeDir = createCronsDir({
      'invalid.ts': `import { schedule } from 'void';
export const cron = schedule({ hour: 25 });`,
    });
    expect(() => scanJobsSync(badRangeDir)).toThrow("Invalid 'hour' value 25");
  });
});
