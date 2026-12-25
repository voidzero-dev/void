import type { AllowApps } from 'void';
import { defineRoom } from 'void/ws';
import { note } from '../../src/log';
import { anything } from '../../src/messages';

export const allowApps: AllowApps = ['front-door'];

export default defineRoom({
  messages: { client: anything, server: anything },
  async onBeforeConnect(ctx) {
    note('onBeforeConnect', ctx);
    if (ctx.params.computer === 'slow') {
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
    }
    if (ctx.params.computer === 'retired') {
      return new Response('Retired', { status: 410 });
    }
  },
  onConnect(ctx) {
    note('onConnect', ctx);
    if (ctx.params.computer === 'broken') {
      throw new Error('onConnect failed');
    }
  },
  async onMessage(ctx, message) {
    note('onMessage', ctx, { computer: ctx.params.computer, message });
    await ctx.connection.send({ echo: message });
  },
  onClose(ctx, event) {
    note('onClose', ctx, { code: event?.code });
  },
  actions: {
    async run(ctx, job: string) {
      await ctx.room.broadcast({ run: job });
    },
    connections: (ctx) => [...ctx.room.getConnections()].length,
  },
});
