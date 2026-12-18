import { hex, sha256Hex } from '@void/deploy-core';
import { BodyTooLarge, hmacKey, readBytes } from '@void/deploy-core/async';

const encoder = new TextEncoder();

export const GITHUB_WEBHOOK_MAX_BODY_BYTES = 25 * 1024 * 1024;
const GITHUB_WEBHOOK_INGRESS_MAX_AGE_SECONDS = 5 * 60;
const GITHUB_WEBHOOK_INGRESS_FUTURE_SKEW_SECONDS = 30;

export const GITHUB_EVENT_HEADER = 'X-GitHub-Event';
export const GITHUB_DELIVERY_HEADER = 'X-GitHub-Delivery';
export const GITHUB_SIGNATURE_HEADER = 'X-Hub-Signature-256';
export const INGRESS_TIMESTAMP_HEADER = 'X-Void-GitHub-Ingress-Timestamp';
export const INGRESS_PROOF_HEADER = 'X-Void-GitHub-Ingress-Proof';

const EVENT_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const DELIVERY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/i;

const GITHUB_WEBHOOK_REQUEST_MESSAGES = {
  body_too_large: `The webhook body is larger than ${GITHUB_WEBHOOK_MAX_BODY_BYTES} bytes.`,
  invalid_content_length: 'The Content-Length header does not match the webhook body.',
  invalid_content_type: 'Webhook requests must use Content-Type application/json.',
  invalid_delivery: `The ${GITHUB_DELIVERY_HEADER} header is missing or malformed.`,
  invalid_event: `The ${GITHUB_EVENT_HEADER} header is missing or malformed.`,
  invalid_signature_header: `The ${GITHUB_SIGNATURE_HEADER} header is missing or malformed.`,
} as const;

/** A webhook request rejected before its signature is checked; `code` is its API error code. */
export class GitHubWebhookRequestError extends Error {
  constructor(
    readonly code: keyof typeof GITHUB_WEBHOOK_REQUEST_MESSAGES,
    readonly status: 400 | 413,
  ) {
    super(GITHUB_WEBHOOK_REQUEST_MESSAGES[code]);
  }
}

type GitHubWebhookHeaders = { event: string; deliveryId: string | null; signature: string };

export function readGitHubWebhookHeaders(
  headers: Headers,
  options: { requireDelivery: true },
): GitHubWebhookHeaders & { deliveryId: string };
export function readGitHubWebhookHeaders(
  headers: Headers,
  options: { requireDelivery: boolean },
): GitHubWebhookHeaders;
export function readGitHubWebhookHeaders(
  headers: Headers,
  options: { requireDelivery: boolean },
): GitHubWebhookHeaders {
  const contentType = headers.get('Content-Type');
  if (contentType?.toLowerCase() !== 'application/json') {
    throw new GitHubWebhookRequestError('invalid_content_type', 400);
  }

  const event = headers.get(GITHUB_EVENT_HEADER);
  if (!event || !EVENT_PATTERN.test(event)) {
    throw new GitHubWebhookRequestError('invalid_event', 400);
  }

  const deliveryId = headers.get(GITHUB_DELIVERY_HEADER);
  if (
    (options.requireDelivery && !deliveryId) ||
    (deliveryId && !DELIVERY_PATTERN.test(deliveryId))
  ) {
    throw new GitHubWebhookRequestError('invalid_delivery', 400);
  }

  const signature = headers.get(GITHUB_SIGNATURE_HEADER);
  if (!signature || !SIGNATURE_PATTERN.test(signature)) {
    throw new GitHubWebhookRequestError('invalid_signature_header', 400);
  }

  return { event, deliveryId, signature };
}

export async function readBoundedGitHubWebhookBody(request: Request): Promise<Uint8Array> {
  const contentLength = request.headers.get('Content-Length');
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || !Number.isSafeInteger(Number(contentLength)))
  ) {
    throw new GitHubWebhookRequestError('invalid_content_length', 400);
  }
  let body: Uint8Array;
  try {
    body = await readBytes(request, { limit: GITHUB_WEBHOOK_MAX_BODY_BYTES });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new GitHubWebhookRequestError('body_too_large', 413);
    }
    throw error;
  }
  if (contentLength !== null && Number(contentLength) !== body.byteLength) {
    throw new GitHubWebhookRequestError('invalid_content_length', 400);
  }
  return body;
}

export function validGitHubWebhookIngressSecret(secret: string | undefined): secret is string {
  if (!secret) {
    return false;
  }
  const size = encoder.encode(secret).byteLength;
  return size >= 32 && size <= 512;
}

async function canonicalIngressProof(args: {
  timestampSeconds: number;
  deliveryId: string;
  event: string;
  body: Uint8Array;
}): Promise<string> {
  return [
    'void-github-webhook-ingress-v1',
    String(args.timestampSeconds),
    args.deliveryId,
    args.event,
    await sha256Hex(args.body.slice()),
  ].join('\n');
}

export async function createGitHubWebhookIngressProof(args: {
  secret: string;
  timestampSeconds: number;
  deliveryId: string;
  event: string;
  body: Uint8Array;
}): Promise<string> {
  const canonical = await canonicalIngressProof(args);
  const signature = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(args.secret, 'sign'),
    encoder.encode(canonical),
  );
  return `sha256=${hex(new Uint8Array(signature))}`;
}

export async function verifyGitHubWebhookIngressProof(args: {
  secret: string;
  timestampHeader: string | null;
  proofHeader: string | null;
  deliveryId: string;
  event: string;
  body: Uint8Array;
  nowMs?: number;
}): Promise<boolean> {
  if (!args.timestampHeader || !/^\d{10,12}$/.test(args.timestampHeader)) {
    return false;
  }
  if (!args.proofHeader || !SIGNATURE_PATTERN.test(args.proofHeader)) {
    return false;
  }
  const timestampSeconds = Number(args.timestampHeader);
  const nowSeconds = Math.floor((args.nowMs ?? Date.now()) / 1000);
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    timestampSeconds > nowSeconds + GITHUB_WEBHOOK_INGRESS_FUTURE_SKEW_SECONDS ||
    nowSeconds - timestampSeconds > GITHUB_WEBHOOK_INGRESS_MAX_AGE_SECONDS
  ) {
    return false;
  }

  const supplied = args.proofHeader.slice('sha256='.length);
  const signature = new Uint8Array(supplied.length / 2);
  for (let index = 0; index < signature.length; index++) {
    signature[index] = Number.parseInt(supplied.slice(index * 2, index * 2 + 2), 16);
  }
  const canonical = await canonicalIngressProof({
    timestampSeconds,
    deliveryId: args.deliveryId,
    event: args.event,
    body: args.body,
  });
  return crypto.subtle.verify(
    'HMAC',
    await hmacKey(args.secret, 'verify'),
    signature,
    encoder.encode(canonical),
  );
}
