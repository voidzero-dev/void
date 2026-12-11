import { AsyncLocalStorage } from 'node:async_hooks';
import type { CloudflareCommandRunner, CloudflareOperation } from '@void/deploy-cloudflare';

/**
 * cf limits each API request to 60 seconds, but not an upload's body or an
 * operation's sequence of requests. These bound a whole operation instead.
 */
const OPERATION_TIMEOUT_MS = 10 * 60 * 1000;
const LONG_OPERATION_TIMEOUT_MS = 30 * 60 * 1000;
/** Operations that upload a Worker, assets or SQL, or apply them to a database. */
const LONG_OPERATIONS: ReadonlySet<CloudflareOperation['type']> = new Set([
  'versions.upload',
  'worker.deploy',
  'previews.deploy',
  'd1.execute',
  'd1.import',
  'd1.migrations.apply',
  'd1.time-travel.restore',
]);

/** How long an operation may run before Void stops it. */
export function cloudflareOperationTimeoutMs(type: CloudflareOperation['type']): number {
  return LONG_OPERATIONS.has(type) ? LONG_OPERATION_TIMEOUT_MS : OPERATION_TIMEOUT_MS;
}

function formatDuration(ms: number): string {
  const minutes = ms / 60_000;
  if (Number.isInteger(minutes)) {
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }
  const seconds = Math.ceil(ms / 1000);
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

export function cloudflareOperationTimeoutMessage(
  type: CloudflareOperation['type'],
  ms: number,
): string {
  return `Void stopped waiting for Cloudflare operation ${type} after ${formatDuration(ms)}. Check your network connection and https://www.cloudflarestatus.com. Before retrying a write, verify whether Cloudflare already applied it.`;
}

// A prebuilt operation may page through several cf commands, or use the HTTP uploader.
// Its deadline follows those async calls, including nested resource and credential checks.
const operationDeadline = new AsyncLocalStorage<{ expiresAt: number; message: string }>();

export function remainingCloudflareTimeMs(maxMs?: number): number {
  const deadline = operationDeadline.getStore();
  if (!deadline) {
    return maxMs ?? OPERATION_TIMEOUT_MS;
  }
  const remaining = Math.ceil(deadline.expiresAt - performance.now());
  if (remaining <= 0) {
    throw new Error(deadline.message);
  }
  return Math.min(remaining, maxMs ?? remaining);
}

export function withCloudflareOperationDeadline(
  run: CloudflareCommandRunner,
): CloudflareCommandRunner {
  return (operation, options) => {
    const timeoutMs = cloudflareOperationTimeoutMs(operation.type);
    const expiresAt = performance.now() + timeoutMs;
    const error = cloudflareOperationTimeoutMessage(operation.type, timeoutMs);
    return operationDeadline.run({ expiresAt, message: error }, async () => {
      try {
        const result = await run(operation, options);
        if (
          performance.now() < expiresAt ||
          (result.status === 0 && !result.error && !result.signal)
        ) {
          return result;
        }
        const stderr = result.stderr.includes(error)
          ? result.stderr
          : [result.stderr, error].filter(Boolean).join('\n');
        return { ...result, stderr, error };
      } catch (cause) {
        if (performance.now() < expiresAt) {
          throw cause;
        }
        return { status: 1, stdout: '', stderr: error, error };
      }
    });
  };
}
