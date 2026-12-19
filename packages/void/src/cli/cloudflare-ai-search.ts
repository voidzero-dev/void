import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareWorkerBinding } from '@void/deploy-cloudflare/api';

/** Cloudflare's code, sent with HTTP 403, for an account that has all its namespaces. */
const NAMESPACE_LIMIT = 7062;

function isDenied(error: unknown): boolean {
  return error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);
}

/**
 * Creates the AI Search namespaces a Worker binds that don't exist yet, as `wrangler deploy` does.
 * Cloudflare refuses to upload a Worker that binds a missing one. A Worker without the binding
 * makes no request. Returns the namespaces the credential could not look up.
 */
export async function ensureAiSearchNamespaces(
  api: CloudflareApi,
  accountId: string,
  bindings: ReadonlyArray<CloudflareWorkerBinding>,
): Promise<ReadonlyArray<string>> {
  const unreadable: Array<string> = [];
  const namespaces = new Set<string>();
  for (const binding of bindings) {
    // Every account has the `default` namespace.
    if (binding.type === 'ai_search_namespace' && binding.namespace !== 'default') {
      namespaces.add(binding.namespace);
    }
  }
  for (const name of namespaces) {
    try {
      await api.request('GET', apiPath`/accounts/${accountId}/ai-search/namespaces/${name}`);
      continue;
    } catch (error) {
      // A credential that can't read AI Search can still upload a Worker that binds an existing
      // namespace, so the upload decides.
      if (isDenied(error)) {
        unreadable.push(name);
        continue;
      }
      if (!(error instanceof CloudflareApiError) || !error.isNotFound()) {
        throw error;
      }
    }
    try {
      await api.request('POST', apiPath`/accounts/${accountId}/ai-search/namespaces`, {
        json: { name },
      });
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === NAMESPACE_LIMIT) {
        throw new Error(
          `deploy: The AI Search namespace "${name}" does not exist, and this Cloudflare account already has its 100 AI Search namespaces. Delete one that is no longer used, use an existing one, or ask Cloudflare for a higher limit.`,
          { cause: error },
        );
      }
      if (isDenied(error)) {
        throw new Error(
          `deploy: The AI Search namespace "${name}" does not exist, and this Cloudflare credential could not create it. Grant it Account → AI Search → Write, or create the namespace in the Cloudflare dashboard, then deploy again.\n${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      // Another deploy created it meanwhile.
      if (!(error instanceof CloudflareApiError) || !error.isAlreadyExists()) {
        throw error;
      }
    }
  }
  return unreadable;
}

/** A refused upload, with the namespaces the credential couldn't look up as a possible reason. */
export function unreadableAiSearchError(
  cause: unknown,
  unreadable: ReadonlyArray<string>,
): Error | undefined {
  if (unreadable.length === 0 || !(cause instanceof CloudflareApiError)) {
    return undefined;
  }
  return new Error(
    `${cause.message}\ndeploy: This Cloudflare credential could not check whether these AI Search namespaces exist: ${unreadable.join(', ')}. If one is missing, grant the credential Account → AI Search → Write so Void can create it, or create it in the Cloudflare dashboard.`,
    { cause },
  );
}
