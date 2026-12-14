import type { PlanLimits } from './tiers.ts';
import type { DeployManifest } from './types.ts';

/**
 * Compute the `dispatchLimits` blob `buildRoutingJson` embeds in a routing
 * entry, honoring an optional per-project `manifest.limits.cpuMs` override.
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
 * - `subRequests` always comes from the plan (0 = no key).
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
  const subRequests =
    planLimits.subRequestsPerInvocation > 0 ? planLimits.subRequestsPerInvocation : undefined;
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
 * prewarm are requests like any other and run under the plan's per-request
 * limits. Migrations (app, auth and the reconcile of an interrupted app run)
 * run once per deploy and may need more than one request's budget, so they
 * run without them.
 */
export type DeployWorkerCall = 'probe' | 'prewarm' | 'migration';

export function getDeployTimeWorker(
  dispatch: DispatchNamespace,
  workerName: string,
  limits: DispatchLimits | undefined,
  call: DeployWorkerCall,
): Fetcher {
  return call === 'migration'
    ? dispatch.get(workerName)
    : getLimitedUserWorker(dispatch, workerName, limits);
}

/**
 * The plan limit a dispatched Worker's exception says it went over, in the
 * plan's terms ("exceeded the plan's 10 ms CPU limit per invocation"), or
 * null for any other failure.
 */
export function describeDispatchLimitError(
  err: unknown,
  limits: DispatchLimits | undefined,
): string | null {
  const message = err instanceof Error ? err.message : String(err);
  if (limits?.cpuMs && /CPU time limit|exceeded CPU/i.test(message)) {
    return `exceeded the plan's ${limits.cpuMs} ms CPU limit per invocation`;
  }
  if (limits?.subRequests && /too many subrequests|subrequest limit/i.test(message)) {
    return `exceeded the plan's ${limits.subRequests} subrequest limit per invocation`;
  }
  return null;
}
