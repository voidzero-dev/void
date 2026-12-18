import type {
  CloudflareCommandResult,
  CloudflareOperation,
  CloudflareCommandRunner,
} from '@void/deploy-cloudflare';
import { createDefaultRunWrangler, resolvePinnedApiBaseUrl } from './provision.ts';

export function platformWorkerCommandRunner(
  accountId: string,
  cwd: string,
  runner: typeof runPlatformWrangler,
): CloudflareCommandRunner {
  return (operation, options) => runner(operation, accountId, cwd, options.capture);
}

export async function runPlatformWrangler(
  operation: CloudflareOperation,
  accountId: string,
  cwd: string,
  capture: boolean,
): Promise<CloudflareCommandResult> {
  return runPlatformWranglerAtApiBase(operation, accountId, cwd, capture);
}

/** Opt-in maintainer diagnostics, enabled with VOID_PLATFORM_TIMINGS=1. */
export function writePlatformTiming(label: string, startedAt: number): void {
  if (process.env.VOID_PLATFORM_TIMINGS === '1') {
    process.stderr.write(
      `[platform timing] ${label} ${(performance.now() - startedAt).toFixed(0)} ms\n`,
    );
  }
}

export async function runPlatformWranglerAtApiBase(
  operation: CloudflareOperation,
  accountId: string,
  cwd: string,
  capture: boolean,
  apiBaseUrl: string = resolvePinnedApiBaseUrl(),
  apiToken?: string,
): Promise<CloudflareCommandResult> {
  const startedAt = performance.now();
  const runner = createDefaultRunWrangler(process.cwd());
  const result = await runner(operation, {
    accountId,
    apiBaseUrl,
    apiToken,
    cwd,
  });
  writePlatformTiming(`Cloudflare ${operation.type}`, startedAt);
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  // Void owns progress output. Successful commands may still emit banners and
  // warnings; keep those captured, but retain diagnostics for failed commands.
  if (!capture && result.status !== 0) {
    if (stdout) {
      process.stdout.write(stdout);
    }
    if (stderr) {
      process.stderr.write(stderr);
    }
  }
  return { ...result, stderr, stdout };
}

/**
 * Create a new platform Worker and deploy its first version. The deploy fails rather than touch
 * a Worker that already exists, so a concurrent create is never overwritten.
 */
export async function runPlatformWorkerCreate(
  operation: Extract<CloudflareOperation, { type: 'worker.deploy' }>,
  accountId: string,
  cwd: string,
  capture: boolean,
  apiBaseUrl: string,
  apiToken?: string,
): Promise<CloudflareCommandResult> {
  const result = await runPlatformWranglerAtApiBase(
    { ...operation, createOnly: true },
    accountId,
    cwd,
    capture,
    apiBaseUrl,
    apiToken,
  );
  if (result.failure === 'worker-exists') {
    throw new Error(`platform: ${result.stderr}`);
  }
  return result;
}
