import { describe, expectTypeOf, it } from 'vite-plus/test';
import { schedule } from '../../src/index.ts';
import type { CronSchedule } from '../../src/index.ts';

describe('schedule type checking', () => {
  it('infers string or string[] return types from schedule input', () => {
    const single = schedule({
      hour: 9,
      minute: 30,
      dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
    });
    expectTypeOf(single).toEqualTypeOf<string>();

    const list = schedule([{ minute: { every: 15 } }, { hour: 12, month: 'jan' }]);
    expectTypeOf(list).toEqualTypeOf<Array<string>>();
  });

  it('rejects numeric weekdays and unknown keys at compile time', () => {
    // @ts-expect-error dayOfWeek uses weekday names only
    const numericDay: CronSchedule = { dayOfWeek: 1 };
    // @ts-expect-error timeZone is not supported
    const withTimeZone: CronSchedule = { hour: 9, timeZone: 'UTC' };
    void numericDay;
    void withTimeZone;
  });
});
