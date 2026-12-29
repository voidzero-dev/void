import { getAccessIdentity, getCaller } from 'void';
import { defineLiveStream } from 'void/live';

/** What one app subscription to the inbox's stream saw in `onSubscribe`. */
export type LiveSubscribeSeen = {
  topic: string;
  caller: { app: string } | null;
  owner: string | null;
  person: { email: string } | null;
};

/** The inbox's stream as other apps see it, read by the test through `routes/live-stats.ts`. */
export const liveStats: { connects: number; subscribes: Array<LiveSubscribeSeen> } = {
  connects: 0,
  subscribes: [],
};

// The inbox's own stream, which the dashboard relays. `routes/live.ts` lets the dashboard
// subscribe and `routes/private-live.ts` doesn't.
export const live = defineLiveStream({
  id: 'app',
  onConnect() {
    if (getCaller()) {
      liveStats.connects++;
    }
  },
  onSubscribe(ctx) {
    liveStats.subscribes.push({
      topic: ctx.topic,
      caller: getCaller(),
      owner: ctx.owner,
      person: getAccessIdentity(ctx.request),
    });
  },
});
