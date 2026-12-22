import { defineHandler } from 'void';
import { clearVisits, listVisits } from '../lib/seen.ts';

// Read by the test directly on the Worker, never through dispatch.
export const GET = defineHandler((c) => c.json(listVisits()));
export const DELETE = defineHandler((c) => {
  clearVisits();
  return c.body(null, 204);
});
