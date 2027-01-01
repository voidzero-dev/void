import type { AllowApps } from 'void';
import { defineWebSocket } from 'void/ws';
import { note } from '../../src/log';
import { anything } from '../../src/messages';

export const allowApps: AllowApps = ['front-door'];

export default defineWebSocket({
  messages: { client: anything, server: anything },
  async onMessage(ctx, message) {
    note('onMessage', ctx, { message });
    await ctx.socket.send({ echo: message });
  },
  onClose(ctx, event) {
    note('onClose', ctx, { code: event?.code });
  },
});
