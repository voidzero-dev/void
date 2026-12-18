import { hmacKey } from '@void/deploy-core/async';
import { PLATFORM_USAGE_PROTOCOL_VERSION } from '@void/platform';
import { PlatformKey } from '@void/platform/platform-key';
import { encodeBase64Url } from './base64url.ts';
import { METERED_USAGE, METERED_USAGE_KINDS } from './usage-metered.ts';
import type { MeteredUsageSource } from './usage-metered.ts';

export const USAGE_PROTOCOL_VERSION = PLATFORM_USAGE_PROTOCOL_VERSION;

export const USAGE_SIGNING_KEY_KV_KEY = '__void:usage-signing-key:v1';
/** Operational usage intervals and their replay receipts share one validity window. */
export const SANDBOX_USAGE_RETENTION_MS = 8 * 24 * 60 * 60_000;

/** The proxy signs metered usage (`METERED_USAGE`) with the kind's own source. */
export type UsageEventSource = 'dispatch' | 'sandbox-counter' | MeteredUsageSource;

const USAGE_EVENT_SOURCES: ReadonlySet<unknown> = new Set<UsageEventSource>([
  'dispatch',
  'sandbox-counter',
  ...METERED_USAGE_KINDS.map((kind) => METERED_USAGE[kind].source),
]);

function isUsageEventSource(value: unknown): value is UsageEventSource {
  return USAGE_EVENT_SOURCES.has(value);
}

/** A usage event as dispatch, the proxy and the Sandbox counter sign it for the usage counter. */
export type UsageEvent = Readonly<{
  projectId: string;
  userId: string;
  slug: string;
  requests: number;
  responseBytes: number;
  status?: number;
  failureKind?:
    | 'platform-static-asset-timeout'
    | 'platform-static-asset-error'
    | 'platform-static-asset-missing';
  sandboxRuntimeSeconds?: number;
  sandboxInstanceId?: string;
  /** Cumulative server-owned lease generation; from stays fixed across heartbeats. */
  sandboxMeteredFrom?: number;
  sandboxMeteredThrough?: number;
  /** Unique per Browser Run Quick Action, for redelivery deduplication. */
  browserCallId?: string;
  /** Browser time the Quick Action reported in `X-Browser-Ms-Used`. */
  browserMs?: number;
  /** Unique per Cloudflare Images transformation, for redelivery deduplication. */
  imagesCallId?: string;
  enqueuedAt?: number;
  /** Set by the API consumer after resolving the event's ownership period. */
  currentOwner?: boolean;
  /** Current ownership-period boundary, when `currentOwner` is true. */
  ownershipStartedAt?: string;
}>;

export type SignedUsageEnvelope<T = unknown> = Readonly<{
  version: 1 | typeof USAGE_PROTOCOL_VERSION;
  source: UsageEventSource;
  eventId: string;
  event: T;
  signature: string;
}>;

const encoder = new TextEncoder();

function decodeBase64url(value: string): Uint8Array {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function hmac(data: string, secret: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), encoder.encode(data));
}

/**
 * Return the platform-only queue signing key, creating it on first use.
 *
 * Only the root's `usage-events` key is stored in ROUTING. Dispatch can
 * therefore sign request metering without receiving the root key. Tenant
 * Workers have neither ROUTING nor this derived value. Installations that
 * stored a key before derived keys keep it: it was already purpose-separated.
 */
export async function ensureUsageSigningKey(routing: KVNamespace, root: string): Promise<string> {
  const existing = await routing.get(USAGE_SIGNING_KEY_KV_KEY);
  if (existing) {
    return existing;
  }
  const derived = encodeBase64Url((await PlatformKey.derive(root, 'usage-events')).buffer);
  await routing.put(USAGE_SIGNING_KEY_KV_KEY, derived);
  return derived;
}

export async function readUsageSigningKey(routing: KVNamespace): Promise<string | null> {
  return routing.get(USAGE_SIGNING_KEY_KV_KEY, { cacheTtl: 60 });
}

function signedPayload<T>(
  version: SignedUsageEnvelope['version'],
  source: UsageEventSource,
  eventId: string,
  event: T,
): string {
  return JSON.stringify([version, source, eventId, event]);
}

export async function signUsageEvent<T>(
  key: string,
  source: UsageEventSource,
  eventId: string,
  event: T,
): Promise<SignedUsageEnvelope<T>> {
  return {
    version: USAGE_PROTOCOL_VERSION,
    source,
    eventId,
    event,
    signature: encodeBase64Url(
      await hmac(signedPayload(USAGE_PROTOCOL_VERSION, source, eventId, event), key),
    ),
  };
}

export async function verifyUsageEnvelope<T>(
  value: unknown,
  key: string,
): Promise<SignedUsageEnvelope<T> | null> {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const envelope = value as Record<string, unknown>;
  if (
    (envelope.version !== 1 && envelope.version !== USAGE_PROTOCOL_VERSION) ||
    !isUsageEventSource(envelope.source) ||
    typeof envelope.eventId !== 'string' ||
    envelope.eventId.length === 0 ||
    envelope.eventId.length > 256 ||
    typeof envelope.signature !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(envelope.signature) ||
    typeof envelope.event !== 'object' ||
    envelope.event === null ||
    Array.isArray(envelope.event)
  ) {
    return null;
  }
  try {
    const signingKey = await hmacKey(key, 'verify');
    const signature = decodeBase64url(envelope.signature);
    const valid = await crypto.subtle.verify(
      'HMAC',
      signingKey,
      signature.buffer as ArrayBuffer,
      encoder.encode(
        signedPayload(envelope.version, envelope.source, envelope.eventId, envelope.event),
      ),
    );
    return valid ? (envelope as SignedUsageEnvelope<T>) : null;
  } catch {
    return null;
  }
}
