import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import type { ApiEnv } from '../env.ts';
import {
  GitHubWebhookRequestError,
  INGRESS_PROOF_HEADER,
  INGRESS_TIMESTAMP_HEADER,
  readBoundedGitHubWebhookBody,
  readGitHubWebhookHeaders,
  validGitHubWebhookIngressSecret,
  verifyGitHubWebhookIngressProof,
} from '../github/webhook-ingress-auth.ts';
import { verifyGithubWebhookSignature } from '../github/webhook-verify.ts';
import { handleVerifiedGitHubWebhook } from './webhooks.ts';

const app = new Hono<ApiEnv>();

/** Fixed service-binding operation used only by the optional GitHub ingress Worker. */
app.post('/', async (context) => {
  const ingressSecret = context.env.GITHUB_WEBHOOK_INGRESS_SECRET;
  const webhookSecret = context.env.GITHUB_WEBHOOK_SECRET;
  if (
    !validGitHubWebhookIngressSecret(ingressSecret) ||
    !webhookSecret ||
    ingressSecret === webhookSecret
  ) {
    return apiError(
      context,
      503,
      'github_webhook_ingress_not_configured',
      'The GitHub webhook ingress is not configured on this platform.',
    );
  }

  let raw: Uint8Array;
  let event: string;
  let deliveryId: string;
  let signature: string;
  try {
    const headers = readGitHubWebhookHeaders(context.req.raw.headers, { requireDelivery: true });
    event = headers.event;
    deliveryId = headers.deliveryId;
    signature = headers.signature;
    raw = await readBoundedGitHubWebhookBody(context.req.raw);
  } catch (error) {
    if (error instanceof GitHubWebhookRequestError) {
      return apiError(context, error.status, error.code, error.message);
    }
    throw error;
  }

  const proofIsValid = await verifyGitHubWebhookIngressProof({
    secret: ingressSecret,
    timestampHeader: context.req.header(INGRESS_TIMESTAMP_HEADER) ?? null,
    proofHeader: context.req.header(INGRESS_PROOF_HEADER) ?? null,
    deliveryId,
    event,
    body: raw,
  });
  if (!proofIsValid) {
    return apiError(
      context,
      401,
      'invalid_ingress_proof',
      'The GitHub webhook ingress proof is missing, expired or invalid.',
    );
  }

  // Verify GitHub independently at the API boundary. The ingress also performs
  // this check before spending a service-binding call, but its assertion is not
  // substituted for the API's own trust decision.
  if (!(await verifyGithubWebhookSignature(raw, signature, webhookSecret))) {
    return apiError(
      context,
      401,
      'invalid_signature',
      'The webhook signature does not match the configured GitHub webhook secret.',
    );
  }

  // The processing handler receives the already-verified raw bytes; no body is
  // parsed or reserialized between GitHub's HMAC check and event dispatch.
  return handleVerifiedGitHubWebhook(context, raw, event);
});

export default app;
