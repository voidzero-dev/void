import type { Context } from 'hono';
import type { ApiEnv } from '../env.ts';
import type { DeployLogger } from '../observability/logger.ts';
import type { DeployManifest } from '../types.ts';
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

/**
 * Whether the candidate Worker answers `/__void/ready`. Every Void runtime
 * build does. A framework build does only through the wrapper the CLI adds
 * for cron jobs, queues or migrations, and an unwrapped one would route the
 * path to the app and fail the probe.
 */
export function candidateServesReadiness(manifest: DeployManifest): boolean {
  const type = manifest.type ?? (manifest.framework ? 'framework' : 'void');
  if (type === 'void') {
    return true;
  }
  if (type !== 'framework') {
    return false;
  }
  return (
    (manifest.schedules?.length ?? 0) > 0 ||
    (manifest.queues?.length ?? 0) > 0 ||
    manifest.migrations !== undefined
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
