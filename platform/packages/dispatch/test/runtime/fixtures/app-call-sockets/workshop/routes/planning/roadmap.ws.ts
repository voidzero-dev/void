import { defineRoom } from 'void/ws';
import { note } from '../../src/log';
import { anything } from '../../src/messages';

// A room for people: no allowApps.
export default defineRoom({
  messages: { client: anything, server: anything },
  async onConnect(ctx) {
    // Void runs a room's alarm, so an app that sets one must hear that it can't.
    const storage = ctx.storage as unknown as { setAlarm(at: number): Promise<void> };
    const alarm = await Promise.resolve()
      .then(() => storage.setAlarm(Date.now() + 60_000))
      .then(
        () => 'set',
        () => 'refused',
      );
    note('roadmap onConnect', ctx, { alarm });
  },
});
