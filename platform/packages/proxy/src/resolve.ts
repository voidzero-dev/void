import { isRecord } from '@void/deploy-core';
import type { FLAGS_BINDING } from '@void/deploy-core';
import { isolateCache } from '@void/deploy-core/async';
import { deriveProxyInternalAuth, PROXY_INTERNAL_AUTH_HEADER } from '@voidcloud/api/proxy-token';
import { proxyKeyring } from './keyring.ts';
import type { Env } from './types.ts';

// Resource mappings are stable (they only change on deploy), so each isolate
// keeps the ones it has resolved. A binding the project lacks now may exist
// after its next deploy, so a missing one weighs too much to keep.
const RESOLVED_RESOURCES = {
  max: 4096,
  weight: { of: (resourceId: string | null) => (resourceId ? 0 : Infinity), max: 0 },
};
let resolvedResources = isolateCache<string, string | null>(RESOLVED_RESOURCES);

/** @internal Exposed for testing only. */
export function clearResolveCache() {
  resolvedResources = isolateCache(RESOLVED_RESOURCES);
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
  return resolvedResources.get(cacheKey, () => fetchResourceId(env, projectId, type, bindingName));
}

async function fetchResourceId(
  env: Pick<Env, 'API' | 'PLATFORM_PROXY_KEY'>,
  projectId: string,
  type: 'd1' | 'kv' | 'r2' | 'flagship',
  bindingName: string,
): Promise<string | null> {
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
  return data.cf_id;
}
