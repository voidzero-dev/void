import { defineHandler } from 'void';
import { cronCalls } from '../lib/cron-calls.ts';

// Read by the test directly on the Worker, never through dispatch.
export const GET = defineHandler((c) => c.json(cronCalls));
