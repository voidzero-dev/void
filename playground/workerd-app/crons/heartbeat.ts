import { defineScheduled } from 'void';
import { Counter } from '../durable-objects/counter.ts';

export const cron = '* * * * *';

// Counts its runs in the Durable Object that `GET /api/counter/heartbeat` reads.
export default defineScheduled(async () => {
  await Counter.get('heartbeat').increment(1);
});
