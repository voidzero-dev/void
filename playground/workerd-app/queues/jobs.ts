import { defineQueue } from 'void';
import { kv } from 'void/kv';

export type Job = { id: string; retryAfter?: number };
export type JobResult = { attempts: number; processedAt: number };

// Deliver a single message after one second, not after the default five.
export const maxBatchTimeout = 1;

export default defineQueue<Job>(async (batch) => {
  for (const message of batch.messages) {
    const { id, retryAfter } = message.body;
    // A job with `retryAfter` fails its first delivery and asks for another one.
    if (retryAfter !== undefined && message.attempts === 1) {
      message.retry({ delaySeconds: retryAfter });
      continue;
    }
    const result: JobResult = { attempts: message.attempts, processedAt: Date.now() };
    await kv.put(`job:${id}`, result);
    message.ack();
  }
});
