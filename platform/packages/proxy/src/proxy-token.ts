import {
  createProxyTokenStateCache,
  isGenerationZeroProxyToken,
  ProxyTokenStateError,
  verifyProxyToken,
} from '@voidcloud/api/proxy-token';
import { authorizeProxyRequest } from './authorize.ts';
import { proxyKeyring } from './keyring.ts';
import type { Env } from './types.ts';

// One floor cache per isolate, shared by every request it serves.
const stateCache = createProxyTokenStateCache();

// Remove on or after 2027-03-17 with generation-0 tokens. Accepted generation-0
// tokens, kept as long as a floor, so a Worker that still holds one costs one
// API call per isolate every 15 seconds rather than one per request.
const GENERATION_ZERO_TTL_MS = 15_000;
const GENERATION_ZERO_MAX_ENTRIES = 1000;
const generationZeroAccepted = new Map<string, number>();

/** @internal Exposed for testing only. */
export function clearProxyTokenStateCache() {
  stateCache.clear();
  generationZeroAccepted.clear();
}

/**
 * Only the API holds the root key a generation-0 token is signed with, and only
 * it knows whether the project's rotation away from generation 0 is pending.
 */
async function verifyGenerationZeroToken(
  env: Pick<Env, 'API' | 'PLATFORM_PROXY_KEY'>,
  projectId: string,
  token: string,
): Promise<'ok' | 'invalid' | 'unavailable'> {
  const key = `${projectId}\n${token}`;
  const acceptedAt = generationZeroAccepted.get(key);
  if (acceptedAt !== undefined && Date.now() - acceptedAt < GENERATION_ZERO_TTL_MS) {
    return 'ok';
  }
  generationZeroAccepted.delete(key);
  const authorization = await authorizeProxyRequest(env, {
    kind: 'generation-zero-token',
    projectId,
    token,
  });
  if (!authorization.ok) {
    return authorization.status === 503 ? 'unavailable' : 'invalid';
  }
  generationZeroAccepted.set(key, Date.now());
  if (generationZeroAccepted.size > GENERATION_ZERO_MAX_ENTRIES) {
    const oldest = generationZeroAccepted.keys().next().value;
    if (oldest !== undefined) {
      generationZeroAccepted.delete(oldest);
    }
  }
  return 'ok';
}

/**
 * Checks a tenant's project token against its accept floor. A floor that
 * cannot be read or is malformed is `'unavailable'`, never accepted.
 */
export async function verifyTenantProxyToken(
  env: Pick<Env, 'ROUTING' | 'API' | 'PLATFORM_PROXY_KEY'>,
  projectId: string,
  token: string,
): Promise<'ok' | 'invalid' | 'unavailable'> {
  if (isGenerationZeroProxyToken(token)) {
    return verifyGenerationZeroToken(env, projectId, token);
  }
  try {
    const valid = await verifyProxyToken({
      keyring: proxyKeyring(env),
      projectId,
      token,
      readState: () => stateCache.read(env.ROUTING, projectId),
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
