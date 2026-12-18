import { isRecord } from '@void/deploy-core';
import type { FLAGS_BINDING } from '@void/deploy-core';
import { isolateCache } from '@void/deploy-core/async';
import { deriveProxyInternalAuth, PROXY_INTERNAL_AUTH_HEADER } from '@voidcloud/api/proxy-token';
import { hmacSign } from './hmac.ts';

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
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
  type: 'd1' | 'kv' | 'r2',
  bindingName: string,
): Promise<string>;
export function resolveResource(
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
  type: 'flagship',
  bindingName: typeof FLAGS_BINDING,
): Promise<string | null>;
export async function resolveResource(
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
  type: 'd1' | 'kv' | 'r2' | 'flagship',
  bindingName: string,
): Promise<string | null> {
  const cacheKey = `${projectId}:${type}:${bindingName}`;
  return resolvedResources.get(cacheKey, () =>
    fetchResourceId(api, jwtSecret, projectId, type, bindingName),
  );
}

async function fetchResourceId(
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
  type: 'd1' | 'kv' | 'r2' | 'flagship',
  bindingName: string,
): Promise<string | null> {
  const res = await api.fetch(`https://api/internal/resolve-resource/${projectId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROXY_INTERNAL_AUTH_HEADER]: await deriveProxyInternalAuth(
        jwtSecret,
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

/**
 * Verifies that an actor still has deploy-equivalent project access through
 * the API service binding. The endpoint keeps its legacy name during rollout.
 */
export async function verifyProjectDeployAccess(
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
  userId: string,
  jwt?: string,
  accessAssertion?: string,
  proxyOrigin?: string,
): Promise<boolean> {
  try {
    if (!proxyOrigin || new URL(proxyOrigin).origin !== proxyOrigin) {
      return false;
    }
    const token = await hmacSign(ownerVerificationMessage(projectId, proxyOrigin), jwtSecret);
    const res = await api.fetch(`https://api/internal/verify-owner/${projectId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-void-internal': token,
      },
      body: JSON.stringify({
        userId,
        ...(jwt ? { jwt } : {}),
        ...(accessAssertion ? { accessAssertion } : {}),
        proxyOrigin,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function ownerVerificationMessage(projectId: string, proxyOrigin: string): string {
  return `void-proxy-owner-v2\n${projectId}\n${proxyOrigin}`;
}

/** Revalidate the authority from which a scoped prerender credential was derived. */
export async function verifyPrerenderAuthority(
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
  userId: string,
  provenance: { buildId?: string; credentialId?: string },
): Promise<boolean> {
  try {
    const res = await api.fetch(`https://api/internal/verify-prerender-build/${projectId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PROXY_INTERNAL_AUTH_HEADER]: await deriveProxyInternalAuth(
          jwtSecret,
          'verify-prerender-build',
          projectId,
        ),
      },
      body: JSON.stringify({ userId, ...provenance }),
    });
    if (res.status === 400 && !provenance.buildId && !provenance.credentialId) {
      // The previous API revision required provenance here. Preserve manual
      // prerenders while the proxy and API revisions overlap during rollout.
      const body = await res.json<{ error?: unknown }>().catch(() => null);
      return body?.error === 'userId and credential provenance required';
    }
    return res.ok;
  } catch {
    // Project-data access fails closed if the revocation authority is
    // unavailable. A build can retry without widening its credential.
    return false;
  }
}
