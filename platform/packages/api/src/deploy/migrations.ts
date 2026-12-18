import { deadline } from '@void/deploy-core/async';
import type { DeadlineSignal } from '@void/deploy-core/async';
import type { InvocationBudget } from '../invocation-budget.ts';
import type { DeployLogger } from '../observability/logger.ts';

/**
 * Detect the known CF WfP bug where APIs return plain text about asset state
 * instead of JSON. CF returns different messages depending on propagation state
 * (e.g. "Assets have already been uploaded", "Assets have not yet been deployed").
 * Valid JSON always starts with `{` or `[`, so `startsWith` avoids false positives.
 */
export function isCfAssetPlainText(text: string): boolean {
  return text.trimStart().startsWith('Assets have');
}

export type UserWorkerMigrationResult = Readonly<{
  ok: boolean;
  protocolVersion?: 2;
  attemptId?: string;
  migrations: ReadonlyArray<{
    name: string;
    applied: boolean;
    durationMs: number;
    error?: string;
    status?: 'applied' | 'skipped' | 'failed';
    stability?: 'stable' | 'legacy';
  }>;
  confirmedApplied?: ReadonlyArray<string>;
  confirmedSkipped?: ReadonlyArray<string>;
  stability?: 'stable' | 'legacy';
  warnings?: ReadonlyArray<string>;
  error?: string;
}>;

export function normalizeUserWorkerMigrationResult(
  value: unknown,
  bodyPreview: string,
): UserWorkerMigrationResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      ok: false,
      migrations: [],
      error: `migration endpoint returned invalid response: ${bodyPreview}`,
    };
  }

  const data = value as Record<string, unknown>;
  if (Array.isArray(data.migrations)) {
    return data as UserWorkerMigrationResult;
  }

  return {
    ok: false,
    migrations: [],
    error: `migration endpoint returned invalid response: missing migrations array (${bodyPreview})`,
  };
}

type WorkerMigrationCapabilities = Readonly<{
  protocolVersion: 2;
  endpoints: {
    app: string;
    auth?: string;
    reconcile: string;
  };
  dialect: 'sqlite' | 'postgresql' | 'mysql';
  classifierVersion: number;
  migrationListHash: string;
  destructiveValidation: 'passed';
}>;

export function formatMigrationFailure(result: UserWorkerMigrationResult): string {
  const failedMigration = result.migrations.find((migration) => migration.error);
  if (failedMigration?.error) {
    const detailed = `migration ${failedMigration.name} failed: ${failedMigration.error}`;
    return result.error?.includes(failedMigration.error) ? result.error : detailed;
  }
  return result.error ?? 'unknown error';
}

type CapabilityProbeResult =
  | { ok: true; caps: WorkerMigrationCapabilities }
  | { ok: false; reason: string };

export async function probeWorkerMigrationCapabilities(
  userWorker: DeployWorker,
  token: string,
  logger: DeployLogger,
): Promise<CapabilityProbeResult> {
  try {
    const response = await userWorker.fetch(
      new Request('https://internal/__void/migrate/capabilities', {
        headers: { 'x-void-internal': token },
        signal: AbortSignal.timeout(10_000),
      }),
    );
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        reason: `worker capabilities probe HTTP ${response.status}: ${text.slice(0, 200)}`,
      };
    }
    if (isCfAssetPlainText(text)) {
      return {
        ok: false,
        reason: 'worker not serving its own code yet (Cloudflare asset stub)',
      };
    }
    let data: WorkerMigrationCapabilities;
    try {
      data = JSON.parse(text) as WorkerMigrationCapabilities;
    } catch {
      return {
        ok: false,
        reason: `worker capabilities probe returned non-JSON: ${text.slice(0, 200)}`,
      };
    }
    if (
      data?.protocolVersion !== 2 ||
      (data?.dialect !== 'sqlite' && data?.dialect !== 'postgresql' && data?.dialect !== 'mysql') ||
      typeof data.classifierVersion !== 'number' ||
      typeof data.migrationListHash !== 'string' ||
      data.destructiveValidation !== 'passed'
    ) {
      return {
        ok: false,
        reason: `worker capabilities probe shape invalid: ${text.slice(0, 200)}`,
      };
    }
    return { ok: true, caps: data };
  } catch (err) {
    if (err instanceof DispatchLimitError) {
      throw new DispatchLimitError(`The migration capability probe ${err.message}`, { cause: err });
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.warn('migrate', 'capability_probe_failed', {
      err: errMsg,
    });
    return {
      ok: false,
      reason: `worker capabilities probe request failed: ${errMsg}`,
    };
  }
}

/** The longest one migration request may take. */
const MIGRATION_REQUEST_MS = 300_000;
/** A migration request starts only when at least this long is left before the run deadline. */
const MIGRATION_MIN_START_MS = 30_000;
export const MIGRATION_OUT_OF_TIME = 'Migrations ran out of deploy time. Deploy again.';

/**
 * The signal of a migration request: it aborts after `capMs`, or when the
 * queued run's `budget` ends. Throws MIGRATION_OUT_OF_TIME when less than
 * `minimumMs` is left, so a request that would be cut short never starts.
 */
export function migrationSignal(
  budget: InvocationBudget | undefined,
  capMs = MIGRATION_REQUEST_MS,
  minimumMs = MIGRATION_MIN_START_MS,
): DeadlineSignal {
  if (budget !== undefined && budget.remainingMs() < Math.min(minimumMs, capMs)) {
    throw new Error(MIGRATION_OUT_OF_TIME);
  }
  return deadline(Math.min(capMs, budget?.remainingMs() ?? capMs), { parent: budget?.signal });
}

export async function dispatchStableAppMigration(
  userWorker: DeployWorker,
  token: string,
  attemptId: string,
  deploymentId: string,
  logger: DeployLogger,
  budget?: InvocationBudget,
): Promise<UserWorkerMigrationResult> {
  using signal = migrationSignal(budget);
  const request = new Request('https://internal/__void/migrate/app', {
    body: JSON.stringify({ attemptId, deploymentId }),
    headers: { 'content-type': 'application/json', 'x-void-internal': token },
    method: 'POST',
    signal,
  });
  try {
    const response = await userWorker.fetch(request);
    const text = await response.text();
    if (isCfAssetPlainText(text)) {
      // oxlint-disable-next-line typescript/return-await -- A failed status reconciliation must propagate without invoking the same probe again.
      return reconcileStableAppMigration(userWorker, token, attemptId, budget);
    }
    try {
      return normalizeUserWorkerMigrationResult(JSON.parse(text), text.slice(0, 500));
    } catch {
      // oxlint-disable-next-line typescript/return-await -- A failed status reconciliation must propagate without invoking the same probe again.
      return reconcileStableAppMigration(userWorker, token, attemptId, budget);
    }
  } catch (err) {
    logger.warn('migrate', 'app_attempt_unknown', {
      attemptId,
      err: err instanceof Error ? err.message : String(err),
    });
    return await reconcileStableAppMigration(userWorker, token, attemptId, budget);
  }
}

async function reconcileStableAppMigration(
  userWorker: DeployWorker,
  token: string,
  attemptId: string,
  budget: InvocationBudget | undefined,
): Promise<UserWorkerMigrationResult> {
  // Finding out what an interrupted request did may use the last of the run.
  using signal = migrationSignal(budget, 30_000, 1);
  const response = await userWorker.fetch(
    new Request(`https://internal/__void/migrate/app/attempt/${encodeURIComponent(attemptId)}`, {
      headers: { 'x-void-internal': token },
      signal,
    }),
  );
  const text = await response.text();
  try {
    return normalizeUserWorkerMigrationResult(JSON.parse(text), text.slice(0, 500));
  } catch {
    return {
      ok: false,
      protocolVersion: 2,
      attemptId,
      migrations: [],
      error: `migration outcome unknown and reconciliation returned ${response.status}: ${text.slice(0, 200)}`,
    };
  }
}

export async function dispatchStableAuthMigration(
  userWorker: DeployWorker,
  token: string,
  budget?: InvocationBudget,
): Promise<void> {
  using signal = migrationSignal(budget);
  const response = await userWorker.fetch(
    new Request('https://internal/__void/migrate/auth', {
      headers: { 'x-void-internal': token },
      method: 'POST',
      signal,
    }),
  );
  const text = await response.text();
  let data: { ok?: boolean; error?: string };
  try {
    data = JSON.parse(text) as { ok?: boolean; error?: string };
  } catch {
    throw new Error(`auth migration failed (${response.status}): ${text.slice(0, 200)}`);
  }
  if (!response.ok || data.ok !== true) {
    throw new Error(`auth migration failed: ${data.error ?? response.status}`);
  }
}

// Migration dispatch: propagation lag is handled by the readiness probe,
// so this only retries genuine transient failures (e.g. network blips).
export const CF_MIGRATION_RETRY = { maxRetries: 2, delayMs: 1000 };
import { DispatchLimitError } from '../routing-limits.ts';
import type { DeployWorker } from '../routing-limits.ts';
