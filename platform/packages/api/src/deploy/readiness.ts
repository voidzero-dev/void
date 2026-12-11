import { matchLiteralPattern } from '@void/edge';
import type { Context } from 'hono';
import type { ApiEnv } from '../env.ts';
import { compareVersions } from '../middleware/cli-version.ts';
import type { DeployLogger } from '../observability/logger.ts';
import type { AssetConfig, DeployManifest } from '../types.ts';
import { isCfAssetPlainText } from './migrations.ts';
import { CF_READINESS_RETRY } from './shared.ts';

/** How long one `/__void/ready` request may take. */
const READINESS_REQUEST_MS = 10_000;
/** An attempt that would get less time than this before the run deadline is not started. */
const READINESS_MIN_ATTEMPT_MS = 1000;

export const READINESS_FAILED =
  'worker readiness probe failed: new worker not reachable after retries';
const READINESS_NEXT_STEP =
  'The live deployment was not changed. Check that every secret and environment variable the app requires is set (`void secret list`), then deploy again.';

const READINESS_PATH = '/__void/ready';
/** The first CLI release whose framework wrapper answers `/__void/ready` for cron jobs or migrations. */
const FRAMEWORK_WRAPPER_READINESS_CLI = '0.7.7';
/** The first CLI release whose framework wrapper also answers it for queues alone. */
const FRAMEWORK_QUEUE_READINESS_CLI = '0.20.0';

/**
 * Whether the asset config sends `/__void/ready` to the Worker. Under a
 * single-page-application fallback, Static Assets answers any path outside
 * `run_worker_first` with `index.html`. CLIs before 0.10.5 left `/__void/*`
 * out of that list. Matches rules the way dispatch does.
 */
function assetsReachWorker(assetConfig: AssetConfig | undefined): boolean {
  if (assetConfig?.not_found_handling !== 'single-page-application') {
    return true;
  }
  const rules = assetConfig.run_worker_first;
  if (typeof rules === 'boolean') {
    return rules;
  }
  let workerFirst = false;
  for (const rule of rules ?? []) {
    const excluded = rule.startsWith('!');
    if (matchLiteralPattern(excluded ? rule.slice(1) : rule, READINESS_PATH)) {
      if (excluded) {
        return false;
      }
      workerFirst = true;
    }
  }
  return workerFirst;
}

/**
 * Whether the candidate Worker answers `/__void/ready`, so a failed probe
 * means it did not start. Every Void runtime build does, unless its asset
 * config serves the SPA shell first. A framework build does only through the
 * wrapper the CLI adds for cron jobs or migrations (from CLI 0.7.7) or for
 * queues alone (from 0.20.0), and an unwrapped one routes the path to the app.
 */
export function candidateServesReadiness(
  manifest: DeployManifest,
  cliVersion: string | null,
): boolean {
  // Probed before migrations since long before these exceptions existed.
  if ((manifest.migrations?.pending ?? 0) > 0) {
    return true;
  }
  if (!assetsReachWorker(manifest.assetConfig)) {
    return false;
  }
  const type = manifest.type ?? (manifest.framework ? 'framework' : 'void');
  if (type === 'void') {
    return true;
  }
  if (type !== 'framework') {
    return false;
  }
  // CLIs before 0.7.2 send no version header, and their wrappers predate the endpoint.
  if (
    cliVersion === null ||
    (compareVersions(cliVersion, FRAMEWORK_WRAPPER_READINESS_CLI) ?? -1) < 0
  ) {
    return false;
  }
  return (
    (manifest.schedules?.length ?? 0) > 0 ||
    manifest.migrations !== undefined ||
    ((manifest.queues?.length ?? 0) > 0 &&
      (compareVersions(cliVersion, FRAMEWORK_QUEUE_READINESS_CLI) ?? -1) >= 0)
  );
}

/**
 * Poll the candidate Worker's `/__void/ready` until it answers `{ ready: true }`.
 * Throws when it never does, before any traffic or migration reaches it: a
 * Worker that fails to start (an env schema with an unset secret, say) would
 * otherwise fail every request after cutover. Stops early when the next
 * attempt would run past the queued run's `deadline`.
 */
export async function probeCandidateReadiness(input: {
  readonly context: Context<ApiEnv>;
  readonly workerName: string;
  readonly logger: DeployLogger;
  readonly deadline: number | undefined;
}): Promise<void> {
  const { context, workerName, logger, deadline } = input;
  const maxAttempts = CF_READINESS_RETRY.maxRetries + 1;
  let failure = 'no readiness attempts completed';
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      const delayMs = CF_READINESS_RETRY.delayMs * 2 ** (attempt - 1);
      if (deadline !== undefined && deadline - Date.now() < delayMs + READINESS_MIN_ATTEMPT_MS) {
        failure = `${failure}; the deploy ran out of time for another attempt`;
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
    const timeoutMs =
      deadline === undefined
        ? READINESS_REQUEST_MS
        : Math.min(READINESS_REQUEST_MS, deadline - Date.now());
    if (timeoutMs < READINESS_MIN_ATTEMPT_MS) {
      failure = `${failure}; the deploy ran out of time for another attempt`;
      break;
    }
    const attemptStart = Date.now();
    try {
      const readyResponse = await context.env.DISPATCH.get(workerName).fetch(
        new Request('https://internal/__void/ready', {
          signal: AbortSignal.timeout(timeoutMs),
        }),
      );
      const text = await readyResponse.text();
      if (isCfAssetPlainText(text)) {
        failure = 'last readiness response was a Cloudflare asset propagation stub';
        logger.warn('readiness', 'readiness_probe_attempt_failed', {
          attempt,
          maxAttempts,
          latencyMs: Date.now() - attemptStart,
          code: 'cf_plain_text',
          bodyPreview: text.slice(0, 200),
        });
        continue;
      }
      try {
        const data = JSON.parse(text) as Record<string, unknown>;
        if (data.ready === true) {
          return;
        }
      } catch {
        // fall through
      }
      failure = `last readiness response was HTTP ${readyResponse.status}: ${text.slice(0, 200)}`;
      logger.warn('readiness', 'readiness_probe_attempt_failed', {
        attempt,
        maxAttempts,
        latencyMs: Date.now() - attemptStart,
        status: readyResponse.status,
        bodyPreview: text.slice(0, 200),
      });
    } catch (err) {
      failure = `last readiness request threw: ${err instanceof Error ? err.message : String(err)}`;
      logger.warn('readiness', 'readiness_probe_attempt_failed', {
        attempt,
        maxAttempts,
        latencyMs: Date.now() - attemptStart,
        code: 'threw',
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  throw new Error(`${READINESS_FAILED} (${failure}). ${READINESS_NEXT_STEP}`);
}
