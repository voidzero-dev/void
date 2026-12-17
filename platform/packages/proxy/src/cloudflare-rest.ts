import {
  apiPath,
  cloudflareBearerAuth,
  CloudflareApiError,
  CloudflareApiTimeoutError,
  createCloudflareApi,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import type { Context } from 'hono';
import type { ProxyEnv } from './types.ts';

/** With the `u` flag, matches a surrogate only when it is not part of a pair. */
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/**
 * How long a REST fallback may spend reading a buffered body. The client's own deadline
 * stops at the headers of a raw response; a streamed body is the caller's to bound.
 */
export const REST_BODY_DEADLINE_MS = 60_000;

/** Error for a key {@link restObjectPath} refuses. */
export const INVALID_REST_KEY =
  'key must be well-formed Unicode and not empty, "." or ".." when the project has no deployed Worker';

/**
 * The installation token's REST client for fallbacks. It never retries: the token is shared
 * with deploys, and a tenant's binding call fails like the binding would.
 */
export function proxyCloudflareApi(env: ProxyEnv['Bindings']): CloudflareApi {
  return createCloudflareApi({
    auth: cloudflareBearerAuth(env.CF_API_TOKEN),
    retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
  });
}

/**
 * The REST fallback path of one KV value or R2 object, or null when the key
 * can't be a single path segment. `encodeURIComponent` keeps dots, so an
 * empty, `.` or `..` key would resolve to the namespace or bucket itself,
 * which the installation token can read, overwrite or delete. A key with an
 * unpaired surrogate can't be encoded at all. Every other key encodes to one
 * segment. The Worker binding path takes keys as data and never builds this path.
 */
export function restObjectPath(
  accountId: string,
  store: 'kv' | 'r2',
  resourceId: string,
  key: string,
): string | null {
  if (key === '' || key === '.' || key === '..' || UNPAIRED_SURROGATE.test(key)) {
    return null;
  }
  return store === 'kv'
    ? apiPath`/accounts/${accountId}/storage/kv/namespaces/${resourceId}/values/${key}`
    : apiPath`/accounts/${accountId}/r2/buckets/${resourceId}/objects/${key}`;
}

/**
 * The proxy's answer when a REST fallback fails: a Cloudflare refusal is a 502 naming its
 * status, as before; a request or body read past its deadline is a 504. Anything else
 * (a dropped connection) is rethrown.
 */
export function restFallbackFailure(
  context: Context<ProxyEnv>,
  operation: string,
  error: unknown,
): Response {
  if (error instanceof CloudflareApiError) {
    return context.json({ error: `${operation} failed`, status: error.status }, 502);
  }
  if (
    error instanceof CloudflareApiTimeoutError ||
    (error instanceof DOMException && error.name === 'TimeoutError')
  ) {
    return context.json({ error: `${operation} timed out` }, 504);
  }
  throw error;
}

/** A Cloudflare answer that the addressed object does not exist. */
export function isRestNotFound(error: unknown): boolean {
  return error instanceof CloudflareApiError && error.status === 404;
}
