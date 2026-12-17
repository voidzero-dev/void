import { isRecord } from '@void/deploy-core';
import type { FLAGS_BINDING } from '@void/deploy-core';
import { deriveProxyInternalAuth, PROXY_INTERNAL_AUTH_HEADER } from '@voidcloud/api/proxy-token';
import { proxyKeyring } from './keyring.ts';
import type { Env } from './types.ts';

// In-memory cache: resource mappings are stable (only change on deploy).
// Persists across requests within the same CF worker isolate.
const cache = new Map<string, string>();

/** @internal Exposed for testing only. */
export function clearResolveCache() {
  cache.clear();
}

/**
 * Resolves a project's binding to its Cloudflare resource ID via the API service binding.
 * Results are cached in-memory per isolate — the first call per binding hits the API,
 * subsequent calls return instantly.
 */
export function resolveResource(
  env: Pick<Env, 'API' | 'PLATFORM_PROXY_KEY'>,
  projectId: string,
  type: 'd1' | 'kv' | 'r2',
  bindingName: string,
): Promise<string>;
export function resolveResource(
  env: Pick<Env, 'API' | 'PLATFORM_PROXY_KEY'>,
  projectId: string,
  type: 'flagship',
  bindingName: typeof FLAGS_BINDING,
): Promise<string | null>;
export async function resolveResource(
  env: Pick<Env, 'API' | 'PLATFORM_PROXY_KEY'>,
  projectId: string,
  type: 'd1' | 'kv' | 'r2' | 'flagship',
  bindingName: string,
): Promise<string | null> {
  const cacheKey = `${projectId}:${type}:${bindingName}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const res = await env.API.fetch(`https://api/internal/resolve-resource/${projectId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROXY_INTERNAL_AUTH_HEADER]: await deriveProxyInternalAuth(
        proxyKeyring(env),
        'resolve-resource',
        projectId,
      ),
    },
    body: JSON.stringify({ type, binding: bindingName }),
  });

  if (type === 'flagship' && res.status === 204) {
    return null;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`Resource resolution failed (${res.status}): ${text}`);
  }

  const data = await res.json<{ cf_id: string }>();
  if (type === 'flagship' && (!isRecord(data) || typeof data.cf_id !== 'string' || !data.cf_id)) {
    throw new Error('Invalid response while resolving the FLAGS binding');
  }
  cache.set(cacheKey, data.cf_id);
  return data.cf_id;
}
