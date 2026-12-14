import { isRecord } from '@void/deploy-core';
import {
  deriveProxyInternalAuth,
  PROXY_INTERNAL_AUTH_HEADER,
  ProxyTokenStateError,
} from '@voidcloud/api/proxy-token';
import { tenantSendToken } from './proxy-token.ts';
import type { Env } from './types.ts';

type WorkerResolution = Readonly<{
  workerName: string;
  deploymentId: string;
  /** Generation of the token the active Worker holds, when the API reports it. */
  proxyTokenGen?: number;
  /** The owner plan's per-invocation limits, the same ones fetch dispatches with. */
  limits?: DynamicDispatchLimits;
}>;

type DispatchOptions = Readonly<{
  /** Read-only operations may retry through their REST fallback after a transport failure. */
  fallbackOnDispatchError?: boolean;
}>;

/**
 * Resolve the active deployment's worker through the API service binding.
 *
 * This lookup intentionally runs for every operation. The project id is stable,
 * while rollback changes the active deployment and therefore the worker name.
 */
async function resolveWorker(
  api: Fetcher,
  jwtSecret: string,
  projectId: string,
): Promise<WorkerResolution | null> {
  const res = await api.fetch(`https://api/internal/resolve-worker/${projectId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROXY_INTERNAL_AUTH_HEADER]: await deriveProxyInternalAuth(
        jwtSecret,
        'resolve-worker',
        projectId,
      ),
    },
  });

  if (res.status === 404 || res.status === 409) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`worker resolution failed with status ${res.status}`);
  }

  const data = await res.json<Partial<Record<keyof WorkerResolution, unknown>>>();
  if (typeof data.workerName !== 'string' || typeof data.deploymentId !== 'string') {
    throw new Error('worker resolution returned an invalid response');
  }
  return {
    workerName: data.workerName,
    deploymentId: data.deploymentId,
    ...(isGeneration(data.proxyTokenGen) ? { proxyTokenGen: data.proxyTokenGen } : {}),
    ...(isRecord(data.limits) ? { limits: data.limits } : {}),
  };
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Dispatch a binding operation to the user's deployed worker via Workers for Platforms.
 * The user worker handles it via native D1/KV/R2 bindings at the `/__void/*` route.
 *
 * Returns the Response if successful, or null if the worker doesn't support /__void
 * (404 = old deploy without the handler → caller should fall back to REST API).
 */
export async function dispatchToWorker(
  env: Env,
  projectId: string,
  path: string,
  body: Record<string, unknown>,
  options: DispatchOptions = {},
): Promise<Response | null> {
  let resolution: WorkerResolution | null;
  try {
    resolution = await resolveWorker(env.API, env.JWT_SECRET, projectId);
  } catch {
    return options.fallbackOnDispatchError
      ? null
      : Response.json({ error: 'active worker resolution failed' }, { status: 502 });
  }
  if (!resolution) {
    return null;
  }

  let token: string;
  try {
    token = await tenantSendToken(env, projectId, resolution.proxyTokenGen);
  } catch (error) {
    if (!(error instanceof ProxyTokenStateError)) {
      throw error;
    }
    console.error('[proxy-token] state unavailable', { projectId, error });
    return options.fallbackOnDispatchError
      ? null
      : Response.json({ error: 'project token state unavailable' }, { status: 502 });
  }

  let worker: Fetcher;
  try {
    worker = resolution.limits
      ? env.DISPATCH.get(resolution.workerName, {}, { limits: resolution.limits })
      : env.DISPATCH.get(resolution.workerName);
  } catch {
    return null;
  }

  try {
    // Sent exactly once. The Worker's own middleware runs before its
    // `/__void/*` handler checks the token, so a rejected request is not free
    // to replay.
    const res = await worker.fetch(`https://worker/__void${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-void-internal': token,
      },
      body: JSON.stringify(body),
    });

    // 404 means old deploy without /__void handler → fall back
    if (res.status === 404) {
      return null;
    }

    return res;
  } catch {
    // A write may already have committed before a response/transport failure.
    // Only explicitly read-only callers may replay through a REST fallback.
    return options.fallbackOnDispatchError
      ? null
      : Response.json(
          { error: 'worker dispatch failed; operation result is unknown' },
          { status: 502 },
        );
  }
}

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';

/** Error for a key {@link restObjectUrl} refuses. */
export const INVALID_REST_KEY =
  'key must not be empty, "." or ".." when the project has no deployed Worker';

/**
 * The REST fallback URL of one KV value or R2 object, or null when the key
 * can't be a single path segment. `encodeURIComponent` keeps dots, so an
 * empty, `.` or `..` key would resolve to the namespace or bucket itself,
 * which the installation token can read, overwrite or delete. Every other
 * key encodes to one segment. The Worker binding path takes keys as data and
 * never builds this URL.
 */
export function restObjectUrl(
  accountId: string,
  store: 'kv' | 'r2',
  resourceId: string,
  key: string,
): string | null {
  if (key === '' || key === '.' || key === '..') {
    return null;
  }
  const objects =
    store === 'kv'
      ? `storage/kv/namespaces/${resourceId}/values`
      : `r2/buckets/${resourceId}/objects`;
  return `${CLOUDFLARE_API}/accounts/${accountId}/${objects}/${encodeURIComponent(key)}`;
}
