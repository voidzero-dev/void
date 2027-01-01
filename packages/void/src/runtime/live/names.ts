import { bytesToBase64 } from '../../shared/base64.ts';

/** Subscriptions one topic Durable Object holds. A larger topic adds parts of this size. */
export const LIVE_TOPIC_PART_SIZE = 256;
/** Parts one topic can use, the root included. */
export const LIVE_TOPIC_MAX_PARTS = 64;

export async function topicDigest(streamId: string, topic: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${streamId}\u0000${topic}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToBase64(new Uint8Array(digest))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export function connectionInstanceName(streamId: string, connectionId: string): string {
  return `live:${streamId}:connection:${connectionId}`;
}

/** Part 0 is the topic's root, the object every topic used before parts existed. */
export function topicInstanceName(streamId: string, topicKey: string, part = 0): string {
  const root = `live:${streamId}:topic:${topicKey}`;
  return part === 0 ? root : `${root}:part:${part}`;
}

export function internalUrl(path: string): string {
  return `https://void.live${path}`;
}

/** The object that counts one calling app's open subscriptions to a stream. */
export function callerInstanceName(streamId: string, app: string): string {
  return `live:${streamId}:caller:${app}`;
}
