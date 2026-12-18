import { ProxyKeyring } from '@void/platform/platform-key';
import type { Context } from 'hono';
import { apiError } from './api-error.ts';
import type { DbOrTx } from './db/client.ts';
import type { ApiEnv } from './env.ts';
import { isProjectId } from './id.ts';
import { acceptsGenerationZeroProxyToken } from './proxy-token-generation-zero.ts';
import {
  isGenerationZeroProxyToken,
  PROXY_INTERNAL_AUTH_HEADER,
  PROXY_TOKEN_KV_CACHE_TTL_SECONDS,
  ProxyTokenStateError,
  readProxyTokenState,
  verifyProxyInternalAuth,
  verifyProxyToken,
} from './proxy-token.ts';
import type { ProxyInternalRoute } from './proxy-token.ts';

/**
 * Checks a tenant project token against the project's accept floor. A floor
 * that cannot be read or is malformed is `'unavailable'`, never accepted.
 */
export async function checkTenantProxyToken(
  db: DbOrTx,
  env: Pick<ApiEnv['Bindings'], 'ROUTING' | 'JWT_SECRET'>,
  projectId: string,
  token: string,
): Promise<'ok' | 'invalid' | 'unavailable'> {
  try {
    const valid = isGenerationZeroProxyToken(token)
      ? await acceptsGenerationZeroProxyToken(db, env, projectId, token)
      : await verifyProxyToken({
          keyring: ProxyKeyring.fromRoot(env.JWT_SECRET),
          projectId,
          token,
          readState: () =>
            readProxyTokenState(env.ROUTING, projectId, {
              cacheTtl: PROXY_TOKEN_KV_CACHE_TTL_SECONDS,
            }),
        });
    return valid ? 'ok' : 'invalid';
  } catch (error) {
    if (error instanceof ProxyTokenStateError) {
      console.error('[proxy-token] state unavailable', { projectId, error });
      return 'unavailable';
    }
    throw error;
  }
}

/**
 * Authenticates the proxy on an internal metadata route. The proxy signs
 * `x-void-proxy-internal` with its own key, bound to the route and project.
 * Tenant project tokens are not accepted here.
 *
 * Returns null when the call may proceed, else the error response.
 */
export async function requireProxyInternalAuth(
  context: Context<ApiEnv>,
  route: ProxyInternalRoute,
  projectId: string,
): Promise<Response | null> {
  const proxyAuth = context.req.header(PROXY_INTERNAL_AUTH_HEADER);
  if (!proxyAuth) {
    return apiError(
      context,
      401,
      'internal_auth_required',
      'Send the proxy internal credential for this route.',
    );
  }
  if (
    !isProjectId(projectId) ||
    !(await verifyProxyInternalAuth(
      ProxyKeyring.fromRoot(context.env.JWT_SECRET),
      route,
      projectId,
      proxyAuth,
    ))
  ) {
    return apiError(
      context,
      403,
      'invalid_internal_auth',
      'The proxy internal credential is not valid for this route and project.',
    );
  }
  return null;
}
