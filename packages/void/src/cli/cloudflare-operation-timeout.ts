import type { CloudflareOperation } from '@void/deploy-cloudflare';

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
