import { createHash } from 'node:crypto';
import type { CloudflareWorkerBinding } from '@void/deploy-cloudflare/api';
import type { RateLimitManifestBinding } from '@void/deploy-core';

/**
 * A manifest's rate limiters, with an ID that belongs to `owner` alone. Cloudflare shares the
 * counts of an ID across the account, so two projects that both chose `1001` would use up each
 * other's limits. The owner is a project, or a security scan's copy of one.
 *
 * The ID is a hash, so nothing is stored or cleaned up, and a project keeps its counts through a
 * deploy or rollback. It keeps the app's own ID in it, not the binding's name, so bindings that
 * share an ID share counts, as they do on Cloudflare. Cloudflare takes a whole number: 53 bits
 * stay exact wherever it's read as a JavaScript one.
 */
export function rateLimitUploadBindings(
  owner: string,
  limiters: ReadonlyArray<RateLimitManifestBinding> | undefined,
): Array<CloudflareWorkerBinding> {
  return (limiters ?? []).map((limiter) => {
    const digest = createHash('sha256').update(`${owner}:${limiter.namespace_id}`).digest();
    return {
      type: 'ratelimit',
      ...limiter,
      namespace_id: (digest.readBigUInt64BE(0) >> 11n).toString(),
    };
  });
}
