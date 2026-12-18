import { setGlobalProxyFromEnv } from 'node:http';
import { cloudflareBearerAuth, createCloudflareApi } from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiAuth } from '@void/deploy-cloudflare/api';
import { withCloudflareCliHeaders } from './cloudflare-request-headers.ts';
import { resolvePinnedApiBaseUrl } from './provision.ts';

/**
 * Void's Cloudflare API clients. Kept apart from the sign-in module, which loads CLI output, so
 * code the Vite plugin imports (such as the Email Routing checks) can call Cloudflare.
 */

export type CloudflareProjectApiInit = Readonly<{
  /** Defaults to `CLOUDFLARE_API_BASE_URL`, or the API for the compliance region. */
  apiBaseUrl?: string;
  /** Sends each request; defaults to the global `fetch`. Cloudflare's CLI headers are added either way. */
  fetch?: typeof fetch;
}>;

let proxyConfigured = false;

/**
 * Send Cloudflare requests through `HTTP(S)_PROXY`, as the `cf` CLI did. Node's fetch ignores
 * those variables until told to read them, and the setting is process-wide. Every Cloudflare
 * request (sign-in, token refresh, API calls) is made through a client from this module or
 * through the sign-in module, which calls this first.
 */
export function applyCloudflareProxyEnvironment(): void {
  if (proxyConfigured) {
    return;
  }
  proxyConfigured = true;
  const env = process.env;
  if (env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy) {
    setGlobalProxyFromEnv();
  }
}

/** A Cloudflare API client for these credentials. */
export function cloudflareApiForCredentials(
  credentials: Readonly<{ auth: CloudflareApiAuth }>,
  init: CloudflareProjectApiInit = {},
): CloudflareApi {
  applyCloudflareProxyEnvironment();
  return createCloudflareApi({
    auth: credentials.auth,
    baseUrl: (init.apiBaseUrl ?? resolvePinnedApiBaseUrl()).replace(/\/+$/, ''),
    fetch: withCloudflareCliHeaders(init.fetch),
  });
}

/** A Cloudflare API client for one API token, such as the session bearer or a token a command was given. */
export function cloudflareApiForToken(
  token: string,
  init: CloudflareProjectApiInit = {},
): CloudflareApi {
  return cloudflareApiForCredentials({ auth: cloudflareBearerAuth(token) }, init);
}
