import type { PlanLimits } from './tiers.ts';
import type { DeployManifest } from './types.ts';

/**
 * Compute the `dispatchLimits` blob `buildRoutingJson` embeds in a routing
 * entry, honoring optional per-project `manifest.limits` overrides.
 *
 * - Override present: clamp to the plan's `maxCpuMsPerRequest` when that
 *   ceiling is non-zero (rollback under a downgraded plan clamps, never
 *   rejects — ingest is where over-ceiling requests get a 400), otherwise
 *   pass it through verbatim.
 * - No override: fall back to the plan default `cpuMsPerRequest` (0 = no
 *   cpuMs key).
 * - An override that is not a safe integer >= 1 is treated as absent and
 *   falls back to the plan default. A rollback replays a stored manifest,
 *   and a manifest stored before ingest validated `limits` can carry an
 *   out-of-domain value that must not erase or corrupt the plan cap.
 * - `subRequests` works the same way against the plan's `subRequestsPerInvocation`, which is
 *   both the default and the ceiling (0 = no default and no ceiling).
 *
 * Returns `null` when neither limit is set so the routing entry omits the
 * `limits` key entirely.
 */
export function computeDispatchLimits(
  planLimits: PlanLimits,
  manifestLimits: DeployManifest['limits'] | null | undefined,
): { cpuMs?: number; subRequests?: number } | null {
  const rawRequested = manifestLimits?.cpuMs;
  const requested =
    typeof rawRequested === 'number' && Number.isSafeInteger(rawRequested) && rawRequested >= 1
      ? rawRequested
      : undefined;
  const max = planLimits.maxCpuMsPerRequest;
  const cpuMs =
    requested !== undefined
      ? max > 0
        ? Math.min(requested, max)
        : requested
      : planLimits.cpuMsPerRequest > 0
        ? planLimits.cpuMsPerRequest
        : undefined;
  const rawSubRequests = manifestLimits?.subRequests;
  const requestedSubRequests =
    typeof rawSubRequests === 'number' &&
    Number.isSafeInteger(rawSubRequests) &&
    rawSubRequests >= 1
      ? rawSubRequests
      : undefined;
  const planSubRequests = planLimits.subRequestsPerInvocation;
  const subRequests =
    requestedSubRequests !== undefined
      ? planSubRequests > 0
        ? Math.min(requestedSubRequests, planSubRequests)
        : requestedSubRequests
      : planSubRequests > 0
        ? planSubRequests
        : undefined;
  if (!cpuMs && !subRequests) {
    return null;
  }
  return {
    ...(cpuMs ? { cpuMs } : {}),
    ...(subRequests ? { subRequests } : {}),
  };
}

export type DispatchLimits = ReturnType<typeof computeDispatchLimits>;

/**
 * A tenant Worker from the dispatch namespace, run under `limits` from
 * {@link computeDispatchLimits}. Every platform call into tenant code goes
 * through this, so no path runs a project without its plan's limits; the one
 * exception is a deploy's migrations, see {@link getDeployTimeWorker}.
 */
export function getLimitedUserWorker(
  dispatch: DispatchNamespace,
  workerName: string,
  limits: DispatchLimits | undefined,
): Fetcher {
  return limits ? dispatch.get(workerName, {}, { limits }) : dispatch.get(workerName);
}

/**
 * What a deploy asks of the new Worker before cutover. Probes and prerender
 * prewarm are requests like any other and run under the project's per-request
 * limits. Migrations (app, auth and the reconcile of an interrupted app run)
 * run once per deploy and may need more than one request's budget, so they
 * run without them.
 */
export type DeployWorkerCall = 'probe' | 'prewarm' | 'migration';

/** The part of a tenant Worker a deploy calls. */
export type DeployWorker = Pick<Fetcher, 'fetch'>;

/** A deploy-time call into the new Worker that went over its CPU or subrequest limit. */
export class DispatchLimitError extends Error {}

/**
 * The new Worker for one kind of deploy-time call. Under limits, Cloudflare's
 * exception for going over one becomes a {@link DispatchLimitError} that says
 * which limit and where it came from. A redirect is returned, not followed: the
 * deploy asked for this path, and another page's answer must not stand in for it.
 */
export function getDeployTimeWorker(
  dispatch: DispatchNamespace,
  workerName: string,
  source: Readonly<{
    planLimits: PlanLimits;
    manifestLimits: DeployManifest['limits'] | null | undefined;
  }>,
  call: DeployWorkerCall,
): DeployWorker {
  const limits =
    call === 'migration'
      ? undefined
      : computeDispatchLimits(source.planLimits, source.manifestLimits);
  const worker = getLimitedUserWorker(dispatch, workerName, limits);
  return {
    fetch: async (input, init) => {
      try {
        return await worker.fetch(new Request(input, { ...init, redirect: 'manual' }));
      } catch (err) {
        const exceeded = describeLimitExceeded(err, limits, source.manifestLimits);
        throw exceeded ? new DispatchLimitError(exceeded, { cause: err }) : err;
      }
    },
  };
}

/**
 * The limit a dispatched Worker's exception says it went over, or null for any
 * other failure. The CPU limit is the app's own `worker.limits.cpu_ms` when that
 * decided it, and the plan's otherwise; the subrequest limit is always the plan's.
 */
export function describeLimitExceeded(
  err: unknown,
  limits: DispatchLimits | undefined,
  manifestLimits: DeployManifest['limits'] | null | undefined,
): string | null {
  const message = err instanceof Error ? err.message : String(err);
  if (limits?.cpuMs && /CPU time limit|exceeded CPU/i.test(message)) {
    return manifestLimits?.cpuMs === limits.cpuMs
      ? `exceeded the ${limits.cpuMs} ms CPU limit set by worker.limits.cpu_ms`
      : `exceeded the plan's ${limits.cpuMs} ms CPU limit per invocation`;
  }
  if (limits?.subRequests && /too many subrequests|subrequest limit/i.test(message)) {
    return `exceeded the plan's ${limits.subRequests} subrequest limit per invocation`;
  }
  return null;
}
