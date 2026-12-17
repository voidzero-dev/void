import { __getLiveBindingName } from './index.ts';
import type {
  LiveClientEvent,
  LiveControlOperation,
  LiveControlResponse,
  LiveLimits,
} from './index.ts';
import { connectionInstanceName, internalUrl, topicInstanceName } from './names.ts';

// The requests the live Durable Object's roles send each other, and the helpers they share.

export type LiveDurableObjectEnv = Record<string, unknown>;

export type ConnectRequest = {
  streamId: string;
  connectionId: string;
  owner: string | null;
  limits: LiveLimits;
};

export type ControlRequest = ConnectRequest & {
  operations: Array<LiveControlOperation>;
  /** When the Worker started checking these operations, before any onSubscribe. */
  authorizedAt?: number;
  /** The stream the client sent these operations for. Clients from before it send none. */
  generation?: number;
};

export type SubscriberRow = {
  streamId: string;
  topic: string;
  topicKey: string;
  connectionId: string;
  subscriptionId: string;
  generation: number;
  revision: number;
  lastSeenAt: number;
  /** The connection's owner, so a revoke can find its rows. Missing on rows from before revoke. */
  owner?: string | null;
};

export type RegisterRequest = SubscriberRow & {
  limits: LiveLimits;
  authorizedAt?: number;
  resume?: string;
  /** Set by the root when it forwards the subscription to one of its parts. */
  part?: number;
  /** The part holding the row this subscribe replaces on the same topic. */
  replacingPart?: number;
};

export type RegisterResponse = {
  ok: true;
  part: number;
  count: number;
  cursor?: string;
  missed?: boolean;
};

export type PublishRequest = {
  streamId: string;
  topic: string;
  topicKey: string;
  data: unknown;
  type?: string;
  eventId?: string;
  limits: LiveLimits;
  /** Set by the root when it forwards the event to one of its parts. */
  part?: number;
  cursor?: string;
};

export type RevokeRequest = {
  streamId: string;
  topicKey: string;
  owner: string;
  revokedAt: number;
  part?: number;
};

export type DeliveryRequest = {
  streamId: string;
  topic: string;
  data: unknown;
  type?: string;
  eventId?: string;
  cursor?: string;
  subscriptions: Array<SubscriberRow>;
};

export type DeliveryResponse = {
  delivered: number;
  stale: Array<number>;
};

export type StaleCheckRequest = {
  subscriptions: Array<SubscriberRow>;
};

export type StaleCheckResponse = {
  stale: Array<number>;
};

/** A topic removed these subscriptions with `live.revoke()`. */
export type RevokedNotice = { subscriptions: Array<SubscriberRow> };

export type ConnectionRows = Array<{ key: string; row: SubscriberRow }>;

const LIVE_FANOUT_CONCURRENCY = 6;
const textEncoder = new TextEncoder();

export function topicStub(
  env: LiveDurableObjectEnv,
  streamId: string,
  topicKey: string,
  part = 0,
): DurableObjectStub {
  const binding = env[__getLiveBindingName()] as DurableObjectNamespace;
  return binding.get(binding.idFromName(topicInstanceName(streamId, topicKey, part)));
}

export function connectionStub(
  env: LiveDurableObjectEnv,
  streamId: string,
  connectionId: string,
): DurableObjectStub {
  const binding = env[__getLiveBindingName()] as DurableObjectNamespace;
  return binding.get(binding.idFromName(connectionInstanceName(streamId, connectionId)));
}

/**
 * Sends one request to each connection holding `entries`, six connections at a time, each
 * bounded by `timeoutMs`. `handle` sees each answer in order (null when it timed out or failed)
 * and returns true to stop.
 */
export async function fanOutToConnections(
  env: LiveDurableObjectEnv,
  entries: Iterable<[string, SubscriberRow]>,
  path: string,
  body: (subscriptions: Array<SubscriberRow>) => unknown,
  timeoutMs: number,
  handle?: (response: Response | null, items: ConnectionRows) => Promise<boolean>,
): Promise<void> {
  const groups = [...groupByConnection(entries)];
  for (let offset = 0; offset < groups.length; offset += LIVE_FANOUT_CONCURRENCY) {
    const batch = groups.slice(offset, offset + LIVE_FANOUT_CONCURRENCY);
    const responses = await Promise.all(
      batch.map(([connectionId, items]) =>
        fetchWithTimeout(
          connectionStub(env, items[0].row.streamId, connectionId),
          internalUrl(path),
          { method: 'POST', body: JSON.stringify(body(items.map((item) => item.row))) },
          timeoutMs,
        ),
      ),
    );
    if (!handle) {
      continue;
    }
    for (const [index, response] of responses.entries()) {
      if (await handle(response, batch[index][1])) {
        return;
      }
    }
  }
}

function groupByConnection(
  entries: Iterable<[string, SubscriberRow]>,
): Map<string, ConnectionRows> {
  const grouped = new Map<string, ConnectionRows>();
  for (const [key, row] of entries) {
    const list = grouped.get(row.connectionId) ?? [];
    list.push({ key, row });
    grouped.set(row.connectionId, list);
  }
  return grouped;
}

async function fetchWithTimeout(
  stub: DurableObjectStub,
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  const fetchPromise = stub.fetch(input, init);
  fetchPromise.catch(() => {});
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } catch {
    return null;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

export function liveEvent(
  subscriptionId: string,
  message: Pick<PublishRequest, 'topic' | 'data' | 'type' | 'eventId' | 'cursor'>,
): LiveClientEvent {
  return {
    subscriptionId,
    topic: message.topic,
    ...(message.type !== undefined && { type: message.type }),
    ...(message.eventId !== undefined && { eventId: message.eventId }),
    ...(message.cursor !== undefined && { cursor: message.cursor }),
    data: message.data,
  };
}

export function encodedLiveEventSize(event: LiveClientEvent): number {
  return textEncoder.encode(JSON.stringify(event)).byteLength;
}

/** The bytes a subscription id adds to an encoded event. */
export function encodedIdBytes(subscriptionId: string): number {
  return textEncoder.encode(JSON.stringify(subscriptionId)).byteLength - 2;
}

export function payloadTooLargeResponse(maxEncodedEventSize: number): Response {
  return Response.json(
    {
      accepted: false,
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: `live: encoded event exceeds ${maxEncodedEventSize} bytes.`,
      },
    } satisfies LiveControlResponse,
    { status: 413 },
  );
}

export function subscriberPrefix(streamId: string, topicKey: string): string {
  return `sub:${streamId}:${topicKey}:`;
}

export function subscriberKey(row: SubscriberRow): string {
  return `${subscriberPrefix(row.streamId, row.topicKey)}${row.connectionId}:${row.subscriptionId}:${row.generation}:${row.revision}`;
}
