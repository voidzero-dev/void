import { object, optional, pipe, regex, string, transform } from 'valibot';
import { defineHandler } from 'void';
import { kv } from 'void/kv';
import { queues } from 'void/queues';
import type { JobResult } from '../../../queues/jobs.ts';

const params = object({ id: string() });
const query = object({
  // Seconds before the queue delivers the job a second time.
  retryAfter: optional(pipe(string(), regex(/^\d+$/), transform(Number))),
});

export const GET = defineHandler.withValidator({ params })(async (_c, { params }) => {
  const result = await kv.get<JobResult>(`job:${params.id}`);
  return result === null
    ? { id: params.id, done: false }
    : { id: params.id, done: true, ...result };
});

export const POST = defineHandler.withValidator({ params, query })(async (
  _c,
  { params, query },
) => {
  await queues.jobs.send({
    id: params.id,
    ...(query.retryAfter !== undefined && { retryAfter: query.retryAfter }),
  });
  return { id: params.id, queued: true };
});
