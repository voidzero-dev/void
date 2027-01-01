import { defineHandler } from 'void';
import { getRoom } from 'void/ws/server';

type ComputerRoom = {
  actions: { run(job: string): Promise<void>; connections(): Promise<number> };
};

// Any workshop code can reach a computer: `?computer=&job=`.
export const GET = defineHandler(async (c) => {
  // The fixture has no generated route types.
  const room = (getRoom as unknown as (path: string, options: object) => ComputerRoom)(
    '/computers/[computer]',
    { params: { computer: c.req.query('computer') ?? '' } },
  );
  const job = c.req.query('job');
  if (job) {
    await room.actions.run(job);
  }
  return c.json({ connections: await room.actions.connections() });
});
