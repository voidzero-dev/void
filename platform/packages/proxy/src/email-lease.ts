/** Lease a customer API token from the platform for a custom-domain send. */

import { deadline, readBytes, within } from '@void/deploy-core/async';
import { hmacSign } from './hmac.ts';
import type { Env } from './types.ts';

export type EmailDomainLease = { kind: 'api_token'; token: string; accountId: string };

const LEASE_DEADLINE_MS = 5000;
const MAX_LEASE_RESPONSE_BYTES = 4 * 1024;

/** The bearer value for the send_raw Authorization header. */
export function leaseBearer(lease: EmailDomainLease): string {
  return lease.token;
}

/**
 * Lease a send credential for a registered domain from the api. Returns
 * null on any failure; the caller maps that to a retryable upstream error.
 */
export async function leaseEmailDomainCredential(
  env: Pick<Env, 'API' | 'EMAIL_SIGNING_SECRET'>,
  domain: string,
  projectId: string,
  deadlineMs = LEASE_DEADLINE_MS,
): Promise<EmailDomainLease | null> {
  if (!env.EMAIL_SIGNING_SECRET) {
    return null;
  }
  using signal = deadline(Math.min(deadlineMs, LEASE_DEADLINE_MS));
  try {
    const token = await hmacSign(
      `email-lease-v1\n${projectId}\n${domain.toLowerCase()}`,
      env.EMAIL_SIGNING_SECRET,
    );
    const res = await within(signal, (signal) =>
      env.API.fetch('https://api/internal/email/domain-credential', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-void-internal': token,
        },
        body: JSON.stringify({ domain, projectId }),
        signal,
      }),
    );
    const declared = res.headers.get('content-length');
    if (!res.ok || !res.body || (declared !== null && !/^\d+$/.test(declared))) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readBytes(res, { limit: MAX_LEASE_RESPONSE_BYTES, signal });
    if (declared !== null && bytes.byteLength !== Number(declared)) {
      return null;
    }
    return parseLease(
      JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)),
    );
  } catch {
    return null;
  }
}

function parseLease(data: unknown): EmailDomainLease | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  const kind = (data as { kind?: unknown }).kind;
  const accountId = (data as { accountId?: unknown }).accountId;
  if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId)) {
    return null;
  }
  if (kind === 'api_token') {
    const token = (data as { token?: unknown }).token;
    return typeof token === 'string' && token.length > 0 ? { kind, token, accountId } : null;
  }
  return null;
}
