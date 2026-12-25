import type { AllowApps } from 'void';
import { AppCallError, callApp } from 'void/apps';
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
    if (message === 'loop') {
      const ended = await callApp('front-door', '/loop').then(
        (response) => response.text(),
        (error: unknown) => (error instanceof AppCallError ? error.code : String(error)),
      );
      await ctx.connection.send(`call > ${ended}`);
      return;
    }
    if (message === 'transaction') {
      const storage = ctx.storage as unknown as {
        transaction(run: (txn: { deleteAlarm(): Promise<void> }) => Promise<void>): Promise<void>;
      };
      await storage.transaction((txn) => txn.deleteAlarm());
    }
    if (message === 'close the other') {
      const others = [...ctx.room.getConnections()].filter(({ id }) => id !== ctx.connection.id);
      for (const other of others) {
        other.close(4000, 'replaced');
      }
      const left = [...ctx.room.getConnections()].length;
      const found = others.filter(({ id }) => ctx.room.getConnection(id)).length;
      await ctx.connection.send({ closed: others.length, left, found });
      return;
    }
    if (message === 'clear') {
      await (ctx.storage as unknown as { deleteAll(): Promise<void> }).deleteAll();
    }
    if (message === 'alarm') {
      const storage = ctx.storage as unknown as { setAlarm(at: number): Promise<void> };
      const error = await storage.setAlarm(Date.now()).catch(String);
      await ctx.connection.send({ error });
      return;
    }
    if (typeof message === 'string' && message.length > 1000) {
      await ctx.connection.send({ length: message.length });
      return;
    }
    await ctx.connection.send({ echo: message });
  },
  async onClose(ctx, event) {
    note('onClose', ctx, { code: event?.code });
    if (ctx.params.computer === 'slow-to-close') {
      await new Promise((resolve) => {
        setTimeout(resolve, 700);
      });
    }
    if (ctx.params.computer === 'throws-on-close') {
      throw new Error('onClose failed');
    }
  },
  actions: {
    async run(ctx, job: string) {
      await ctx.room.broadcast({ run: job });
    },
    connections: (ctx) => [...ctx.room.getConnections()].length,
  },
});
