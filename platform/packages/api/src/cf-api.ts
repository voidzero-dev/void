import { apiPath, isCloudflareNotFound } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import type { ProjectCleanupJobInput } from './db.ts';

/**
 * Retry an async operation with exponential backoff.
 * `fn` returns `T` on success, or `undefined` to signal a retry.
 * Throws immediately if `fn` itself throws.
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T | undefined>,
  opts: { maxRetries: number; delayMs: number; errorMessage: string },
): Promise<T> {
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, opts.delayMs * 2 ** (attempt - 1));
      });
    }
    const result = await fn(attempt);
    if (result !== undefined) {
      return result;
    }
  }
  throw new Error(opts.errorMessage);
}

/**
 * Delete a Worker from a dispatch namespace. A Worker that is already gone counts as
 * deleted. Every other failure, a rate limit included, throws a `CloudflareApiError`, so a
 * caller cannot leave a Worker behind without knowing. `force` deletes it even while other
 * Workers still bind to it.
 */
export async function deleteDispatchScript(
  api: CloudflareApi,
  accountId: string,
  namespace: string,
  script: string,
  options: Readonly<{ force?: boolean }> = {},
): Promise<void> {
  try {
    const response = await api.requestResponse(
      'DELETE',
      apiPath`/accounts/${accountId}/workers/dispatch/namespaces/${namespace}/scripts/${script}`,
      options.force ? { query: { force: true } } : {},
    );
    // Only the status matters; Cloudflare answers with an envelope or nothing.
    await response.body?.cancel();
  } catch (error) {
    if (!isCloudflareNotFound(error)) {
      throw error;
    }
  }
}

/**
 * The cleanup ledger job that deletes a dispatch Worker on the scheduled runner. Queue it
 * when an inline delete fails, so a rate limit or an outage cannot leave the Worker behind.
 */
export function dispatchScriptCleanupJob(
  projectId: string,
  namespace: string,
  script: string,
): ProjectCleanupJobInput {
  return {
    project_id: projectId,
    kind: 'worker',
    target: `worker:${projectId}:${namespace}:${script}`,
    payload: { namespace, name: script },
  };
}
