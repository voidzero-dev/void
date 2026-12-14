/**
 * Make sure a Durable Object alarm fires no later than `time`. `setAlarm` replaces the
 * pending alarm, so it is only called when none is pending or `time` is earlier; an
 * earlier wake-up (such as a poke that arrives while `alarm()` runs) is kept. Inside
 * `alarm()` the firing alarm is already cleared, so a re-arm there always lands.
 */
export async function armAlarmBy(
  storage: Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm'>,
  time: number,
): Promise<void> {
  const pending = await storage.getAlarm();
  if (pending === null || time < pending) {
    await storage.setAlarm(time);
  }
}
