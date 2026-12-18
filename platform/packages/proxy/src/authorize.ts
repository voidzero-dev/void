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
  error: 'authorization_unavailable',
  message: 'The platform could not authorize this request. Retry shortly.',
};

function readGrant(value: unknown): ProxyAuthorizationGrant | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const { principal, projectId } = value as { principal?: unknown; projectId?: unknown };
  if (principal === 'session' || principal === 'tenant') {
    return { principal };
  }
  return principal === 'credential' && typeof projectId === 'string'
    ? { principal, projectId }
    : null;
}

function readRefusal(status: 401 | 403 | 503, value: unknown): ProxyAuthorization {
  if (typeof value !== 'object' || value === null) {
    return UNAVAILABLE;
  }
  const { error, message } = value as { error?: unknown; message?: unknown };
  return typeof error === 'string' && typeof message === 'string'
    ? { ok: false, status, error, message }
    : UNAVAILABLE;
}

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
  const value: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const grant = readGrant(value);
    return grant ? { ok: true, grant } : UNAVAILABLE;
  }
  if (response.status === 401 || response.status === 403 || response.status === 503) {
    return readRefusal(response.status, value);
  }
  return UNAVAILABLE;
}
