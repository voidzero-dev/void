import type {
  ProxyAuthorizationGrant,
  ProxyAuthorizationRequest,
} from '@voidcloud/api/proxy-token';
import {
  PROXY_AUTHORIZATION_PATH,
  PROXY_INTERNAL_AUTH_HEADER,
  signProxyAuthorization,
} from '@voidcloud/api/proxy-token';
import { proxyKeyring } from './keyring.ts';
import type { Env } from './types.ts';

/** The API's answer, or the refusal to relay to the caller as `{ error, message }`. */
export type ProxyAuthorization =
  | Readonly<{ ok: true; grant: ProxyAuthorizationGrant }>
  | Readonly<{ ok: false; status: 401 | 403 | 503; error: string; message: string }>;

const UNAVAILABLE: ProxyAuthorization = {
  ok: false,
  status: 503,
  error: 'authorization-unavailable',
  message: 'The platform could not authorize this request. Retry shortly.',
};

/**
 * Asks the API's one authorization route about a bearer or a generation-0
 * tenant token. The proxy holds no root key, so it cannot check either itself.
 * A failed call fails closed as 503.
 */
export async function authorizeProxyRequest(
  env: Pick<Env, 'API' | 'PLATFORM_PROXY_KEY'>,
  request: ProxyAuthorizationRequest,
): Promise<ProxyAuthorization> {
  const body = JSON.stringify(request);
  let response: Response;
  try {
    response = await env.API.fetch(`https://api${PROXY_AUTHORIZATION_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PROXY_INTERNAL_AUTH_HEADER]: await signProxyAuthorization(proxyKeyring(env), body),
      },
      body,
    });
  } catch (error) {
    console.error('[authorize-proxy] request failed', { error });
    return UNAVAILABLE;
  }
  // The API Worker is this release's own service binding, so its answers are typed here, at the
  // one boundary, rather than checked field by field. Anything unreadable fails closed.
  const status = response.status;
  if (response.ok) {
    const grant = await response.json<ProxyAuthorizationGrant>().catch(() => null);
    return grant ? { ok: true, grant } : UNAVAILABLE;
  }
  if (status === 401 || status === 403 || status === 503) {
    const refusal = await response
      .json<Readonly<{ error: string; message: string }>>()
      .catch(() => null);
    return refusal
      ? { ok: false, status, error: refusal.error, message: refusal.message }
      : UNAVAILABLE;
  }
  return UNAVAILABLE;
}
