/** Taken off `since`, because the page's Worker and the topic's object read different clocks. */
const CLOCK_DIFFERENCE_MS = 1000;
/**
 * How long Cloudflare keeps an idle Durable Object in memory at least.
 * https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
 */
const MIN_IDLE_IN_MEMORY_MS = 10_000;

/** What a topic knows about its publishes. Only in memory, so nothing from before `startedAt`. */
export type TopicPublishes = {
  cursor: string;
  /** When the topic's object started. */
  startedAt: number;
  /** When it last published, or `-Infinity`. */
  publishedAt: number;
};

/**
 * Whether a subscriber missed events: since its cursor with `resume`, or else at or after the time
 * in `since`. It's `true` when the topic can't tell, and `undefined` when the subscriber didn't ask.
 */
export function missedEvents(
  { resume, since }: { resume?: string; since?: number },
  topic: TopicPublishes,
): boolean | undefined {
  if (resume !== undefined) {
    return resume !== topic.cursor;
  }
  if (since === undefined) {
    return undefined;
  }
  const from = since - CLOCK_DIFFERENCE_MS;
  // An object that published after `from` was still in memory 10 seconds after `from`. So one that
  // started before then follows no such publish, unless a deploy or a crash restarted the topic.
  return topic.publishedAt >= from || topic.startedAt >= from + MIN_IDLE_IN_MEMORY_MS;
}
