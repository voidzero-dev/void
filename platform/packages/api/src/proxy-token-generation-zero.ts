import { eq } from 'drizzle-orm';
import { hmacSignState, hmacVerifyState } from './auth/hmac.ts';
import type { DbOrTx } from './db/client.ts';
import type { ApiEnv } from './env.ts';
import { isProjectId } from './id.ts';
import { proxyTokenRotationTarget } from './proxy-token-rotation-request.ts';
import {
  isGenerationZeroProxyToken,
  PROXY_TOKEN_KV_CACHE_TTL_SECONDS,
  readProxyTokenState,
} from './proxy-token.ts';
import { projectCleanupJobs } from './schema.ts';

/**
 * Generation-0 tenant tokens: base64url(HMAC-SHA256(root key, projectId)).
 *
 * Remove this file on or after 2027-03-17, once every installation has run the
 * `retire_generation_zero_proxy_tokens` migration and its rotations.
 *
 * Workers deployed before generation 1 still hold one. Only the API holds the
 * root key, so the proxy forwards these checks here, and asks here for the
 * token to present to such a Worker. Nothing mints a generation-0 token for a
 * Worker that does not already hold one.
 *
 * The migration queues a rotation for every project with a live generation-0
 * Worker. A generation-0 token is accepted only while the project's floor is
 * still 0 and a rotation is pending: the effective floor is 1 otherwise, so a
 * project with no generation-0 Worker never accepts one, and a project stops
 * accepting it once its rotation raises the floor.
 */

type GenerationZeroEnv = Pick<ApiEnv['Bindings'], 'ROUTING' | 'JWT_SECRET'>;

/**
 * Checks a generation-0 token. A floor that cannot be read throws
 * `ProxyTokenStateError`.
 */
export async function acceptsGenerationZeroProxyToken(
  db: DbOrTx,
  env: GenerationZeroEnv,
  projectId: string,
  token: string,
): Promise<boolean> {
  if (
    !isProjectId(projectId) ||
    !isGenerationZeroProxyToken(token) ||
    !(await hmacVerifyState(projectId, token, env.JWT_SECRET))
  ) {
    return false;
  }
  const state = await readProxyTokenState(env.ROUTING, projectId, {
    cacheTtl: PROXY_TOKEN_KV_CACHE_TTL_SECONDS,
  });
  if (state.gen > 0) {
    return false;
  }
  const [pending] = await db
    .select({ target: projectCleanupJobs.target })
    .from(projectCleanupJobs)
    .where(eq(projectCleanupJobs.target, proxyTokenRotationTarget(projectId)))
    .limit(1);
  if (!pending) {
    console.warn('[proxy-token] rejected generation 0 without a pending rotation', { projectId });
  }
  return !!pending;
}

/** The token a Worker whose deployment row records generation 0 already holds. */
export function generationZeroSendToken(
  env: GenerationZeroEnv,
  projectId: string,
): Promise<string> {
  return hmacSignState(projectId, env.JWT_SECRET);
}
