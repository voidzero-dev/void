import { isRecord } from '@void/deploy-core';
import {
  deriveProxyInternalAuth,
  deriveProxyToken,
  PROXY_INTERNAL_AUTH_HEADER,
} from '@voidcloud/api/proxy-token';
import { proxyKeyring } from './keyring.ts';
import type { Env, ProxyApiBindings } from './types.ts';

type WorkerResolution = Readonly<{
  workerName: string;
  deploymentId: string;
  /** The token the active Worker holds, for the generation its deployment row records. */
  proxyToken: string;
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
  env: ProxyApiBindings,
  projectId: string,
): Promise<WorkerResolution | null> {
  const keyring = proxyKeyring(env);
  const res = await env.API.fetch(`https://api/internal/resolve-worker/${projectId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROXY_INTERNAL_AUTH_HEADER]: await deriveProxyInternalAuth(
        keyring,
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

  const data = await res.json<Partial<Record<keyof WorkerResolution | 'proxyTokenGen', unknown>>>();
  if (
    typeof data.workerName !== 'string' ||
    typeof data.deploymentId !== 'string' ||
    !isGeneration(data.proxyTokenGen)
  ) {
    throw new Error('worker resolution returned an invalid response');
  }
  return {
    workerName: data.workerName,
    deploymentId: data.deploymentId,
    // Only the API can make a generation-0 token, so it sends that token itself;
    // deriving one throws. Remove on or after 2027-03-17.
    proxyToken:
      data.proxyTokenGen === 0 && typeof data.proxyToken === 'string'
        ? data.proxyToken
        : await deriveProxyToken(keyring, projectId, data.proxyTokenGen),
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
    resolution = await resolveWorker(env, projectId);
  } catch {
    return options.fallbackOnDispatchError
      ? null
      : Response.json({ error: 'active worker resolution failed' }, { status: 502 });
  }
  if (!resolution) {
    return null;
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
    // Sent exactly once. An older Worker runs the app's middleware before its
    // `/__void/*` handler checks the token, so a rejected request is not free
    // to replay.
    const res = await worker.fetch(`https://worker/__void${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-void-internal': resolution.proxyToken,
      },
      body: JSON.stringify(body),
      redirect: 'manual',
    });

    // An older Worker's app, such as its sign-in middleware, answered instead of the binding.
    // Following the redirect would return its page as the operation's result.
    if (res.status >= 300 && res.status < 400) {
      return options.fallbackOnDispatchError
        ? null
        : Response.json(
            {
              error:
                'the deployed app redirected this call instead of running it; deploy the app again',
            },
            { status: 502 },
          );
    }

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
