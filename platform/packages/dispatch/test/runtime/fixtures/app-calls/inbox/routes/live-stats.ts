import { defineHandler } from 'void';
import { live, liveStats } from '../src/live.ts';

// Read by the test directly on the Worker, never through dispatch: what other apps' subscriptions
// saw, and a publish on `?topic=`.
export const GET = defineHandler((c) => c.json(liveStats));
export const POST = defineHandler(async (c) => {
  await live.publish(c.req.query('topic') ?? 'presence', await c.req.json());
  return c.body(null, 204);
});
export const DELETE = defineHandler((c) => {
  liveStats.connects = 0;
  liveStats.subscribes.length = 0;
  return c.body(null, 204);
});
