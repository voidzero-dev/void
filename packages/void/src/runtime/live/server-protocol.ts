import { mapPool, within } from '@void/deploy-core/async';
import { __getLiveBindingName } from './index.ts';
import type {
  LiveClientEvent,
  LiveControlOperation,
  LiveControlResponse,
  LiveLimits,
} from './index.ts';
import {
  callerInstanceName,
  connectionInstanceName,
  internalUrl,
  topicInstanceName,
} from './names.ts';

// The requests the live Durable Object's roles send each other, and the helpers they share.

export type LiveDurableObjectEnv = Record<string, unknown>;

/** What a connection from another app (record 0105) gets instead of a person's. */
export type LiveAppCallTerms = {
  /** The calling app, by its name in this app's `callers`. */
  caller: string;
  /** The callee closes the stream after this long, so every reconnect is checked again. */
  lifetimeMs: number;
  /** The most open subscriptions the calling app may hold on this stream, across connections. */
  maxSubscriptions: number;
  /** The most connections the calling app may hold open to this stream at once. */
  maxConnections: number;
};

/** Where a relayed topic comes from: another app's stream route, and the topic there. */
export type LiveRelayTarget = {
  app: string;
  path: string;
  topic: string;
};

export type ConnectRequest = {
  streamId: string;
  connectionId: string;
  owner: string | null;
  limits: LiveLimits;
  /** Set when the connection is a call from another app. */
  appCall?: LiveAppCallTerms;
};

export type ControlRequest = ConnectRequest & {
  operations: Array<LiveControlOperation>;
  /** When the Worker started checking these operations, before any onSubscribe. */
  authorizedAt?: number;
  /** The stream the client sent these operations for. Clients from before it send none. */
  generation?: number;
  /** The relayed topics among the operations, by topic. */
  relays?: Record<string, LiveRelayTarget>;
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
  since?: number;
  /** Set by the root when it forwards the subscription to one of its parts. */
  part?: number;
  /** The part holding the row this subscribe replaces on the same topic. */
  replacingPart?: number;
  /** Set when the topic relays another app's topic. Only the root reads it. */
  relay?: LiveRelayTarget;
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

/** A relayed topic can't tell what these subscriptions missed. */
export type MissedNotice = { subscriptions: Array<SubscriberRow> };

/** Asks a calling app's counter for a slot for `row`, a subscription from that app. */
export type AppSlotRequest = { row: SubscriberRow; caller: string; maxSubscriptions: number };

/** Gives back the slots of these subscriptions. */
export type AppSlotRelease = {
  streamId: string;
  connectionId: string;
  subscriptions: Array<Pick<SubscriberRow, 'subscriptionId' | 'generation' | 'revision'>>;
};

/** One open connection from a calling app, as its counter holds it. */
export type AppConnectionSlot = Pick<SubscriberRow, 'streamId' | 'connectionId'> & {
  /** The connection's stream generation, so a stream it replaced can't give back its slot. */
  generation: number;
};

/** Asks a calling app's counter for a slot for one connection from that app. */
export type AppConnectionSlotRequest = {
  slot: AppConnectionSlot;
  caller: string;
  maxConnections: number;
};

/** The connections a fan-out reaches: each row names one. */
type ConnectionTarget = Pick<SubscriberRow, 'streamId' | 'connectionId'>;

export type ConnectionRows<Row extends ConnectionTarget = SubscriberRow> = Array<{
  key: string;
  row: Row;
}>;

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

export function callerStub(
  env: LiveDurableObjectEnv,
  streamId: string,
  app: string,
): DurableObjectStub {
  const binding = env[__getLiveBindingName()] as DurableObjectNamespace;
  return binding.get(binding.idFromName(callerInstanceName(streamId, app)));
}

/**
 * Sends one request to each connection holding `entries`, at most six connections at a time,
 * each bounded by `timeoutMs`. `handle` sees each answer as it arrives (null when it timed out
 * or failed) and returns true to stop: no connection is sent to after that.
 */
export async function fanOutToConnections<Row extends ConnectionTarget>(
  env: LiveDurableObjectEnv,
  entries: Iterable<[string, Row]>,
  path: string,
  body: (subscriptions: Array<Row>) => unknown,
  timeoutMs: number,
  handle?: (response: Response | null, items: ConnectionRows<Row>) => Promise<boolean>,
): Promise<void> {
  let stopped = false;
  await mapPool(
    groupByConnection(entries),
    async ([connectionId, items]) => {
      if (stopped) {
        return;
      }
      const response = await fetchConnection(
        connectionStub(env, items[0].row.streamId, connectionId),
        internalUrl(path),
        { method: 'POST', body: JSON.stringify(body(items.map((item) => item.row))) },
        timeoutMs,
      );
      if (handle && !stopped && (await handle(response, items))) {
        stopped = true;
      }
    },
    { concurrency: LIVE_FANOUT_CONCURRENCY },
  );
}

function groupByConnection<Row extends ConnectionTarget>(
  entries: Iterable<[string, Row]>,
): Map<string, ConnectionRows<Row>> {
  const grouped = new Map<string, ConnectionRows<Row>>();
  for (const [key, row] of entries) {
    const list = grouped.get(row.connectionId) ?? [];
    list.push({ key, row });
    grouped.set(row.connectionId, list);
  }
  return grouped;
}

/**
 * The connection's answer, or null when it failed or took longer than `timeoutMs`. Running out
 * of time cancels the request.
 */
async function fetchConnection(
  stub: DurableObjectStub,
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  try {
    return await within({ ms: timeoutMs }, (signal) => stub.fetch(input, { ...init, signal }));
  } catch {
    return null;
  }
}

/**
 * The keys a `/deliver` or `/check` answer says are stale: all of them when the connection is
 * gone. A missing answer doesn't prove a still-open connection is gone.
 */
export async function staleKeys(
  response: Response | null,
  items: Array<{ key: string }>,
): Promise<Array<string>> {
  if (response?.status === 410 || response?.status === 404) {
    return items.map((item) => item.key);
  }
  if (!response?.ok) {
    return [];
  }
  const result = (await response.json().catch(() => null)) as { stale?: Array<number> } | null;
  return (result?.stale ?? []).flatMap((index) => items[index]?.key ?? []);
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
